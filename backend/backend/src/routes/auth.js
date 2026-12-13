const router = require("express").Router();
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { sql, getPool } = require("../config/db");
const { HttpError, need, assertStrongPassword } = require("../utils/http");
const { audit } = require("../utils/audit");
const { authenticate } = require("../middleware/auth");
const { issueOtp, verifyOtp, TTL_MIN } = require("../services/otp");
const { sendMail } = require("../utils/mailer");
const { notify } = require("../services/notify");
const { generateAccessCode, normalizeAccessCode, normalizeCnic, deriveChainAddress } = require("../utils/accessCode");

const PROFILE_QUERIES = {
  Student: "SELECT StudentID AS studentId FROM StudentProfiles WHERE UserID=@id",
  UniversityAdmin: "SELECT UniversityAdminID AS universityAdminId, UniversityID AS universityId FROM UniversityAdmins WHERE UserID=@id",
  HECAdmin: "SELECT HECAdminID AS hecAdminId FROM HECAdmins WHERE UserID=@id",
  Verifier: "SELECT VerifierID AS verifierId FROM Verifiers WHERE UserID=@id"
};

const otpEnabled = () => process.env.OTP_LOGIN_ENABLED !== "false";
const devExpose = () => process.env.NODE_ENV !== "production" && process.env.DEV_EXPOSE_OTP === "true";
const maskEmail = (e) => e.replace(/^(.).*(@.*)$/, "$1***$2");

async function findUserByEmail(pool, email) {
  const r = await pool.request().input("e", sql.VarChar(150), email)
    .query("SELECT UserID, FullName, Email, PasswordHash, Role, IsActive FROM Users WHERE Email=@e");
  return r.recordset[0];
}

async function completeLogin(pool, user) {
  const p = await pool.request().input("id", sql.Int, user.UserID).query(PROFILE_QUERIES[user.Role]);
  const payload = { userId: user.UserID, role: user.Role, ...(p.recordset[0] || {}) };
  const token = jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: "8h" });
  await audit(user.UserID, "LOGIN", null);
  return { token, user: { ...payload, fullName: user.FullName } };
}

async function emailAccessCode(user, display, reason) {
  try {
    await sendMail({
      to: user.Email,
      subject: "Your student access code",
      text: `Hello ${user.FullName},\n\n${reason}\n\nYour access code is: ${display}\n\nUse it with your email on the Student Login screen. Keep it private.`
    });
    return true;
  } catch {
    return false;
  }
}

// ---------- Student signup (deck: name, email, university, CNIC) ----------
router.post("/student-signup", async (req, res) => {
  need(req.body, ["fullName", "email", "universityId", "cnic"]);
  const { fullName, email } = req.body;
  const cnic = normalizeCnic(req.body.cnic);
  if (!cnic) throw new HttpError(400, "CNIC must contain 13 digits (e.g. 35202-1234567-1)");
  if (!/^\S+@\S+\.\S+$/.test(email)) throw new HttpError(400, "Invalid email address");

  const pool = await getPool();
  const uni = (await pool.request().input("u", sql.Int, Number(req.body.universityId))
    .query("SELECT UniversityID FROM Universities WHERE UniversityID=@u AND ApprovalStatus='Approved' AND IsActive=1")).recordset[0];
  if (!uni) throw new HttpError(400, "Please select an approved university");
  if (await findUserByEmail(pool, email))
    throw new HttpError(409, "This email is already registered. Log in with your access code, or request a new one.");
  const dup = await pool.request().input("c", sql.VarChar(20), cnic).query("SELECT 1 FROM StudentProfiles WHERE CNIC=@c");
  if (dup.recordset.length) throw new HttpError(409, "This CNIC is already registered");

  const code = generateAccessCode();
  const hash = await bcrypt.hash(code.digits, 10);
  const tx = new sql.Transaction(pool);
  await tx.begin();
  let userId;
  try {
    const u = await new sql.Request(tx).input("n", sql.VarChar(100), fullName).input("e", sql.VarChar(150), email).input("h", sql.VarChar(255), hash)
      .query("INSERT INTO Users (FullName,Email,PasswordHash,Role) OUTPUT INSERTED.UserID VALUES (@n,@e,@h,'Student')");
    userId = u.recordset[0].UserID;
    await new sql.Request(tx).input("u", sql.Int, userId).input("c", sql.VarChar(20), cnic).input("su", sql.Int, uni.UniversityID)
      .input("ca", sql.VarChar(42), deriveChainAddress(cnic, email.toLowerCase()))
      .query("INSERT INTO StudentProfiles (UserID,CNIC,SignupUniversityID,ChainAddress) VALUES (@u,@c,@su,@ca)");
    await tx.commit();
  } catch (e) {
    await tx.rollback();
    throw e;
  }
  const sent = await emailAccessCode({ FullName: fullName, Email: email }, code.display, "Your student account has been created.");
  await audit(userId, "STUDENT_SIGNUP", `University ${uni.UniversityID}`);
  await notify(userId, "System", "Welcome", "Your account is ready. Your university will link your degrees to it.");
  res.status(201).json({
    message: sent ? "Account created. Your access code was sent to your email." : "Account created, but the email could not be sent. Use 'resend access code'.",
    ...(devExpose() && { devAccessCode: code.display })
  });
});

