const router = require("express").Router();
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const { ethers } = require("ethers");
const { sql, getPool } = require("../config/db");
const { HttpError, need } = require("../utils/http");
const { sha256Hex } = require("../utils/hash");
const { audit } = require("../utils/audit");
const pricing = require("../config/pricing");
const { periodClause } = require("../utils/period");
const { authenticate, authorize } = require("../middleware/auth");
const upload = require("../middleware/upload");
const chain = require("../blockchain/chain");
const { createRequest, listRequests, getDetail, buildReportPdf } = require("../services/requests");
const { processRequest } = require("../services/processor");
const { refundPayment } = require("../services/payments");
const { notify, notifyUniversityAdmins } = require("../services/notify");
const { sendMail } = require("../utils/mailer");

router.use(authenticate, authorize("HECAdmin"));
const devExpose = () => process.env.NODE_ENV !== "production" && process.env.DEV_EXPOSE_OTP === "true";

/* ---------------- Dashboard ---------------- */
router.get("/dashboard", async (req, res) => {
  const pool = await getPool();
  const cards = (await pool.request().query(`
    SELECT (SELECT COUNT(*) FROM Universities WHERE ApprovalStatus='Approved' AND IsActive=1) AS universities,
           COUNT(*) AS requests,
           COALESCE(SUM(CASE WHEN CAST(R.RequestDate AS DATE)=CAST(GETDATE() AS DATE) THEN 1 ELSE 0 END),0) AS requestsToday,
           COALESCE(SUM(CASE WHEN Res.VerificationStatus='Verified' THEN 1 ELSE 0 END),0) AS verified,
           COALESCE(SUM(CASE WHEN Res.VerificationStatus IN ('Invalid','NotVerified','Revoked') THEN 1 ELSE 0 END),0) AS flagged,
           COALESCE(SUM(CASE WHEN R.RequestStatus IN ('Pending','UnderReview') THEN 1 ELSE 0 END),0) AS awaitingReview
    FROM VerificationRequests R LEFT JOIN VerificationResults Res ON Res.VerificationRequestID=R.VerificationRequestID`)).recordset[0];
  const recent = await listRequests(pool, { pageSize: 5 });
  res.json({ cards, recentRequests: recent.items });
});

// Platform counters (kept from earlier version)
router.get("/stats", async (req, res) => {
  const pool = await getPool();
  res.json((await pool.request().query(`
    SELECT (SELECT COUNT(*) FROM Universities WHERE ApprovalStatus='Approved') AS approvedUniversities,
           (SELECT COUNT(*) FROM Universities WHERE ApprovalStatus='Pending') AS pendingUniversities,
           (SELECT COUNT(*) FROM Universities WHERE ApprovalStatus='Rejected') AS rejectedUniversities,
           (SELECT COUNT(*) FROM StudentProfiles) AS students, (SELECT COUNT(*) FROM Verifiers) AS verifiers,
           (SELECT COUNT(*) FROM Degrees WHERE DegreeStatus='Valid') AS validDegrees,
           (SELECT COUNT(*) FROM Degrees WHERE DegreeStatus='Revoked') AS revokedDegrees,
           (SELECT COUNT(*) FROM Degrees WHERE DegreeStatus='Pending') AS pendingDegrees,
           (SELECT COUNT(*) FROM VerificationRequests) AS verificationRequests`)).recordset[0]);
});

/* ---------------- Verify a Degree (HEC checks directly) ---------------- */
// By reg. no.: { universityId, registrationNumber [, studentName] }   Upload certificate: multipart "document"
router.post("/verify", upload.single("document"), async (req, res) => {
  const claim = {};
  if (req.file) claim.submittedHash = sha256Hex(req.file.buffer);
  else {
    need(req.body, ["universityId", "registrationNumber"]);
    claim.claimedUniversityId = Number(req.body.universityId);
    claim.claimedReferenceNo = req.body.registrationNumber;
    claim.claimedStudentName = req.body.studentName;
  }
  const pool = await getPool();
  const tx = new sql.Transaction(pool);
  await tx.begin();
  let created;
  try {
    created = await createRequest(tx, { source: "HEC", status: "Pending", ...claim });
    await tx.commit();
  } catch (e) { await tx.rollback(); throw e; }
  const result = await processRequest(pool, created.requestId, { hecAdminId: req.user.hecAdminId });
  res.json({ ...result, receiptUrl: `/api/hec/requests/${created.requestId}/receipt` });
});

