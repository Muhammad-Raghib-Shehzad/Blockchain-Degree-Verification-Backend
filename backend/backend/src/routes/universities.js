const router = require("express").Router();
const bcrypt = require("bcryptjs");
const { ethers } = require("ethers");
const { sql, getPool } = require("../config/db");
const { HttpError, need } = require("../utils/http");
const { audit } = require("../utils/audit");
const { authenticate, authorize } = require("../middleware/auth");
const chain = require("../blockchain/chain");
const { notifyUniversityAdmins, notifyHec } = require("../services/notify");

// Public: university registers itself (status = Pending) together with its first admin
router.post("/register", async (req, res) => {
  need(req.body, ["universityName", "email", "address", "walletAddress", "adminName", "adminEmail", "adminPassword"]);
  const b = req.body;
  if (!ethers.isAddress(b.walletAddress)) throw new HttpError(400, "Invalid wallet address");
  if (b.adminPassword.length < 8) throw new HttpError(400, "Password must be at least 8 characters");

  const pool = await getPool();
  const dup = await pool.request().input("e", sql.VarChar(150), b.adminEmail)
    .query("SELECT 1 FROM Users WHERE Email=@e");
  if (dup.recordset.length) throw new HttpError(409, "Admin email already registered");

  const hash = await bcrypt.hash(b.adminPassword, 10);
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    const uni = await new sql.Request(tx)
      .input("n", sql.VarChar(150), b.universityName)
      .input("e", sql.VarChar(150), b.email)
      .input("a", sql.VarChar(255), b.address)
      .input("w", sql.VarChar(42), b.walletAddress)
      .query(`INSERT INTO Universities (UniversityName,Email,Address,WalletAddress)
              OUTPUT INSERTED.UniversityID VALUES (@n,@e,@a,@w)`);
    const universityId = uni.recordset[0].UniversityID;

    const usr = await new sql.Request(tx)
      .input("n", sql.VarChar(100), b.adminName)
      .input("e", sql.VarChar(150), b.adminEmail)
      .input("h", sql.VarChar(255), hash)
      .query("INSERT INTO Users (FullName,Email,PasswordHash,Role) OUTPUT INSERTED.UserID VALUES (@n,@e,@h,'UniversityAdmin')");
    const userId = usr.recordset[0].UserID;

    await new sql.Request(tx)
      .input("u", sql.Int, userId).input("uni", sql.Int, universityId)
      .query("INSERT INTO UniversityAdmins (UserID,UniversityID) VALUES (@u,@uni)");
    await tx.commit();
    await audit(userId, "UNIVERSITY_REGISTERED", `UniversityID ${universityId}`);
    await notifyHec("System", "New university registration", `${b.universityName} is waiting for approval.`);
    res.status(201).json({ universityId, status: "Pending", message: "Awaiting HEC approval" });
  } catch (e) {
    await tx.rollback();
    throw e;
  }
});

// Public: approved universities
router.get("/", async (req, res) => {
  const pool = await getPool();
  const r = await pool.request().query(
    "SELECT UniversityID, UniversityName, Address FROM Universities WHERE ApprovalStatus='Approved' AND IsActive=1 ORDER BY UniversityName"
  );
  res.json(r.recordset);
});

// HEC: list by status (default Pending)
router.get("/review-queue", authenticate, authorize("HECAdmin"), async (req, res) => {
  const status = req.query.status || "Pending";
  const pool = await getPool();
  const r = await pool.request().input("s", sql.VarChar(30), status)
    .query("SELECT * FROM Universities WHERE ApprovalStatus=@s ORDER BY UniversityID");
  res.json(r.recordset);
});

// HEC: approve / reject. Approval also whitelists the university wallet on the blockchain.
router.post("/:id/review", authenticate, authorize("HECAdmin"), async (req, res) => {
  need(req.body, ["status"]);
  const { status, remarks } = req.body;
  if (!["Approved", "Rejected"].includes(status)) throw new HttpError(400, "status must be Approved or Rejected");

  const id = Number(req.params.id);
  const pool = await getPool();
  const uni = (await pool.request().input("id", sql.Int, id)
    .query("SELECT UniversityID, ApprovalStatus, WalletAddress FROM Universities WHERE UniversityID=@id")).recordset[0];
  if (!uni) throw new HttpError(404, "University not found");

  let chainResult = null;
  if (status === "Approved") {
    if (!uni.WalletAddress) throw new HttpError(400, "University has no wallet address");
    chainResult = await chain.setIssuer(uni.WalletAddress, id, true);
  } else if (uni.ApprovalStatus === "Approved" && uni.WalletAddress) {
    chainResult = await chain.setIssuer(uni.WalletAddress, id, false); // remove issuing rights
  }

  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    await new sql.Request(tx)
      .input("id", sql.Int, id).input("s", sql.VarChar(30), status).input("h", sql.Int, req.user.hecAdminId)
      .query(`UPDATE Universities
              SET ApprovalStatus=@s,
                  ApprovedDate = CASE WHEN @s='Approved' THEN GETDATE() ELSE NULL END,
                  ApprovedByHECAdminID=@h
              WHERE UniversityID=@id`);
    await new sql.Request(tx)
      .input("id", sql.Int, id).input("h", sql.Int, req.user.hecAdminId)
      .input("s", sql.VarChar(30), status).input("r", sql.VarChar(500), remarks || null)
      .query("INSERT INTO HECReviews (UniversityID,HECAdminID,ReviewStatus,Remarks) VALUES (@id,@h,@s,@r)");
    await tx.commit();
  } catch (e) {
    await tx.rollback();
    throw e;
  }

  await audit(req.user.userId, `UNIVERSITY_${status.toUpperCase()}`, `UniversityID ${id}`);
  await notifyUniversityAdmins(id, "System", `University ${status.toLowerCase()}`, status === "Approved" ? "HEC approved your university. You can now issue degrees." : `HEC rejected your registration. ${remarks || ""}`);
  res.json({ universityId: id, status, blockchain: chainResult });
});

module.exports = router;
