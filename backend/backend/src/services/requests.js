const { sql } = require("../config/db");
const { HttpError } = require("../utils/http");
const chain = require("../blockchain/chain");
const { buildPdf } = require("../utils/simplePdf");

const SELECT_COLS = `
  SELECT R.VerificationRequestID AS requestId, R.ReferenceNo, R.Source, R.RequestStatus, R.RequestDate, R.ProcessedAt,
         R.VerifierID, R.StudentID AS RequestStudentID, R.DegreeID, R.BatchRef,
         CASE R.Source WHEN 'Verifier' THEN V.OrganizationName WHEN 'Student' THEN RU.FullName ELSE 'HEC' END AS Requester,
         COALESCE(Usr.FullName, R.ClaimedStudentName) AS StudentName,
         COALESCE(E.RegistrationNumber, R.ClaimedReferenceNo) AS DegreeReference,
         COALESCE(D.DegreeTitle, R.ClaimedDegreeType) AS DegreeTitle,
         COALESCE(E.UniversityID, R.ClaimedUniversityID) AS UniversityID, Uni.UniversityName,
         Res.VerificationStatus, Res.ResultMessage, Res.VerifiedAt,
         P.TotalAmount AS Fee, P.PaymentStatus, P.Method AS PaymentMethod`;

const FROM_JOINS = `
  FROM VerificationRequests R
  LEFT JOIN Degrees D ON D.DegreeID = R.DegreeID
  LEFT JOIN Enrollments E ON E.EnrollmentID = D.EnrollmentID
  LEFT JOIN StudentProfiles S ON S.StudentID = E.StudentID
  LEFT JOIN Users Usr ON Usr.UserID = S.UserID
  LEFT JOIN Universities Uni ON Uni.UniversityID = COALESCE(E.UniversityID, R.ClaimedUniversityID)
  LEFT JOIN VerificationResults Res ON Res.VerificationRequestID = R.VerificationRequestID
  LEFT JOIN Payments P ON P.VerificationRequestID = R.VerificationRequestID
  LEFT JOIN Verifiers V ON V.VerifierID = R.VerifierID
  LEFT JOIN StudentProfiles RS ON RS.StudentID = R.StudentID
  LEFT JOIN Users RU ON RU.UserID = RS.UserID`;

const STATUS_FILTERS = {
  Pending: "R.RequestStatus IN ('Pending','UnderReview')",
  UnderReview: "R.RequestStatus = 'UnderReview'",
  Verified: "Res.VerificationStatus = 'Verified'",
  Invalid: "Res.VerificationStatus IN ('Invalid','NotVerified','Revoked')",
  Failed: "Res.VerificationStatus IN ('Invalid','NotVerified','Revoked')",
  Withdrawn: "R.RequestStatus = 'Withdrawn'",
  Rejected: "R.RequestStatus = 'Rejected'"
};

// Turns a DB row into the shape the app screens need (status chips, tracker, on-chain result)
function shape(r) {
  const pending = r.RequestStatus === "Pending" || r.RequestStatus === "UnderReview";
  let displayStatus;
  if (r.RequestStatus === "Withdrawn") displayStatus = "Withdrawn";
  else if (r.RequestStatus === "Rejected") displayStatus = "Rejected";
  else if (pending) displayStatus = r.RequestStatus === "UnderReview" ? "Under Review" : "Pending";
  else if (r.VerificationStatus === "Verified") displayStatus = "Verified";
  else if (r.VerificationStatus === "Revoked") displayStatus = "Revoked";
  else displayStatus = "Invalid";

  const onChainResult = pending ? "Queued"
    : r.VerificationStatus === "Verified" ? "Hash match"
    : r.VerificationStatus === "Revoked" ? "Revoked" : "No record";

  let progress;
  if (r.RequestStatus === "Completed" || r.RequestStatus === "Rejected" || r.RequestStatus === "Withdrawn")
    progress = { steps: ["Submitted", "Under Review", displayStatus], current: 2 };
  else progress = { steps: ["Submitted", "Under Review", "Verified"], current: 1 };

  return {
    requestId: r.requestId, referenceNo: r.ReferenceNo, source: r.Source, requester: r.Requester,
    studentName: r.StudentName, degreeReference: r.DegreeReference, degreeTitle: r.DegreeTitle,
    universityId: r.UniversityID, university: r.UniversityName,
    status: r.RequestStatus, displayStatus, onChainResult, progress,
    resultStatus: r.VerificationStatus || null, resultMessage: r.ResultMessage || null,
    fee: r.Fee ?? null, paymentStatus: r.PaymentStatus || null, paymentMethod: r.PaymentMethod || null,
    batchRef: r.BatchRef || null, requestedAt: r.RequestDate, processedAt: r.ProcessedAt,
    // used by routes for ownership checks
    verifierId: r.VerifierID, requestStudentId: r.RequestStudentID, degreeId: r.DegreeID
  };
}