// Lost access code: re-issue it (needs email + CNIC). Same reply either way.
router.post("/student-resend-access-code", async (req, res) => {
  need(req.body, ["email", "cnic"]);
  const cnic = normalizeCnic(req.body.cnic);
  const pool = await getPool();
  const user = await findUserByEmail(pool, req.body.email);
  let devCode;
  if (user && user.IsActive && user.Role === "Student" && cnic) {
    const p = (await pool.request().input("u", sql.Int, user.UserID).query("SELECT CNIC FROM StudentProfiles WHERE UserID=@u")).recordset[0];
    if (p && p.CNIC === cnic) {
      const code = generateAccessCode();
      await pool.request().input("u", sql.Int, user.UserID).input("h", sql.VarChar(255), await bcrypt.hash(code.digits, 10))
        .query("UPDATE Users SET PasswordHash=@h WHERE UserID=@u");
      await emailAccessCode(user, code.display, "A new access code was requested for your account. Your old code no longer works.");
      await audit(user.UserID, "ACCESS_CODE_REISSUED", null);
      if (devExpose()) devCode = code.display;
    }
  }
  res.json({ message: "If the details match, a new access code has been sent to the email.", ...(devCode && { devAccessCode: devCode }) });
});

// ---------- Verifier signup ----------
router.post("/register-verifier", async (req, res) => {
  need(req.body, ["fullName", "email", "password", "organizationName", "organizationType"]);
  const { fullName, email, password, organizationName, organizationType } = req.body;
  assertStrongPassword(password);
  const pool = await getPool();
  if (await findUserByEmail(pool, email)) throw new HttpError(409, "Email already registered");
  const hash = await bcrypt.hash(password, 10);
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    const u = await new sql.Request(tx).input("n", sql.VarChar(100), fullName).input("e", sql.VarChar(150), email).input("h", sql.VarChar(255), hash)
      .query("INSERT INTO Users (FullName,Email,PasswordHash,Role) OUTPUT INSERTED.UserID VALUES (@n,@e,@h,'Verifier')");
    const userId = u.recordset[0].UserID;
    await new sql.Request(tx).input("u", sql.Int, userId).input("o", sql.VarChar(150), organizationName).input("t", sql.VarChar(100), organizationType)
      .query("INSERT INTO Verifiers (UserID,OrganizationName,OrganizationType) VALUES (@u,@o,@t)");
    await tx.commit();
    await audit(userId, "VERIFIER_REGISTERED", email);
    res.status(201).json({ userId, message: "Registered successfully" });
  } catch (e) {
    await tx.rollback();
    throw e;
  }
});