/* ---------------- Request Log + processing queue ---------------- */
// ?universityId= &status=Pending|Verified|Failed|... &days=7 &source=Student|Verifier|HEC &search= &page=
router.get("/requests", async (req, res) => {
  const pool = await getPool();
  const where = [];
  const uni = req.query.universityId ? Number(req.query.universityId) : null;
  const days = req.query.days ? Number(req.query.days) : null;
  if (uni) where.push("COALESCE(E.UniversityID, R.ClaimedUniversityID)=@u");
  if (days) where.push("R.RequestDate >= DATEADD(DAY, -@d, GETDATE())");
  if (req.query.source) where.push("R.Source=@src");
  res.json(await listRequests(pool, {
    where,
    bind: (rq) => {
      if (uni) rq.input("u", sql.Int, uni);
      if (days) rq.input("d", sql.Int, days);
      if (req.query.source) rq.input("src", sql.VarChar(20), req.query.source);
    },
    search: req.query.search, status: req.query.status, page: req.query.page, pageSize: req.query.pageSize
  }));
});

// Process the whole queue (Pending + Under Review) in one call
router.post("/requests/process-pending", async (req, res) => {
  const limit = Math.min(Number(req.body?.limit) || 50, 200);
  const pool = await getPool();
  const rows = (await pool.request().input("n", sql.Int, limit)
    .query("SELECT TOP (@n) VerificationRequestID FROM VerificationRequests WHERE RequestStatus IN ('Pending','UnderReview') ORDER BY VerificationRequestID")).recordset;
  const results = [], errors = [];
  for (const r of rows) {
    try {
      const out = await processRequest(pool, r.VerificationRequestID, { hecAdminId: req.user.hecAdminId });
      results.push({ referenceNo: out.referenceNo, status: out.status });
    } catch (e) { errors.push({ requestId: r.VerificationRequestID, error: e.message }); }
  }
  await audit(req.user.userId, "HEC_PROCESS_QUEUE", `${results.length} processed, ${errors.length} errors`);
  res.json({ processed: results.length, results, errors });
});

router.post("/requests/:id/process", async (req, res) => {
  const out = await processRequest(await getPool(), Number(req.params.id), { hecAdminId: req.user.hecAdminId });
  res.json(out);
});

// Reject (e.g. fraud / bad data) - the fee is refunded
router.post("/requests/:id/reject", async (req, res) => {
  need(req.body, ["reason"]);
  const id = Number(req.params.id);
  const pool = await getPool();
  const row = (await pool.request().input("id", sql.Int, id).query(`
    SELECT R.ReferenceNo, V.UserID AS VerifierUserID, S.UserID AS StudentUserID
    FROM VerificationRequests R LEFT JOIN Verifiers V ON V.VerifierID=R.VerifierID LEFT JOIN StudentProfiles S ON S.StudentID=R.StudentID
    WHERE R.VerificationRequestID=@id`)).recordset[0];
  if (!row) throw new HttpError(404, "Request not found");
  const tx = new sql.Transaction(pool);
  await tx.begin();
  let refund;
  try {
    const upd = await new sql.Request(tx).input("id", sql.Int, id).input("h", sql.Int, req.user.hecAdminId)
      .query(`UPDATE VerificationRequests SET RequestStatus='Rejected', ProcessedAt=GETDATE(), ProcessedByHECAdminID=@h
              WHERE VerificationRequestID=@id AND RequestStatus IN ('Pending','UnderReview')`);
    if (!upd.rowsAffected[0]) throw new HttpError(409, "Only pending / under-review requests can be rejected");
    refund = await refundPayment(tx, id, `Refund for rejected request ${row.ReferenceNo}`);
    await tx.commit();
  } catch (e) { await tx.rollback(); throw e; }
  await notify(row.VerifierUserID || row.StudentUserID, "Verification", "Request rejected", `Request ${row.ReferenceNo} was rejected: ${req.body.reason}`, { type: "VerificationRequest", id });
  await audit(req.user.userId, "HEC_REQUEST_REJECTED", `${row.ReferenceNo}: ${req.body.reason}`);
  res.json({ requestId: id, status: "Rejected", refunded: refund?.amount ?? 0 });
});