async function listRequests(pool, { where = [], bind = () => {}, search, status, page = 1, pageSize = 10 }) {
  page = Math.max(1, Number(page) || 1);
  pageSize = Math.min(Math.max(1, Number(pageSize) || 10), 100);
  const w = [...where];
  if (search) w.push("(R.ReferenceNo LIKE @q OR COALESCE(Usr.FullName, R.ClaimedStudentName) LIKE @q OR COALESCE(E.RegistrationNumber, R.ClaimedReferenceNo) LIKE @q OR R.BatchRef LIKE @q)");
  if (status) {
    if (!STATUS_FILTERS[status]) throw new HttpError(400, `status must be one of: ${Object.keys(STATUS_FILTERS).join(", ")}`);
    w.push(STATUS_FILTERS[status]);
  }
  const clause = w.length ? " WHERE " + w.join(" AND ") : "";
  const mk = () => {
    const rq = pool.request();
    bind(rq);
    if (search) rq.input("q", sql.VarChar(120), `%${search}%`);
    return rq;
  };
  const total = (await mk().query(`SELECT COUNT(*) AS n ${FROM_JOINS} ${clause}`)).recordset[0].n;
  const rows = (await mk().input("off", sql.Int, (page - 1) * pageSize).input("ps", sql.Int, pageSize)
    .query(`${SELECT_COLS} ${FROM_JOINS} ${clause} ORDER BY R.VerificationRequestID DESC OFFSET @off ROWS FETCH NEXT @ps ROWS ONLY`)).recordset;
  return { page, pageSize, total, totalPages: Math.ceil(total / pageSize), items: rows.map(shape) };
}

async function createRequest(tx, d) {
  const r = await new sql.Request(tx)
    .input("source", sql.VarChar(20), d.source).input("status", sql.VarChar(30), d.status)
    .input("verifier", sql.Int, d.verifierId ?? null).input("student", sql.Int, d.studentId ?? null)
    .input("degree", sql.Int, d.degreeId ?? null).input("pkg", sql.Int, d.packagePurchaseId ?? null)
    .input("batch", sql.VarChar(30), d.batchRef ?? null)
    .input("cname", sql.VarChar(100), d.claimedStudentName ?? null)
    .input("cref", sql.VarChar(50), d.claimedReferenceNo ? String(d.claimedReferenceNo).slice(0, 50) : null)
    .input("cuni", sql.Int, d.claimedUniversityId ?? null).input("ctype", sql.VarChar(100), d.claimedDegreeType ?? null)
    .input("hash", sql.VarChar(64), d.submittedHash ?? null)
    .query(`INSERT INTO VerificationRequests
              (Source,RequestStatus,VerifierID,StudentID,DegreeID,PackagePurchaseID,BatchRef,ClaimedStudentName,ClaimedReferenceNo,ClaimedUniversityID,ClaimedDegreeType,SubmittedHash)
            OUTPUT INSERTED.VerificationRequestID
            VALUES (@source,@status,@verifier,@student,@degree,@pkg,@batch,@cname,@cref,@cuni,@ctype,@hash)`);
  const requestId = r.recordset[0].VerificationRequestID;
  const ref = await new sql.Request(tx).input("id", sql.Int, requestId)
    .query("UPDATE VerificationRequests SET ReferenceNo = 'VR-' + FORMAT(VerificationRequestID, '0000') OUTPUT INSERTED.ReferenceNo WHERE VerificationRequestID=@id");
  return { requestId, referenceNo: ref.recordset[0].ReferenceNo };
}

