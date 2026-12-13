const { sql, getPool } = require("../config/db");

async function audit(userId, action, details) {
  try {
    const pool = await getPool();
    await pool
      .request()
      .input("u", sql.Int, userId ?? null)
      .input("a", sql.VarChar(100), action)
      .input("d", sql.VarChar(500), details ? String(details).slice(0, 500) : null)
      .query("INSERT INTO AuditLogs (UserID, Action, Details) VALUES (@u, @a, @d)");
  } catch (e) {
    console.error("Audit log failed:", e.message);
  }
}

module.exports = { audit };
