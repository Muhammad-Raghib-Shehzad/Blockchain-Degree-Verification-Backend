const router = require("express").Router();
const { sql, getPool } = require("../config/db");
const { HttpError } = require("../utils/http");
const { authenticate } = require("../middleware/auth");

router.use(authenticate);

// ?category=Verification|Payment|System &unread=true &page= &pageSize=
router.get("/", async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const size = Math.min(Math.max(1, Number(req.query.pageSize) || 20), 100);
  if (req.query.category && !["Verification", "Payment", "System"].includes(req.query.category))
    throw new HttpError(400, "category must be Verification, Payment or System");
  const pool = await getPool();
  const rq = pool.request().input("u", sql.Int, req.user.userId);
  let where = "UserID=@u";
  if (req.query.category) { rq.input("c", sql.VarChar(20), req.query.category); where += " AND Category=@c"; }
  if (req.query.unread === "true") where += " AND IsRead=0";
  const unread = (await pool.request().input("u", sql.Int, req.user.userId).query("SELECT COUNT(*) AS n FROM Notifications WHERE UserID=@u AND IsRead=0")).recordset[0].n;
  const items = (await rq.input("o", sql.Int, (page - 1) * size).input("n", sql.Int, size)
    .query(`SELECT NotificationID, Category, Title, Message, RelatedType, RelatedID, IsRead, CreatedAt FROM Notifications
            WHERE ${where} ORDER BY NotificationID DESC OFFSET @o ROWS FETCH NEXT @n ROWS ONLY`)).recordset;
  res.json({ unreadCount: unread, page, pageSize: size, items });
});

router.patch("/:id/read", async (req, res) => {
  const pool = await getPool();
  const r = await pool.request().input("id", sql.Int, Number(req.params.id)).input("u", sql.Int, req.user.userId)
    .query("UPDATE Notifications SET IsRead=1 WHERE NotificationID=@id AND UserID=@u");
  if (!r.rowsAffected[0]) throw new HttpError(404, "Notification not found");
  res.json({ notificationId: Number(req.params.id), isRead: true });
});

router.post("/read-all", async (req, res) => {
  const pool = await getPool();
  const r = await pool.request().input("u", sql.Int, req.user.userId).query("UPDATE Notifications SET IsRead=1 WHERE UserID=@u AND IsRead=0");
  res.json({ marked: r.rowsAffected[0] });
});

module.exports = router;