// Full detail + blockchain proof (degree data only shown for Verified / Revoked results)
async function getDetail(pool, requestId) {
  const row = (await pool.request().input("id", sql.Int, requestId)
    .query(`${SELECT_COLS} ${FROM_JOINS} WHERE R.VerificationRequestID=@id`)).recordset[0];
  if (!row) return null;
  const request = shape(row);
  let degree = null, proof = null;
  if (row.DegreeID && ["Verified", "Revoked"].includes(row.VerificationStatus)) {
    const d = (await pool.request().input("d", sql.Int, row.DegreeID).query(`
      SELECT D.DegreeID, D.DegreeTitle, D.IssueDate, D.DocumentHash, D.DegreeStatus, E.RegistrationNumber,
             Usr.FullName AS StudentName, Uni.UniversityName, P.ProgramName,
             B.TransactionHash, B.BlockNumber, B.RegisteredAt, B.ContractAddress
      FROM Degrees D
      JOIN Enrollments E ON E.EnrollmentID = D.EnrollmentID
      JOIN StudentProfiles S ON S.StudentID = E.StudentID
      JOIN Users Usr ON Usr.UserID = S.UserID
      JOIN Universities Uni ON Uni.UniversityID = E.UniversityID
      JOIN AcademicPrograms P ON P.ProgramID = E.ProgramID
      LEFT JOIN BlockchainRecords B ON B.DegreeID = D.DegreeID
      WHERE D.DegreeID=@d`)).recordset[0];
    if (d) {
      degree = {
        degreeId: d.DegreeID, studentName: d.StudentName, university: d.UniversityName, program: d.ProgramName,
        degreeTitle: d.DegreeTitle, issueDate: d.IssueDate, registrationNumber: d.RegistrationNumber, degreeStatus: d.DegreeStatus
      };
      proof = {
        documentHash: d.DocumentHash, transactionHash: d.TransactionHash, blockNumber: d.BlockNumber,
        timestamp: d.RegisteredAt, network: chain.deployment.network, chainId: chain.deployment.chainId,
        contract: d.ContractAddress, degreeRecordId: d.DegreeID,
        note: "Tamper-evident record: any change to the document changes its hash and fails verification."
      };
    }
  }
  return { request, degree, proof };
}

// Text report for the "Download Report" / "Download Audit Receipt" buttons
function buildReportPdf(detail, kind = "Verification Report") {
  const { request: r, degree, proof } = detail;
  const L = [
    `Reference no : ${r.referenceNo}`,
    `Requested by : ${r.requester || "-"}`,
    `Requested at : ${new Date(r.requestedAt).toISOString()}`,
    `Processed at : ${r.processedAt ? new Date(r.processedAt).toISOString() : "-"}`,
    `Status       : ${r.displayStatus}`,
    `Result       : ${r.resultMessage || "-"}`,
    ""
  ];
  if (degree) {
    L.push("DEGREE", `Student      : ${degree.studentName}`, `University   : ${degree.university}`,
      `Program      : ${degree.program}`, `Degree title : ${degree.degreeTitle}`,
      `Reg. no      : ${degree.registrationNumber}`, `Issue date   : ${String(degree.issueDate).slice(0, 10)}`, "");
  } else {
    L.push("CLAIMED DETAILS", `Student      : ${r.studentName || "-"}`, `Reference    : ${r.degreeReference || "-"}`,
      `University   : ${r.university || "-"}`, "");
  }
  if (proof) {
    L.push("BLOCKCHAIN PROOF", `Network      : ${proof.network} (chain ${proof.chainId})`, `Contract     : ${proof.contract}`,
      `Tx hash      : ${proof.transactionHash}`, `Block number : ${proof.blockNumber}`,
      `Timestamp    : ${proof.timestamp ? new Date(proof.timestamp).toISOString() : "-"}`,
      `Document hash: ${proof.documentHash}`, "", proof.note);
  }
  return buildPdf(`${kind} - ${r.referenceNo}`, L);
}

module.exports = { SELECT_COLS, FROM_JOINS, shape, listRequests, createRequest, getDetail, buildReportPdf };