// ---------- Login (step 1) ----------
// Students: { email, accessCode }   Everyone else: { email, password }
router.post("/login", async (req, res) => {
  const credential = req.body?.accessCode ?? req.body?.password;
  if (!req.body?.email || !credential) throw new HttpError(400, "Missing fields: email and accessCode (students) or password");
  const pool = await getPool();
  const user = await findUserByEmail(pool, req.body.email);
  const secret = user?.Role === "Student" ? normalizeAccessCode(credential) : String(credential);
  const ok = user && user.IsActive && (await bcrypt.compare(secret, user.PasswordHash));
  if (!ok) throw new HttpError(401, "Invalid credentials");

  if (!otpEnabled()) return res.json(await completeLogin(pool, user));
  const code = await issueOtp(user, "LOGIN");
  await audit(user.UserID, "LOGIN_OTP_SENT", null);
  res.json({
    otpRequired: true,
    message: `Verification code sent to ${maskEmail(user.Email)}`,
    expiresInMinutes: TTL_MIN,
    ...(devExpose() && { devOtp: code })
  });
});

// ---------- Login (step 2) ----------
router.post("/verify-otp", async (req, res) => {
  need(req.body, ["email", "otp"]);
  const pool = await getPool();
  const user = await findUserByEmail(pool, req.body.email);
  if (!user || !user.IsActive) throw new HttpError(401, "Invalid or expired code");
  await verifyOtp(user.UserID, "LOGIN", req.body.otp);
  res.json(await completeLogin(pool, user));
});

// ---------- Password reset (staff / verifiers; students use access-code reissue) ----------
router.post("/forgot-password", async (req, res) => {
  need(req.body, ["email"]);
  const pool = await getPool();
  const user = await findUserByEmail(pool, req.body.email);
  let devOtp;
  if (user && user.IsActive && user.Role !== "Student") {
    try {
      const code = await issueOtp(user, "PASSWORD_RESET");
      if (devExpose()) devOtp = code;
      await audit(user.UserID, "PASSWORD_RESET_REQUESTED", null);
    } catch (e) {
      if (e.status !== 429) throw e;
    }
  }
  res.json({ message: "If that email is registered, a reset code has been sent.", ...(devOtp && { devOtp }) });
});

router.post("/reset-password", async (req, res) => {
  need(req.body, ["email", "otp", "newPassword"]);
  assertStrongPassword(req.body.newPassword);
  const pool = await getPool();
  const user = await findUserByEmail(pool, req.body.email);
  if (!user || !user.IsActive || user.Role === "Student") throw new HttpError(401, "Invalid or expired code");
  await verifyOtp(user.UserID, "PASSWORD_RESET", req.body.otp);
  await pool.request().input("id", sql.Int, user.UserID).input("h", sql.VarChar(255), await bcrypt.hash(req.body.newPassword, 10))
    .query("UPDATE Users SET PasswordHash=@h WHERE UserID=@id");
  await audit(user.UserID, "PASSWORD_RESET", null);
  res.json({ message: "Password updated. You can now log in." });
});

router.post("/change-password", authenticate, async (req, res) => {
  if (req.user.role === "Student")
    throw new HttpError(400, "Students sign in with an access code. Use /student-resend-access-code to get a new one.");
  need(req.body, ["currentPassword", "newPassword"]);
  assertStrongPassword(req.body.newPassword);
  const pool = await getPool();
  const r = await pool.request().input("id", sql.Int, req.user.userId).query("SELECT PasswordHash FROM Users WHERE UserID=@id");
  if (!(await bcrypt.compare(req.body.currentPassword, r.recordset[0].PasswordHash))) throw new HttpError(401, "Current password is incorrect");
  if (req.body.currentPassword === req.body.newPassword) throw new HttpError(400, "New password must be different");
  await pool.request().input("id", sql.Int, req.user.userId).input("h", sql.VarChar(255), await bcrypt.hash(req.body.newPassword, 10))
    .query("UPDATE Users SET PasswordHash=@h WHERE UserID=@id");
  await audit(req.user.userId, "PASSWORD_CHANGED", null);
  res.json({ message: "Password changed" });
});

router.get("/me", authenticate, (req, res) => res.json({ user: req.user }));

module.exports = router;