router.get("/requests/:id", async (req, res) => {
  const d = await getDetail(await getPool(), Number(req.params.id));
  if (!d) throw new HttpError(404, "Request not found");
  res.json(d);
});

// "Download Audit Receipt"
router.get("/requests/:id/receipt", async (req, res) => {
  const d = await getDetail(await getPool(), Number(req.params.id));
  if (!d) throw new HttpError(404, "Request not found");
  res.set({ "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="${d.request.referenceNo}-receipt.pdf"` })
    .send(buildReportPdf(d, "Audit Receipt"));
});

/* ---------------- Universities ---------------- */
// ?connection=All|Connected|Syncing|Offline &status=Pending|Approved|Rejected
router.get("/universities", async (req, res) => {
  const pool = await getPool();
  const conn = req.query.connection && req.query.connection !== "All" ? req.query.connection : null;
  const r = await pool.request().input("c", sql.VarChar(20), conn).input("a", sql.VarChar(30), req.query.status || null).query(`
    SELECT * FROM (
      SELECT U.UniversityID, U.UniversityName, U.Email, U.Address, U.WalletAddress, U.ApprovalStatus, U.ApprovedDate, U.IsActive,
        (SELECT COUNT(*) FROM BlockchainRecords B JOIN Degrees D ON D.DegreeID=B.DegreeID JOIN Enrollments E ON E.EnrollmentID=D.EnrollmentID
          WHERE E.UniversityID=U.UniversityID) AS degreesOnChain,
        (SELECT MAX(B.RegisteredAt) FROM BlockchainRecords B JOIN Degrees D ON D.DegreeID=B.DegreeID JOIN Enrollments E ON E.EnrollmentID=D.EnrollmentID
          WHERE E.UniversityID=U.UniversityID) AS lastSync,
        CASE WHEN U.ApprovalStatus <> 'Approved' OR U.IsActive = 0 THEN 'Offline'
             WHEN EXISTS (SELECT 1 FROM Degrees D JOIN Enrollments E ON E.EnrollmentID=D.EnrollmentID
                          WHERE E.UniversityID=U.UniversityID AND D.DegreeStatus='Pending') THEN 'Syncing'
             ELSE 'Connected' END AS connectionStatus
      FROM Universities U) X
    WHERE (@c IS NULL OR X.connectionStatus=@c) AND (@a IS NULL OR X.ApprovalStatus=@a)
    ORDER BY X.UniversityID`);
  res.json(r.recordset);
});

// "Onboard": HEC adds a university directly (approved immediately + wallet whitelisted)
router.post("/universities", async (req, res) => {
  need(req.body, ["universityName", "email", "address", "walletAddress", "adminName", "adminEmail"]);
  const b = req.body;
  if (!ethers.isAddress(b.walletAddress)) throw new HttpError(400, "Invalid wallet address");
  const pool = await getPool();
  const dup = await pool.request().input("e", sql.VarChar(150), b.adminEmail).query("SELECT 1 FROM Users WHERE Email=@e");
  if (dup.recordset.length) throw new HttpError(409, "Admin email already registered");

  const temp = crypto.randomBytes(5).toString("hex") + "Aa1";
  const hash = await bcrypt.hash(temp, 10);
  const tx = new sql.Transaction(pool);
  await tx.begin();
  let universityId;
  try {
    const uni = await new sql.Request(tx).input("n", sql.VarChar(150), b.universityName).input("e", sql.VarChar(150), b.email)
      .input("a", sql.VarChar(255), b.address).input("w", sql.VarChar(42), b.walletAddress).input("h", sql.Int, req.user.hecAdminId)
      .query(`INSERT INTO Universities (UniversityName,Email,Address,WalletAddress,ApprovalStatus,ApprovedDate,ApprovedByHECAdminID)
              OUTPUT INSERTED.UniversityID VALUES (@n,@e,@a,@w,'Approved',GETDATE(),@h)`);
    universityId = uni.recordset[0].UniversityID;
    const usr = await new sql.Request(tx).input("n", sql.VarChar(100), b.adminName).input("e", sql.VarChar(150), b.adminEmail).input("h", sql.VarChar(255), hash)
      .query("INSERT INTO Users (FullName,Email,PasswordHash,Role) OUTPUT INSERTED.UserID VALUES (@n,@e,@h,'UniversityAdmin')");
    await new sql.Request(tx).input("u", sql.Int, usr.recordset[0].UserID).input("uni", sql.Int, universityId)
      .query("INSERT INTO UniversityAdmins (UserID,UniversityID) VALUES (@u,@uni)");
    await new sql.Request(tx).input("u", sql.Int, universityId).input("h", sql.Int, req.user.hecAdminId)
      .query("INSERT INTO HECReviews (UniversityID,HECAdminID,ReviewStatus,Remarks) VALUES (@u,@h,'Approved','Onboarded directly by HEC')");
    await tx.commit();
  } catch (e) { await tx.rollback(); throw e; }

  let chainResult = null, chainError = null;
  try { chainResult = await chain.setIssuer(b.walletAddress, universityId, true); } catch (e) { chainError = e.shortMessage || e.message; }
  try {
    await sendMail({ to: b.adminEmail, subject: "Your university has been onboarded",
      text: `Hello ${b.adminName},\n\n${b.universityName} is now registered. Sign in with ${b.adminEmail} and the temporary password: ${temp}\nPlease change it after logging in.` });
  } catch { /* dev: password is exposed below */ }
  await audit(req.user.userId, "UNIVERSITY_ONBOARDED", `UniversityID ${universityId}`);
  res.status(chainError ? 502 : 201).json({
    universityId, status: "Approved", blockchain: chainResult,
    ...(chainError && { warning: `Saved, but blockchain registration failed (${chainError}). Re-approve via POST /api/universities/${universityId}/review.` }),
    ...(devExpose() && { devTempPassword: temp })
  });
});

router.patch("/universities/:id/active", async (req, res) => {
  need(req.body, ["isActive"]);
  const id = Number(req.params.id);
  const active = req.body.isActive === true || req.body.isActive === "true";
  const pool = await getPool();
  const u = (await pool.request().input("id", sql.Int, id).query("SELECT ApprovalStatus, WalletAddress FROM Universities WHERE UniversityID=@id")).recordset[0];
  if (!u) throw new HttpError(404, "University not found");
  let chainResult = null;
  if (u.WalletAddress && u.ApprovalStatus === "Approved") chainResult = await chain.setIssuer(u.WalletAddress, id, active);
  await pool.request().input("id", sql.Int, id).input("a", sql.Bit, active ? 1 : 0).query("UPDATE Universities SET IsActive=@a WHERE UniversityID=@id");
  await audit(req.user.userId, active ? "UNIVERSITY_REACTIVATED" : "UNIVERSITY_SUSPENDED", `UniversityID ${id}`);
  await notifyUniversityAdmins(id, "System", active ? "University reactivated" : "University suspended",
    active ? "HEC has reactivated your university." : "HEC has suspended your university. Degree issuing is disabled.");
  res.json({ universityId: id, isActive: active, blockchain: chainResult });
});

/* ---------------- Degrees (oversight) ---------------- */
router.get("/degrees", async (req, res) => {
  const pool = await getPool();
  const rq = pool.request();
  const where = [];
  if (req.query.universityId) { rq.input("u", sql.Int, Number(req.query.universityId)); where.push("E.UniversityID=@u"); }
  if (req.query.status) { rq.input("s", sql.VarChar(30), req.query.status); where.push("D.DegreeStatus=@s"); }
  res.json((await rq.query(`
    SELECT D.DegreeID, D.DegreeTitle, D.IssueDate, D.DegreeStatus, D.DocumentHash, E.RegistrationNumber,
           Usr.FullName AS StudentName, Uni.UniversityName, B.TransactionHash, B.BlockNumber
    FROM Degrees D JOIN Enrollments E ON E.EnrollmentID=D.EnrollmentID JOIN StudentProfiles S ON S.StudentID=E.StudentID
    JOIN Users Usr ON Usr.UserID=S.UserID JOIN Universities Uni ON Uni.UniversityID=E.UniversityID
    LEFT JOIN BlockchainRecords B ON B.DegreeID=D.DegreeID
    ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY D.DegreeID DESC`)).recordset);
});

router.post("/degrees/:id/revoke", async (req, res) => {
  need(req.body, ["reason"]);
  const pool = await getPool();
  const d = (await pool.request().input("id", sql.Int, Number(req.params.id))
    .query("SELECT DegreeID, DocumentHash, DegreeStatus FROM Degrees WHERE DegreeID=@id")).recordset[0];
  if (!d) throw new HttpError(404, "Degree not found");
  if (d.DegreeStatus !== "Valid") throw new HttpError(400, `Cannot revoke a ${d.DegreeStatus} degree`);
  const result = await chain.revokeDegreeAsHec(d.DocumentHash);
  await pool.request().input("id", sql.Int, d.DegreeID).query("UPDATE Degrees SET DegreeStatus='Revoked' WHERE DegreeID=@id");
  await audit(req.user.userId, "DEGREE_REVOKED_BY_HEC", `DegreeID ${d.DegreeID} reason: ${req.body.reason}`);
  res.json({ degreeId: d.DegreeID, status: "Revoked", blockchain: result });
});

/* ---------------- Settlements (60/40) ---------------- */
// ?period=thisMonth|lastMonth|all
router.get("/settlements", async (req, res) => {
  const pool = await getPool();
  const range = periodClause(req.query.period);
  const totals = (await pool.request().query(`
    SELECT COALESCE(SUM(P.TotalAmount),0) AS totalCollected, COALESCE(SUM(P.HECShare),0) AS hecShare,
           COALESCE(SUM(P.UniversityShare),0) AS universityShare,
           COALESCE(SUM(CASE WHEN P.SettlementStatus='Pending' THEN P.UniversityShare ELSE 0 END),0) AS awaitingDisbursement
    FROM Payments P WHERE P.PaymentStatus='Paid' AND P.VerificationRequestID IN (SELECT VerificationRequestID FROM VerificationResults) AND ${range}`)).recordset[0];
  const universities = (await pool.request().query(`
    SELECT U.UniversityID, U.UniversityName, COUNT(*) AS requests, SUM(P.TotalAmount) AS collected,
           SUM(P.UniversityShare) AS universityShare, SUM(P.HECShare) AS hecShare,
           CASE WHEN SUM(CASE WHEN P.SettlementStatus='Pending' THEN 1 ELSE 0 END)=0 THEN 'Settled' ELSE 'Pending' END AS status
    FROM Payments P JOIN Universities U ON U.UniversityID=P.UniversityID
    WHERE P.PaymentStatus='Paid' AND ${range} GROUP BY U.UniversityID, U.UniversityName ORDER BY U.UniversityName`)).recordset;
  res.json({ period: req.query.period || "thisMonth", split: { universityPercent: pricing.universitySharePercent, hecPercent: 100 - pricing.universitySharePercent }, totals, universities });
});

// Mark a university's share for the period as disbursed
router.post("/settlements/settle", async (req, res) => {
  need(req.body, ["universityId"]);
  const id = Number(req.body.universityId);
  const range = periodClause(req.body.period);
  const pool = await getPool();
  const sum = (await pool.request().input("u", sql.Int, id).query(`
    SELECT COUNT(*) AS n, COALESCE(SUM(P.UniversityShare),0) AS amount FROM Payments P
    WHERE P.UniversityID=@u AND P.PaymentStatus='Paid' AND P.SettlementStatus='Pending' AND ${range}`)).recordset[0];
  if (!sum.n) throw new HttpError(400, "Nothing to settle for this university in the selected period");
  await pool.request().input("u", sql.Int, id)
    .query(`UPDATE P SET SettlementStatus='Settled' FROM Payments P WHERE P.UniversityID=@u AND P.PaymentStatus='Paid' AND P.SettlementStatus='Pending' AND ${range}`);
  await notifyUniversityAdmins(id, "Payment", "Fee share settled", `HEC has settled Rs. ${sum.amount} for ${sum.n} verification(s).`);
  await audit(req.user.userId, "SETTLEMENT_PAID", `UniversityID ${id}: Rs ${sum.amount}`);
  res.json({ universityId: id, settledPayments: sum.n, amount: sum.amount });
});

/* ---------------- Package pricing (editable by HEC) ---------------- */
router.get("/packages", async (req, res) => {
  const pool = await getPool();
  res.json((await pool.request().query("SELECT PackageID, PackageName, Credits, Price, IsActive FROM VerificationPackages ORDER BY Credits")).recordset);
});

router.post("/packages", async (req, res) => {
  need(req.body, ["packageName", "credits", "price"]);
  const credits = Number(req.body.credits), price = Number(req.body.price);
  if (!(credits > 0 && price > 0)) throw new HttpError(400, "credits and price must be positive");
  const pool = await getPool();
  const r = await pool.request().input("n", sql.VarChar(100), req.body.packageName).input("c", sql.Int, credits).input("p", sql.Decimal(10, 2), price)
    .query("INSERT INTO VerificationPackages (PackageName,Credits,Price) OUTPUT INSERTED.PackageID VALUES (@n,@c,@p)");
  await audit(req.user.userId, "PACKAGE_CREATED", req.body.packageName);
  res.status(201).json({ packageId: r.recordset[0].PackageID });
});

router.patch("/packages/:id", async (req, res) => {
  const pool = await getPool();
  const r = await pool.request().input("id", sql.Int, Number(req.params.id))
    .input("n", sql.VarChar(100), req.body.packageName ?? null).input("p", sql.Decimal(10, 2), req.body.price ?? null)
    .input("a", sql.Bit, req.body.isActive === undefined ? null : req.body.isActive ? 1 : 0)
    .query(`UPDATE VerificationPackages SET PackageName=COALESCE(@n,PackageName), Price=COALESCE(@p,Price), IsActive=COALESCE(@a,IsActive) WHERE PackageID=@id`);
  if (!r.rowsAffected[0]) throw new HttpError(404, "Package not found");
  await audit(req.user.userId, "PACKAGE_UPDATED", `PackageID ${req.params.id}`);
  res.json({ packageId: Number(req.params.id), updated: true });
});

/* ---------------- Audit trail ---------------- */
router.get("/audit-logs", async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 50, 200);
  const pool = await getPool();
  const rq = pool.request().input("limit", sql.Int, limit);
  const where = [];
  if (req.query.userId) { rq.input("uid", sql.Int, Number(req.query.userId)); where.push("A.UserID=@uid"); }
  if (req.query.action) { rq.input("act", sql.VarChar(100), req.query.action); where.push("A.Action=@act"); }
  res.json((await rq.query(`
    SELECT TOP (@limit) A.AuditLogID, A.UserID, U.FullName, U.Role, A.Action, A.Details, A.ActionDate
    FROM AuditLogs A LEFT JOIN Users U ON U.UserID=A.UserID ${where.length ? "WHERE " + where.join(" AND ") : ""}
    ORDER BY A.AuditLogID DESC`)).recordset);
});

module.exports = router;
