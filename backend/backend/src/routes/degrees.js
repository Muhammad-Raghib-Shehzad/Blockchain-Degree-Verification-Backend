const router = require("express").Router();
const fs = require("fs");
const path = require("path");
const { sql, getPool } = require("../config/db");
const { HttpError, need } = require("../utils/http");
const { sha256Hex } = require("../utils/hash");
const { audit } = require("../utils/audit");
const { authenticate, authorize } = require("../middleware/auth");
const upload = require("../middleware/upload");
const chain = require("../blockchain/chain");
const { notify } = require("../services/notify");

const UPLOAD_DIR = path.resolve(__dirname, "..", "..", "uploads");
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const DEGREE_SELECT = `
  SELECT D.DegreeID, D.DegreeTitle, D.IssueDate, D.DocumentHash, D.DegreeStatus,
         E.EnrollmentID, E.RegistrationNumber, E.UniversityID, E.StudentID,
         Usr.FullName AS StudentName, Uni.UniversityName, P.ProgramName,
         B.ContractAddress, B.TransactionHash, B.BlockNumber, B.BlockchainHash, B.RegisteredAt AS CommittedAt
  FROM Degrees D
  JOIN Enrollments E ON E.EnrollmentID = D.EnrollmentID
  JOIN StudentProfiles S ON S.StudentID = E.StudentID
  JOIN Users Usr ON Usr.UserID = S.UserID
  JOIN Universities Uni ON Uni.UniversityID = E.UniversityID
  JOIN AcademicPrograms P ON P.ProgramID = E.ProgramID
  LEFT JOIN BlockchainRecords B ON B.DegreeID = D.DegreeID`;

// Writes the hash on-chain, records it in BlockchainRecords and marks the degree Valid
async function anchorOnChain(pool, degreeId, hexHash) {
  const result = await chain.issueDegree(hexHash);
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    await new sql.Request(tx).input("d", sql.Int, degreeId).input("c", sql.VarChar(100), chain.contractAddress)
      .input("t", sql.VarChar(100), result.txHash).input("b", sql.BigInt, result.blockNumber).input("h", sql.VarChar(66), chain.toBytes32(hexHash))
      .query("INSERT INTO BlockchainRecords (DegreeID,ContractAddress,TransactionHash,BlockNumber,BlockchainHash) VALUES (@d,@c,@t,@b,@h)");
    await new sql.Request(tx).input("d", sql.Int, degreeId).query("UPDATE Degrees SET DegreeStatus='Valid' WHERE DegreeID=@d");
    await tx.commit();
  } catch (e) { await tx.rollback(); throw e; }
  return result;
}

// Hash + save + DB row + blockchain. A chain failure leaves the degree Pending (appears in the Upload Queue as "Failed").
async function createAndAnchor(pool, { buffer, enrollmentId, degreeTitle, issueDate, universityAdminId }) {
  const hash = sha256Hex(buffer);
  const dup = (await pool.request().input("h", sql.VarChar(64), hash)
    .query("SELECT DegreeID, EnrollmentID, DegreeStatus FROM Degrees WHERE DocumentHash=@h")).recordset[0];
  let degreeId;
  if (dup) {
    if (dup.DegreeStatus === "Pending" && dup.EnrollmentID === enrollmentId) degreeId = dup.DegreeID; // retry
    else throw new HttpError(409, "This exact document is already registered");
  } else {
    fs.writeFileSync(path.join(UPLOAD_DIR, `${hash}.pdf`), buffer);
    const ins = await pool.request()
      .input("e", sql.Int, enrollmentId).input("t", sql.VarChar(150), degreeTitle).input("i", sql.Date, issueDate)
      .input("p", sql.VarChar(500), `uploads/${hash}.pdf`).input("h", sql.VarChar(64), hash).input("by", sql.Int, universityAdminId)
      .query(`INSERT INTO Degrees (EnrollmentID,DegreeTitle,IssueDate,DocumentPath,DocumentHash,DegreeStatus,UploadedBy)
              OUTPUT INSERTED.DegreeID VALUES (@e,@t,@i,@p,@h,'Pending',@by)`);
    degreeId = ins.recordset[0].DegreeID;
  }
  try {
    const blockchain = await anchorOnChain(pool, degreeId, hash);
    return { degreeId, hash, status: "Valid", blockchain };
  } catch (e) {
    return { degreeId, hash, status: "Pending", error: e.shortMessage || e.message };
  }
}

