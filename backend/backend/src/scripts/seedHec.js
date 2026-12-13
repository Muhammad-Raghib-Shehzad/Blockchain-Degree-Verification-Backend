require("dotenv").config();
const bcrypt = require("bcryptjs");
const { sql, getPool } = require("../config/db");

(async () => {
  const email = process.env.SEED_HEC_EMAIL || "hec@admin.local";
  const password = process.env.SEED_HEC_PASSWORD || "ChangeMe123!";
  const pool = await getPool();

  const exists = await pool.request().input("e", sql.VarChar(150), email)
    .query("SELECT UserID FROM Users WHERE Email=@e");
  if (exists.recordset.length) {
    console.log("HEC admin already exists:", email);
    process.exit(0);
  }

  const hash = await bcrypt.hash(password, 10);
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    const u = await new sql.Request(tx)
      .input("n", sql.VarChar(100), "HEC Administrator")
      .input("e", sql.VarChar(150), email)
      .input("h", sql.VarChar(255), hash)
      .query("INSERT INTO Users (FullName,Email,PasswordHash,Role) OUTPUT INSERTED.UserID VALUES (@n,@e,@h,'HECAdmin')");
    await new sql.Request(tx).input("u", sql.Int, u.recordset[0].UserID)
      .query("INSERT INTO HECAdmins (UserID) VALUES (@u)");
    await tx.commit();
    console.log(`HEC admin created: ${email} / ${password}`);
  } catch (e) {
    await tx.rollback();
    throw e;
  }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
