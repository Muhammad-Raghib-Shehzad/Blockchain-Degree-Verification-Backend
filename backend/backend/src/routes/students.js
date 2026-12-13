const router = require("express").Router();
const fs = require("fs");
const path = require("path");
const { sql, getPool } = require("../config/db");
const { HttpError, need } = require("../utils/http");
const { sha256Hex } = require("../utils/hash");
const { audit } = require("../utils/audit");
const { newRef } = require("../utils/ref");
const pricing = require("../config/pricing");
const { authenticate, authorize } = require("../middleware/auth");
const { buildTranscript } = require("../services/transcript");
const { getOrCreateWallet, credit, debit } = require("../services/wallet");
const { createPayment, refundPayment } = require("../services/payments");
const { createRequest, listRequests, getDetail, buildReportPdf } = require("../services/requests");
const { processRequest } = require("../services/processor");
const gateway = require("../services/gateway");
const { notify, notifyHec } = require("../services/notify");
const chain = require("../blockchain/chain");

const UPLOAD_DIR = path.resolve(__dirname, "..", "..", "uploads");
router.use(authenticate, authorize("Student"));

/* ---------------- profile / dashboard ---------------- */
router.get("/me", async (req, res) => {
  const pool = await getPool();
  const r = await pool.request().input("s", sql.Int, req.user.studentId).query(`
    SELECT U.UserID, U.FullName, U.Email, U.CreatedAt, S.StudentID, S.CNIC, S.FatherName, S.DateOfBirth, S.ChainAddress AS walletAddress
    FROM StudentProfiles S JOIN Users U ON U.UserID = S.UserID WHERE S.StudentID=@s`);
  res.json(r.recordset[0]);
});

// Dashboard: status cards, My Degrees (with Request Verification), recent activity
router.get("/me/dashboard", async (req, res) => {
  const pool = await getPool();
  const rq = () => pool.request().input("s", sql.Int, req.user.studentId);
  const counts = (await rq().query(`
    SELECT
      (SELECT COUNT(*) FROM Degrees D JOIN Enrollments E ON E.EnrollmentID=D.EnrollmentID WHERE E.StudentID=@s) AS degrees,
      (SELECT COUNT(*) FROM Degrees D JOIN Enrollments E ON E.EnrollmentID=D.EnrollmentID WHERE E.StudentID=@s AND D.DegreeStatus='Valid') AS onBlockchain,
      (SELECT COUNT(*) FROM VerificationRequests R JOIN VerificationResults X ON X.VerificationRequestID=R.VerificationRequestID
        WHERE R.StudentID=@s AND R.Source='Student' AND X.VerificationStatus='Verified') AS verifiedRequests,
      (SELECT COUNT(*) FROM VerificationRequests R WHERE R.StudentID=@s AND R.Source='Student' AND R.RequestStatus IN ('Pending','UnderReview')) AS pendingRequests`)).recordset[0];
  const degrees = (await rq().query(`
    SELECT D.DegreeID, D.DegreeTitle, D.DegreeStatus, D.IssueDate, Uni.UniversityName,
      CASE WHEN D.DegreeStatus='Valid' AND NOT EXISTS (
        SELECT 1 FROM VerificationRequests R WHERE R.DegreeID=D.DegreeID AND R.StudentID=@s AND R.Source='Student' AND R.RequestStatus IN ('Pending','UnderReview'))
        THEN 1 ELSE 0 END AS canRequestVerification
    FROM Degrees D JOIN Enrollments E ON E.EnrollmentID=D.EnrollmentID JOIN Universities Uni ON Uni.UniversityID=E.UniversityID
    WHERE E.StudentID=@s ORDER BY D.DegreeID DESC`)).recordset;
  const wallet = await getOrCreateWallet(pool, req.user.userId);
  const activity = (await pool.request().input("u", sql.Int, req.user.userId)
    .query("SELECT TOP 10 Category, Title, Message, CreatedAt FROM Notifications WHERE UserID=@u ORDER BY NotificationID DESC")).recordset;
  res.json({ cards: counts, wallet: { balance: wallet.Balance, currency: wallet.Currency }, degrees, recentActivity: activity });
});

/* ---------------- enrollments / transcripts / degrees ---------------- */
router.get("/me/enrollments", async (req, res) => {
  const pool = await getPool();
  const r = await pool.request().input("s", sql.Int, req.user.studentId).query(`
    SELECT E.EnrollmentID, E.RegistrationNumber, E.EnrollmentStatus, E.AdmissionDate, E.GraduationDate,
           Uni.UniversityName, P.ProgramName, P.ProgramLevel, P.DurationYears,
           CASE WHEN E.EnrollmentStatus='Graduated' THEN 'Completed' ELSE 'In Progress' END AS progressLabel
    FROM Enrollments E JOIN Universities Uni ON Uni.UniversityID=E.UniversityID JOIN AcademicPrograms P ON P.ProgramID=E.ProgramID
    WHERE E.StudentID=@s ORDER BY E.EnrollmentID DESC`);
  res.json(r.recordset);
});