async function assertUniversityActive(pool, universityId) {
  const u = (await pool.request().input("u", sql.Int, universityId)
    .query("SELECT ApprovalStatus, IsActive FROM Universities WHERE UniversityID=@u")).recordset[0];
  if (!u || u.ApprovalStatus !== "Approved" || !u.IsActive) throw new HttpError(403, "University is not approved/active");
}

/* ---------- Upload Degree screen: SHA-256 preview before committing ---------- */
router.post("/preview-hash", authenticate, authorize("UniversityAdmin"), upload.single("document"), async (req, res) => {
  if (!req.file) throw new HttpError(400, "PDF file required (form field name: document)");
  const hash = sha256Hex(req.file.buffer);
  const pool = await getPool();
  const dup = await pool.request().input("h", sql.VarChar(64), hash).query("SELECT DegreeID FROM Degrees WHERE DocumentHash=@h");
  res.json({ fileName: req.file.originalname, sizeBytes: req.file.size, sha256: hash, alreadyRegistered: dup.recordset.length > 0 });
});

/* ---------- Upload Degree: hash and commit ---------- */
router.post("/", authenticate, authorize("UniversityAdmin"), upload.single("document"), async (req, res) => {
  need(req.body, ["enrollmentId", "issueDate"]);
  if (!req.file) throw new HttpError(400, "PDF file required (form field name: document)");
  const pool = await getPool();
  await assertUniversityActive(pool, req.user.universityId);
  const enr = (await pool.request().input("e", sql.Int, Number(req.body.enrollmentId)).input("u", sql.Int, req.user.universityId)
    .query(`SELECT E.EnrollmentStatus, P.ProgramName, S.UserID AS StudentUserID
            FROM Enrollments E JOIN AcademicPrograms P ON P.ProgramID=E.ProgramID JOIN StudentProfiles S ON S.StudentID=E.StudentID
            WHERE E.EnrollmentID=@e AND E.UniversityID=@u`)).recordset[0];
  if (!enr) throw new HttpError(404, "Enrollment not found in your university");
  if (enr.EnrollmentStatus !== "Graduated") throw new HttpError(400, "Student must be marked Graduated first");

  const r = await createAndAnchor(pool, {
    buffer: req.file.buffer, enrollmentId: Number(req.body.enrollmentId),
    degreeTitle: req.body.degreeTitle || enr.ProgramName, issueDate: req.body.issueDate, universityAdminId: req.user.universityAdminId
  });
  if (r.status === "Valid") {
    await audit(req.user.userId, "DEGREE_ISSUED", `DegreeID ${r.degreeId} tx ${r.blockchain.txHash}`);
    await notify(enr.StudentUserID, "System", "Degree committed", "Your degree has been recorded on the blockchain.", { type: "Degree", id: r.degreeId });
    return res.status(201).json({ degreeId: r.degreeId, status: "Valid", documentHash: r.hash, blockchain: { contract: chain.contractAddress, ...r.blockchain } });
  }
  await audit(req.user.userId, "DEGREE_CHAIN_FAILED", `DegreeID ${r.degreeId}`);
  res.status(502).json({ error: "Degree saved as Pending but blockchain registration failed", degreeId: r.degreeId, reason: r.error, retry: `POST /api/degrees/${r.degreeId}/register-chain` });
});

