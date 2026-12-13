const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const { sql, getPool } = require("../config/db");
const { HttpError } = require("../utils/http");
const { sendMail } = require("../utils/mailer");

const TTL_MIN = Number(process.env.OTP_TTL_MINUTES || 5);
const MAX_ATTEMPTS = 5;
const RESEND_COOLDOWN_SEC = 60;

const SUBJECTS = {
  LOGIN: "Your login verification code",
  PASSWORD_RESET: "Your password reset code"
};

// user = { UserID, Email, FullName }. Returns the plain code (only used for dev exposure).
async function issueOtp(user, purpose) {
  const pool = await getPool();

  const last = await pool.request()
    .input("u", sql.Int, user.UserID).input("p", sql.VarChar(50), purpose)
    .query(`SELECT TOP 1 DATEDIFF(SECOND, CreatedAt, GETDATE()) AS age
            FROM OTPs WHERE UserID=@u AND Purpose=@p ORDER BY OTPID DESC`);
  const age = last.recordset[0]?.age;
  if (age !== undefined && age < RESEND_COOLDOWN_SEC)
    throw new HttpError(429, `Please wait ${RESEND_COOLDOWN_SEC - age}s before requesting another code`);

  const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
  const hash = await bcrypt.hash(code, 8);

  // Only the newest code is valid
  await pool.request().input("u", sql.Int, user.UserID).input("p", sql.VarChar(50), purpose)
    .query("UPDATE OTPs SET IsUsed=1 WHERE UserID=@u AND Purpose=@p AND IsUsed=0");

  await pool.request()
    .input("u", sql.Int, user.UserID).input("h", sql.VarChar(255), hash)
    .input("p", sql.VarChar(50), purpose).input("t", sql.Int, TTL_MIN)
    .query(`INSERT INTO OTPs (UserID, OTPHash, Purpose, ExpiryTime)
            VALUES (@u, @h, @p, DATEADD(MINUTE, @t, GETDATE()))`);

  await sendMail({
    to: user.Email,
    subject: SUBJECTS[purpose] || "Your verification code",
    text: `Hello ${user.FullName},\n\nYour verification code is: ${code}\nIt expires in ${TTL_MIN} minutes. If you did not request it, ignore this email.`
  });
  return code;
}

// Throws unless the code is correct, unexpired and unused. Consumes the code on success.
async function verifyOtp(userId, purpose, code) {
  const pool = await getPool();
  const row = (await pool.request()
    .input("u", sql.Int, userId).input("p", sql.VarChar(50), purpose)
    .query(`SELECT TOP 1 OTPID, OTPHash, Attempts,
                   CASE WHEN ExpiryTime > GETDATE() THEN 1 ELSE 0 END AS StillValid
            FROM OTPs WHERE UserID=@u AND Purpose=@p AND IsUsed=0 ORDER BY OTPID DESC`)).recordset[0];

  if (!row || !row.StillValid) throw new HttpError(401, "Code expired or not requested. Request a new one.");

  const ok = await bcrypt.compare(String(code), row.OTPHash);
  if (!ok) {
    const attempts = row.Attempts + 1;
    await pool.request().input("id", sql.Int, row.OTPID).input("a", sql.Int, attempts)
      .input("used", sql.Bit, attempts >= MAX_ATTEMPTS ? 1 : 0)
      .query("UPDATE OTPs SET Attempts=@a, IsUsed=@used WHERE OTPID=@id");
    throw new HttpError(401, attempts >= MAX_ATTEMPTS ? "Too many wrong attempts. Request a new code." : "Invalid code");
  }

  // Consume atomically (prevents double use)
  const upd = await pool.request().input("id", sql.Int, row.OTPID)
    .query("UPDATE OTPs SET IsUsed=1 WHERE OTPID=@id AND IsUsed=0");
  if (!upd.rowsAffected[0]) throw new HttpError(401, "Code already used");
}

module.exports = { issueOtp, verifyOtp, TTL_MIN };