// Semester transcripts; semesters are tagged Verified once the degree is on-chain
router.get("/me/enrollments/:id/transcript", async (req, res) => {
  const id = Number(req.params.id);
  const pool = await getPool();
  const own = await pool.request().input("e", sql.Int, id).input("s", sql.Int, req.user.studentId)
    .query("SELECT 1 FROM Enrollments WHERE EnrollmentID=@e AND StudentID=@s");
  if (!own.recordset.length) throw new HttpError(404, "Enrollment not found");
  const t = await buildTranscript(pool, id);
  const v = await pool.request().input("e", sql.Int, id).query("SELECT 1 FROM Degrees WHERE EnrollmentID=@e AND DegreeStatus='Valid'");
  const verified = v.recordset.length > 0;
  t.semesters = t.semesters.map((s) => ({ ...s, tag: verified ? "Verified" : "Pending" }));
  res.json(t);
});

router.get("/me/degrees", async (req, res) => {
  const pool = await getPool();
  const r = await pool.request().input("s", sql.Int, req.user.studentId).query(`
    SELECT D.DegreeID, D.DegreeTitle, D.IssueDate, D.DegreeStatus, D.DocumentHash, E.RegistrationNumber, Uni.UniversityName, P.ProgramName,
           B.TransactionHash, B.BlockNumber, B.ContractAddress
    FROM Degrees D JOIN Enrollments E ON E.EnrollmentID=D.EnrollmentID
    JOIN Universities Uni ON Uni.UniversityID=E.UniversityID JOIN AcademicPrograms P ON P.ProgramID=E.ProgramID
    LEFT JOIN BlockchainRecords B ON B.DegreeID=D.DegreeID
    WHERE E.StudentID=@s ORDER BY D.DegreeID DESC`);
  res.json(r.recordset);
});

async function getOwnDegree(pool, degreeId, studentId) {
  const d = (await pool.request().input("d", sql.Int, degreeId).input("s", sql.Int, studentId).query(`
    SELECT D.DegreeID, D.DocumentPath, D.DocumentHash, D.DegreeStatus FROM Degrees D
    JOIN Enrollments E ON E.EnrollmentID=D.EnrollmentID WHERE D.DegreeID=@d AND E.StudentID=@s`)).recordset[0];
  if (!d) throw new HttpError(404, "Degree not found");
  return d;
}