/* ---------- Upload Queue ---------- */
// ?search= &programId= &sort=asc|desc (graduation date)
router.get("/queue", authenticate, authorize("UniversityAdmin"), async (req, res) => {
  const pool = await getPool();
  const rq = pool.request().input("u", sql.Int, req.user.universityId);
  const where = ["E.UniversityID=@u", "E.EnrollmentStatus='Graduated'",
    "NOT EXISTS (SELECT 1 FROM Degrees D WHERE D.EnrollmentID=E.EnrollmentID AND D.DegreeStatus IN ('Valid','Revoked'))"];
  if (req.query.search) { rq.input("q", sql.VarChar(120), `%${req.query.search}%`); where.push("(Usr.FullName LIKE @q OR E.RegistrationNumber LIKE @q)"); }
  if (req.query.programId) { rq.input("p", sql.Int, Number(req.query.programId)); where.push("E.ProgramID=@p"); }
  const dir = req.query.sort === "desc" ? "DESC" : "ASC";
  const items = (await rq.query(`
    SELECT E.EnrollmentID, E.RegistrationNumber, E.GraduationDate, Usr.FullName, P.ProgramID, P.ProgramName,
           DG.DegreeID AS pendingDegreeId,
           CASE WHEN DG.DegreeID IS NULL THEN 'Awaiting file' ELSE 'Failed' END AS queueStatus
    FROM Enrollments E
    JOIN StudentProfiles S ON S.StudentID=E.StudentID JOIN Users Usr ON Usr.UserID=S.UserID JOIN AcademicPrograms P ON P.ProgramID=E.ProgramID
    OUTER APPLY (SELECT TOP 1 D.DegreeID FROM Degrees D WHERE D.EnrollmentID=E.EnrollmentID AND D.DegreeStatus='Pending' ORDER BY D.DegreeID DESC) DG
    WHERE ${where.join(" AND ")} ORDER BY E.GraduationDate ${dir}, E.EnrollmentID`)).recordset;
  const today = (await pool.request().input("u", sql.Int, req.user.universityId).query(
    `SELECT COUNT(*) AS n FROM Degrees D JOIN Enrollments E ON E.EnrollmentID=D.EnrollmentID
     WHERE E.UniversityID=@u AND D.DegreeStatus='Valid' AND CAST(D.CreatedAt AS DATE)=CAST(GETDATE() AS DATE)`)).recordset[0].n;
  res.json({
    stats: { pending: items.length, uploadedToday: today, failed: items.filter((i) => i.queueStatus === "Failed").length },
    items
  });
});

/* ---------- Bulk upload: name each PDF after the student's registration number (e.g. 2020-CS-001.pdf) ---------- */
router.post("/bulk", authenticate, authorize("UniversityAdmin"), upload.bulk.array("documents", 100), async (req, res) => {
  if (!req.files?.length) throw new HttpError(400, "Attach PDFs in the 'documents' field (file name = registration number)");
  const pool = await getPool();
  await assertUniversityActive(pool, req.user.universityId);
  const issueDate = req.body.issueDate || new Date().toISOString().slice(0, 10);
  const results = [];
  for (const f of req.files) {
    const reg = path.parse(f.originalname).name;
    const enr = (await pool.request().input("u", sql.Int, req.user.universityId).input("r", sql.VarChar(50), reg)
      .query(`SELECT E.EnrollmentID, E.EnrollmentStatus, P.ProgramName, S.UserID AS StudentUserID
              FROM Enrollments E JOIN AcademicPrograms P ON P.ProgramID=E.ProgramID JOIN StudentProfiles S ON S.StudentID=E.StudentID
              WHERE E.UniversityID=@u AND E.RegistrationNumber=@r`)).recordset[0];
    if (!enr) { results.push({ file: f.originalname, status: "skipped", reason: `No student with registration number "${reg}"` }); continue; }
    if (enr.EnrollmentStatus !== "Graduated") { results.push({ file: f.originalname, status: "skipped", reason: "Student is not marked Graduated" }); continue; }
    try {
      const r = await createAndAnchor(pool, { buffer: f.buffer, enrollmentId: enr.EnrollmentID, degreeTitle: enr.ProgramName, issueDate, universityAdminId: req.user.universityAdminId });
      if (r.status === "Valid") {
        await notify(enr.StudentUserID, "System", "Degree committed", "Your degree has been recorded on the blockchain.", { type: "Degree", id: r.degreeId });
        results.push({ file: f.originalname, registrationNumber: reg, status: "committed", degreeId: r.degreeId, txHash: r.blockchain.txHash });
      } else results.push({ file: f.originalname, registrationNumber: reg, status: "failed", degreeId: r.degreeId, reason: r.error });
    } catch (e) {
      if (!e.status) throw e;
      results.push({ file: f.originalname, status: "skipped", reason: e.message });
    }
  }
  const count = (s) => results.filter((x) => x.status === s).length;
  await audit(req.user.userId, "DEGREES_BULK_COMMIT", `${count("committed")}/${results.length} committed`);
  res.json({ summary: { total: results.length, committed: count("committed"), failed: count("failed"), skipped: count("skipped") }, results });
});

