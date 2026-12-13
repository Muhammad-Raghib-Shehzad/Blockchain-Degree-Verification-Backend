const router = require("express").Router();
const { sql, getPool } = require("../config/db");
const { need } = require("../utils/http");
const { audit } = require("../utils/audit");
const { authenticate, authorize } = require("../middleware/auth");

router.post("/", authenticate, authorize("UniversityAdmin"), async (req, res) => {
  need(req.body, ["programName", "programLevel"]);
  const { programName, programLevel, durationYears } = req.body;
  const pool = await getPool();
  const r = await pool.request()
    .input("u", sql.Int, req.user.universityId)
    .input("n", sql.VarChar(150), programName)
    .input("l", sql.VarChar(50), programLevel)
    .input("d", sql.Int, durationYears ?? null)
    .query(`INSERT INTO AcademicPrograms (UniversityID,ProgramName,ProgramLevel,DurationYears)
            OUTPUT INSERTED.ProgramID VALUES (@u,@n,@l,@d)`);
  await audit(req.user.userId, "PROGRAM_CREATED", programName);
  res.status(201).json({ programId: r.recordset[0].ProgramID });
});

// Public: ?universityId=1
router.get("/", async (req, res) => {
  const pool = await getPool();
  const rq = pool.request();
  let query = "SELECT ProgramID, UniversityID, ProgramName, ProgramLevel, DurationYears FROM AcademicPrograms";
  if (req.query.universityId) {
    rq.input("u", sql.Int, Number(req.query.universityId));
    query += " WHERE UniversityID=@u";
  }
  res.json((await rq.query(query + " ORDER BY ProgramName")).recordset);
});

module.exports = router;
