const { sql } = require("../config/db");
const { HttpError } = require("../utils/http");
const chain = require("../blockchain/chain");
const pricing = require("../config/pricing");
const { notify } = require("./notify");
const { audit } = require("../utils/audit");

const DEGREE_BASE = `
  SELECT TOP 1 D.DegreeID, D.DocumentHash, D.DegreeStatus, D.DegreeTitle, D.IssueDate, E.UniversityID, E.RegistrationNumber,
         Usr.FullName AS StudentName, S.UserID AS StudentUserID, Uni.UniversityName
  FROM Degrees D
  JOIN Enrollments E ON E.EnrollmentID = D.EnrollmentID
  JOIN StudentProfiles S ON S.StudentID = E.StudentID
  JOIN Users Usr ON Usr.UserID = S.UserID
  JOIN Universities Uni ON Uni.UniversityID = E.UniversityID`;

const norm = (s) => String(s || "").toLowerCase().replace(/\s+/g, " ").trim();

async function findDegree(pool, req) {
  if (req.DegreeID)
    return (await pool.request().input("x", sql.Int, req.DegreeID).query(`${DEGREE_BASE} WHERE D.DegreeID=@x`)).recordset[0];
  if (req.SubmittedHash)
    return (await pool.request().input("x", sql.VarChar(64), req.SubmittedHash).query(`${DEGREE_BASE} WHERE D.DocumentHash=@x`)).recordset[0];
  if (req.ClaimedUniversityID && req.ClaimedReferenceNo)
    return (await pool.request().input("u", sql.Int, req.ClaimedUniversityID).input("r", sql.VarChar(50), req.ClaimedReferenceNo)
      .query(`${DEGREE_BASE} WHERE E.UniversityID=@u AND E.RegistrationNumber=@r ORDER BY D.DegreeID DESC`)).recordset[0];
  return null;
}

// Checks one request against the blockchain and records the result.
// actor = { hecAdminId } or {} when run automatically.
async function processRequest(pool, requestId, actor = {}) {
  const req = (await pool.request().input("id", sql.Int, requestId).query(`
    SELECT R.*, V.UserID AS VerifierUserID, RS.UserID AS StudentUserID
    FROM VerificationRequests R
    LEFT JOIN Verifiers V ON V.VerifierID = R.VerifierID
    LEFT JOIN StudentProfiles RS ON RS.StudentID = R.StudentID
    WHERE R.VerificationRequestID=@id`)).recordset[0];
  if (!req) throw new HttpError(404, "Request not found");
  if (!["Pending", "UnderReview"].includes(req.RequestStatus))
    throw new HttpError(409, `Request is already ${req.RequestStatus}`);

  const degree = await findDegree(pool, req);
  let status, message, onChain = null;

  if (!degree) {
    status = "Invalid";
    message = req.SubmittedHash
      ? "This document does not match any degree issued through the system (it may be forged or altered)."
      : "No degree record found for the given university and reference number.";
  } else if (req.ClaimedStudentName && norm(req.ClaimedStudentName) !== norm(degree.StudentName)) {
    status = "Invalid";
    message = "The student name does not match the degree record.";
  } else {
    onChain = await chain.verifyDegree(degree.DocumentHash);
    if (!onChain.exists) {
      status = "NotVerified";
      message = degree.DegreeStatus === "Pending" ? "Degree is awaiting blockchain registration." : "Degree hash not found on the blockchain.";
    } else if (onChain.revoked || degree.DegreeStatus === "Revoked") {
      status = "Revoked";
      message = "This degree has been revoked by the issuing university.";
    } else if (degree.DegreeStatus === "Valid") {
      status = "Verified";
      message = "Degree is authentic and registered on the blockchain.";
    } else {
      status = "NotVerified";
      message = "Degree is not in a valid state.";
    }
  }

  const universityId = degree ? degree.UniversityID : req.ClaimedUniversityID;
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    const upd = await new sql.Request(tx)
      .input("id", sql.Int, requestId).input("d", sql.Int, degree ? degree.DegreeID : null).input("h", sql.Int, actor.hecAdminId ?? null)
      .query(`UPDATE VerificationRequests
              SET RequestStatus='Completed', DegreeID=COALESCE(DegreeID,@d), ProcessedAt=GETDATE(), ProcessedByHECAdminID=@h
              WHERE VerificationRequestID=@id AND RequestStatus IN ('Pending','UnderReview')`);
    if (!upd.rowsAffected[0]) throw new HttpError(409, "Request was withdrawn or already processed");

    await new sql.Request(tx).input("r", sql.Int, requestId).input("s", sql.VarChar(30), status).input("m", sql.VarChar(500), message)
      .query("INSERT INTO VerificationResults (VerificationRequestID,VerificationStatus,ResultMessage) VALUES (@r,@s,@m)");

    const pay = (await new sql.Request(tx).input("id", sql.Int, requestId)
      .query("SELECT PaymentID, TotalAmount FROM Payments WHERE VerificationRequestID=@id AND PaymentStatus IN ('Paid','Pending')")).recordset[0];
    if (pay) {
      const s = pricing.split(pay.TotalAmount, !!universityId);
      await new sql.Request(tx).input("p", sql.Int, pay.PaymentID).input("u", sql.Int, universityId ?? null)
        .input("us", sql.Decimal(10, 2), s.universityShare).input("hs", sql.Decimal(10, 2), s.hecShare)
        .query("UPDATE Payments SET UniversityID=@u, UniversityShare=@us, HECShare=@hs WHERE PaymentID=@p");
    }
    await tx.commit();
  } catch (e) {
    await tx.rollback();
    throw e;
  }

  // Notifications (never block the result)
  const title = status === "Verified" ? "Verification completed" : "Verification result: " + status;
  const text = `Request ${req.ReferenceNo}: ${message}`;
  await notify(req.VerifierUserID || req.StudentUserID, "Verification", title, text, { type: "VerificationRequest", id: requestId });
  if (degree && req.Source !== "Student")
    await notify(degree.StudentUserID, "Verification", "Your degree was checked",
      `A verification request (${req.ReferenceNo}) was ${status === "Verified" ? "completed successfully" : "processed"} for your degree.`,
      { type: "VerificationRequest", id: requestId });
  await audit(null, "VERIFICATION_PROCESSED", `${req.ReferenceNo}: ${status}${actor.hecAdminId ? " by HEC " + actor.hecAdminId : " (auto)"}`);

  return {
    requestId, referenceNo: req.ReferenceNo, status, message,
    degree: degree && (status === "Verified" || status === "Revoked")
      ? { studentName: degree.StudentName, university: degree.UniversityName, degreeTitle: degree.DegreeTitle, registrationNumber: degree.RegistrationNumber, issueDate: degree.IssueDate }
      : undefined,
    onChain: onChain ? { registered: onChain.exists, revoked: onChain.revoked } : undefined
  };
}

module.exports = { processRequest };