/* ---------- retry / revoke / list / read ---------- */
router.post("/:id/register-chain", authenticate, authorize("UniversityAdmin"), async (req, res) => {
  const pool = await getPool();
  const d = (await pool.request().input("id", sql.Int, Number(req.params.id)).input("u", sql.Int, req.user.universityId)
    .query(`SELECT D.DegreeID, D.DocumentHash, D.DegreeStatus FROM Degrees D JOIN Enrollments E ON E.EnrollmentID=D.EnrollmentID
            WHERE D.DegreeID=@id AND E.UniversityID=@u`)).recordset[0];
  if (!d) throw new HttpError(404, "Degree not found");
  if (d.DegreeStatus !== "Pending") throw new HttpError(400, "Degree is not Pending");
  const result = await anchorOnChain(pool, d.DegreeID, d.DocumentHash);
  await audit(req.user.userId, "DEGREE_ISSUED", `DegreeID ${d.DegreeID} tx ${result.txHash}`);
  res.json({ degreeId: d.DegreeID, status: "Valid", blockchain: result });
});

router.post("/:id/revoke", authenticate, authorize("UniversityAdmin"), async (req, res) => {
  const pool = await getPool();
  const d = (await pool.request().input("id", sql.Int, Number(req.params.id)).input("u", sql.Int, req.user.universityId)
    .query(`SELECT D.DegreeID, D.DocumentHash, D.DegreeStatus FROM Degrees D JOIN Enrollments E ON E.EnrollmentID=D.EnrollmentID
            WHERE D.DegreeID=@id AND E.UniversityID=@u`)).recordset[0];
  if (!d) throw new HttpError(404, "Degree not found");
  if (d.DegreeStatus !== "Valid") throw new HttpError(400, `Cannot revoke a ${d.DegreeStatus} degree`);
  const result = await chain.revokeDegree(d.DocumentHash);
  await pool.request().input("id", sql.Int, d.DegreeID).query("UPDATE Degrees SET DegreeStatus='Revoked' WHERE DegreeID=@id");
  await audit(req.user.userId, "DEGREE_REVOKED", `DegreeID ${d.DegreeID} reason: ${req.body?.reason || "n/a"}`);
  res.json({ degreeId: d.DegreeID, status: "Revoked", blockchain: result });
});

// University: my degrees (?status=)
router.get("/", authenticate, authorize("UniversityAdmin"), async (req, res) => {
  const pool = await getPool();
  const rq = pool.request().input("u", sql.Int, req.user.universityId);
  let where = " WHERE E.UniversityID=@u";
  if (req.query.status) { rq.input("s", sql.VarChar(30), req.query.status); where += " AND D.DegreeStatus=@s"; }
  res.json((await rq.query(DEGREE_SELECT + where + " ORDER BY D.DegreeID DESC")).recordset);
});

router.get("/my", authenticate, authorize("Student"), async (req, res) => {
  const pool = await getPool();
  res.json((await pool.request().input("s", sql.Int, req.user.studentId)
    .query(DEGREE_SELECT + " WHERE E.StudentID=@s ORDER BY D.DegreeID DESC")).recordset);
});

async function getAuthorizedDegree(req) {
  const pool = await getPool();
  const d = (await pool.request().input("id", sql.Int, Number(req.params.id)).query(DEGREE_SELECT + " WHERE D.DegreeID=@id")).recordset[0];
  if (!d) throw new HttpError(404, "Degree not found");
  const { role, studentId, universityId } = req.user;
  if ((role === "Student" && d.StudentID !== studentId) || (role === "UniversityAdmin" && d.UniversityID !== universityId))
    throw new HttpError(403, "Not your degree");
  return { pool, d };
}

// "Degree Committed" screen: tx hash, block number, timestamp
router.get("/:id", authenticate, authorize("Student", "UniversityAdmin", "HECAdmin"), async (req, res) => {
  res.json((await getAuthorizedDegree(req)).d);
});

// View / Download Certificate (integrity-checked against the stored hash)
router.get("/:id/file", authenticate, authorize("Student", "UniversityAdmin", "HECAdmin"), async (req, res) => {
  const { pool, d } = await getAuthorizedDegree(req);
  const row = (await pool.request().input("id", sql.Int, d.DegreeID).query("SELECT DocumentPath FROM Degrees WHERE DegreeID=@id")).recordset[0];
  const full = path.resolve(__dirname, "..", "..", row.DocumentPath || "");
  if (!row.DocumentPath || !full.startsWith(UPLOAD_DIR + path.sep) || !fs.existsSync(full)) throw new HttpError(404, "Document file missing");
  const buf = fs.readFileSync(full);
  if (sha256Hex(buf) !== d.DocumentHash) throw new HttpError(500, "Stored document failed its integrity check");
  res.set({ "Content-Type": "application/pdf", "Content-Disposition": `${req.query.download ? "attachment" : "inline"}; filename="degree-${d.DegreeID}.pdf"` }).send(buf);
});

module.exports = router;