router.get("/me/degrees/:id/download", async (req, res) => {
  const pool = await getPool();
  const d = await getOwnDegree(pool, Number(req.params.id), req.user.studentId);
  if (!d.DocumentPath) throw new HttpError(404, "No document on file");
  const full = path.resolve(__dirname, "..", "..", d.DocumentPath);
  if (!full.startsWith(UPLOAD_DIR + path.sep)) throw new HttpError(400, "Invalid document path");
  if (!fs.existsSync(full)) throw new HttpError(404, "Document file missing");
  const buf = fs.readFileSync(full);
  if (sha256Hex(buf) !== d.DocumentHash) throw new HttpError(500, "Stored document failed its integrity check");
  await audit(req.user.userId, "DEGREE_DOWNLOADED", `DegreeID ${d.DegreeID}`);
  res.set({ "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="degree-${d.DegreeID}.pdf"` }).send(buf);
});

router.get("/me/degrees/:id/share", async (req, res) => {
  const pool = await getPool();
  const d = await getOwnDegree(pool, Number(req.params.id), req.user.studentId);
  const onChain = await chain.verifyDegree(d.DocumentHash);
  res.json({
    degreeId: d.DegreeID, status: d.DegreeStatus, documentHash: d.DocumentHash,
    publicVerificationUrl: `${req.protocol}://${req.get("host")}/api/verification/public/${d.DocumentHash}`,
    onChain: { registered: onChain.exists, revoked: onChain.revoked }
  });
});

// Who verified my degrees (third parties)
router.get("/me/verification-activity", async (req, res) => {
  const pool = await getPool();
  const r = await pool.request().input("s", sql.Int, req.user.studentId).query(`
    SELECT R.ReferenceNo, R.RequestDate, COALESCE(V.OrganizationName,'HEC') AS requester, V.OrganizationType,
           Res.VerificationStatus, D.DegreeTitle
    FROM VerificationRequests R
    JOIN Degrees D ON D.DegreeID=R.DegreeID JOIN Enrollments E ON E.EnrollmentID=D.EnrollmentID
    LEFT JOIN Verifiers V ON V.VerifierID=R.VerifierID
    LEFT JOIN VerificationResults Res ON Res.VerificationRequestID=R.VerificationRequestID
    WHERE E.StudentID=@s AND R.Source <> 'Student' ORDER BY R.RequestDate DESC`);
  res.json(r.recordset);
});

/* ---------------- E-WALLET ---------------- */
router.get("/me/wallet", async (req, res) => {
  const pool = await getPool();
  const w = await getOrCreateWallet(pool, req.user.userId);
  const tx = (await pool.request().input("w", sql.Int, w.WalletID).query(
    "SELECT TOP 10 TxType, Amount, BalanceAfter, Method, Reference, Description, CreatedAt FROM WalletTransactions WHERE WalletID=@w ORDER BY WalletTransactionID DESC")).recordset;
  res.json({
    balance: w.Balance, currency: w.Currency, verificationFee: pricing.studentRequestFee,
    topUp: { min: pricing.topUpMin, max: pricing.topUpMax, methods: gateway.METHODS }, recentTransactions: tx
  });
});

router.get("/me/wallet/transactions", async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const size = Math.min(Math.max(1, Number(req.query.pageSize) || 20), 100);
  const pool = await getPool();
  const w = await getOrCreateWallet(pool, req.user.userId);
  const r = await pool.request().input("w", sql.Int, w.WalletID).input("o", sql.Int, (page - 1) * size).input("n", sql.Int, size).query(
    `SELECT TxType, Amount, BalanceAfter, Method, Reference, VerificationRequestID, Description, CreatedAt
     FROM WalletTransactions WHERE WalletID=@w ORDER BY WalletTransactionID DESC OFFSET @o ROWS FETCH NEXT @n ROWS ONLY`);
  res.json({ page, pageSize: size, items: r.recordset });
});

router.post("/me/wallet/topup", async (req, res) => {
  need(req.body, ["amount", "method"]);
  const amount = pricing.round2(Number(req.body.amount));
  if (!(amount >= pricing.topUpMin && amount <= pricing.topUpMax))
    throw new HttpError(400, `Top-up must be between Rs. ${pricing.topUpMin} and Rs. ${pricing.topUpMax}`);
  const pool = await getPool();
  const w = await getOrCreateWallet(pool, req.user.userId);
  const paid = await gateway.charge({ amount, method: req.body.method, purpose: "Wallet top-up" });

  const tx = new sql.Transaction(pool);
  await tx.begin();
  let result;
  try {
    result = await credit(tx, w.WalletID, amount, "TopUp", { method: paid.method, reference: paid.reference, description: "Wallet top-up" });
    await tx.commit();
  } catch (e) { await tx.rollback(); throw e; }
  await notify(req.user.userId, "Payment", "Wallet topped up", `Rs. ${amount} added to your wallet. New balance: Rs. ${result.balanceAfter}.`);
  await audit(req.user.userId, "WALLET_TOPUP", `Rs ${amount} via ${paid.method}`);
  res.status(201).json({ amount, balance: result.balanceAfter, reference: paid.reference });
});

/* ---------------- VERIFICATION REQUESTS (paid from the wallet) ---------------- */
router.post("/me/verification-requests", async (req, res) => {
  need(req.body, ["degreeId"]);
  const pool = await getPool();
  const d = (await pool.request().input("d", sql.Int, Number(req.body.degreeId)).input("s", sql.Int, req.user.studentId)
    .query(`SELECT D.DegreeID, D.DegreeStatus FROM Degrees D JOIN Enrollments E ON E.EnrollmentID=D.EnrollmentID
            WHERE D.DegreeID=@d AND E.StudentID=@s`)).recordset[0];
  if (!d) throw new HttpError(404, "Degree not found");
  if (d.DegreeStatus !== "Valid") throw new HttpError(400, "Only issued (Valid) degrees can be verified");
  const active = await pool.request().input("d", sql.Int, d.DegreeID).input("s", sql.Int, req.user.studentId)
    .query("SELECT 1 FROM VerificationRequests WHERE DegreeID=@d AND StudentID=@s AND Source='Student' AND RequestStatus IN ('Pending','UnderReview')");
  if (active.recordset.length) throw new HttpError(409, "A request for this degree is already in progress");

  const fee = pricing.studentRequestFee;
  const wallet = await getOrCreateWallet(pool, req.user.userId);
  let topUp = null;
  if (wallet.Balance < fee) {
    const shortfall = pricing.round2(fee - wallet.Balance);
    if (!req.body.topUpMethod)
      throw new HttpError(402, "Insufficient wallet balance", {
        code: "INSUFFICIENT_BALANCE", balance: wallet.Balance, required: fee, shortfall,
        hint: "Top up the wallet, or resend this request with topUpMethod (Card | BankTransfer | MobileWallet) to top up the shortfall automatically."
      });
    topUp = await gateway.charge({ amount: shortfall, method: req.body.topUpMethod, purpose: "Top-up at checkout" });
  }

  const tx = new sql.Transaction(pool);
  await tx.begin();
  let created, paid;
  try {
    if (topUp) await credit(tx, wallet.WalletID, topUp.amount, "TopUp", { method: topUp.method, reference: topUp.reference, description: "Top-up at checkout" });
    created = await createRequest(tx, { source: "Student", status: "UnderReview", studentId: req.user.studentId, degreeId: d.DegreeID });
    paid = await debit(tx, wallet.WalletID, fee, { requestId: created.requestId, reference: newRef("WTX"), description: `Verification fee ${created.referenceNo}` });
    await createPayment(tx, { requestId: created.requestId, amount: fee, status: "Paid", method: "Wallet", payerUserId: req.user.userId, reference: paid.reference });
    await tx.commit();
  } catch (e) { await tx.rollback(); throw e; }

  await notify(req.user.userId, "Payment", "Payment successful", `Rs. ${fee} paid from your wallet for request ${created.referenceNo}.`, { type: "VerificationRequest", id: created.requestId });
  await notifyHec("Verification", "New student request", `${created.referenceNo} is awaiting review.`, { type: "VerificationRequest", id: created.requestId });
  await audit(req.user.userId, "STUDENT_REQUEST_CREATED", created.referenceNo);

  let result;
  if (pricing.autoProcess()) result = await processRequest(pool, created.requestId, {});
  res.status(201).json({
    requestId: created.requestId, referenceNo: created.referenceNo, fee,
    status: result ? result.status : "Under Review", wallet: { balanceAfter: paid.balanceAfter, toppedUp: topUp ? topUp.amount : 0 },
    paymentReference: paid.reference, ...(result && { result })
  });
});

router.get("/me/verification-requests", async (req, res) => {
  const pool = await getPool();
  res.json(await listRequests(pool, {
    where: ["R.StudentID=@s", "R.Source='Student'"], bind: (rq) => rq.input("s", sql.Int, req.user.studentId),
    search: req.query.search, status: req.query.status, page: req.query.page, pageSize: req.query.pageSize
  }));
});

async function ownRequest(pool, id, studentId) {
  const d = await getDetail(pool, id);
  if (!d || d.request.requestStudentId !== studentId || d.request.source !== "Student") throw new HttpError(404, "Request not found");
  return d;
}

router.get("/me/verification-requests/:id", async (req, res) => {
  res.json(await ownRequest(await getPool(), Number(req.params.id), req.user.studentId));
});

router.get("/me/verification-requests/:id/report", async (req, res) => {
  const d = await ownRequest(await getPool(), Number(req.params.id), req.user.studentId);
  res.set({ "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="${d.request.referenceNo}.pdf"` })
    .send(buildReportPdf(d));
});

// Withdraw while Under Review -> full refund to the wallet
router.post("/me/verification-requests/:id/withdraw", async (req, res) => {
  const id = Number(req.params.id);
  const pool = await getPool();
  const d = await ownRequest(pool, id, req.user.studentId);
  const tx = new sql.Transaction(pool);
  await tx.begin();
  let refund;
  try {
    const upd = await new sql.Request(tx).input("id", sql.Int, id)
      .query("UPDATE VerificationRequests SET RequestStatus='Withdrawn', ProcessedAt=GETDATE() WHERE VerificationRequestID=@id AND RequestStatus='UnderReview'");
    if (!upd.rowsAffected[0]) throw new HttpError(409, "Only requests that are still under review can be withdrawn");
    refund = await refundPayment(tx, id, `Refund for withdrawn request ${d.request.referenceNo}`);
    await tx.commit();
  } catch (e) { await tx.rollback(); throw e; }
  await notify(req.user.userId, "Payment", "Request withdrawn", `Request ${d.request.referenceNo} withdrawn. Rs. ${refund?.amount ?? 0} refunded to your wallet.`, { type: "VerificationRequest", id });
  await audit(req.user.userId, "STUDENT_REQUEST_WITHDRAWN", d.request.referenceNo);
  res.json({ requestId: id, status: "Withdrawn", refunded: refund?.amount ?? 0, balanceAfter: refund?.balanceAfter ?? null });
});

module.exports = router;
