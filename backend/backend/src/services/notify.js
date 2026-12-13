const { sql, getPool } = require("../config/db");

// Never throws: a failed notification must not break the main action
async function notify(userId, category, title, message, related = {}) {
  if (!userId) return;
  try {
    const pool = await getPool();
    await pool.request()
      .input("u", sql.Int, userId).input("c", sql.VarChar(20), category)
      .input("t", sql.VarChar(150), title).input("m", sql.VarChar(500), String(message).slice(0, 500))
      .input("rt", sql.VarChar(30), related.type || null).input("rid", sql.Int, related.id ?? null)
      .query("INSERT INTO Notifications (UserID,Category,Title,Message,RelatedType,RelatedID) VALUES (@u,@c,@t,@m,@rt,@rid)");
  } catch (e) {
    console.error("notify failed:", e.message);
  }
}

async function notifyUniversityAdmins(universityId, ...args) {
  const pool = await getPool();
  const r = await pool.request().input("u", sql.Int, universityId)
    .query("SELECT UserID FROM UniversityAdmins WHERE UniversityID=@u");
  for (const row of r.recordset) await notify(row.UserID, ...args);
}

async function notifyHec(...args) {
  const pool = await getPool();
  const r = await pool.request().query("SELECT UserID FROM HECAdmins");
  for (const row of r.recordset) await notify(row.UserID, ...args);
}

module.exports = { notify, notifyUniversityAdmins, notifyHec };
