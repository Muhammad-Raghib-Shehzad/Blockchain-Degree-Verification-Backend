const router = require("express").Router();
const { sql, getPool } = require("../config/db");
const { HttpError, need } = require("../utils/http");
const { audit } = require("../utils/audit");
const { authenticate, authorize } = require("../middleware/auth");
const { buildTranscript } = require("../services/transcript");

router.use(authenticate, authorize("UniversityAdmin"));

// Must belong to this university, and must not already have an issued/pending degree
async function assertEditable(pool, enrollmentId, universityId) {
  const e = await pool.request().input("e", sql.Int, enrollmentId).input("u", sql.Int, universityId)
    .query("SELECT 1 FROM Enrollments WHERE EnrollmentID=@e AND UniversityID=@u");
  if (!e.recordset.length) throw new HttpError(404, "Enrollment not found in your university");
  const d = await pool.request().input("e", sql.Int, enrollmentId)
    .query("SELECT 1 FROM Degrees WHERE EnrollmentID=@e AND DegreeStatus IN ('Valid','Pending')");
  if (d.recordset.length) throw new HttpError(409, "A degree is already issued for this enrollment; transcript is locked");
}

// Add a semester
router.post("/enrollments/:enrollmentId/semesters", async (req, res) => {
  need(req.body, ["semesterName"]);
  const enrollmentId = Number(req.params.enrollmentId);
  const pool = await getPool();
  await assertEditable(pool, enrollmentId, req.user.universityId);

  const r = await pool.request()
    .input("e", sql.Int, enrollmentId)
    .input("n", sql.VarChar(50), req.body.semesterName)
    .input("y", sql.VarChar(20), req.body.academicYear || null)
    .input("s", sql.Date, req.body.startDate || null)
    .input("d", sql.Date, req.body.endDate || null)
    .query(`INSERT INTO Semesters (EnrollmentID,SemesterName,AcademicYear,StartDate,EndDate)
            OUTPUT INSERTED.SemesterID VALUES (@e,@n,@y,@s,@d)`);
  await audit(req.user.userId, "SEMESTER_ADDED", `EnrollmentID ${enrollmentId}`);
  res.status(201).json({ semesterId: r.recordset[0].SemesterID });
});

// Add courses (bulk): { courses: [{ courseCode, courseName, creditHours, grade, gradePoints }] }
router.post("/semesters/:semesterId/courses", async (req, res) => {
  const courses = req.body?.courses;
  if (!Array.isArray(courses) || !courses.length) throw new HttpError(400, "courses must be a non-empty array");
  for (const c of courses) {
    need(c, ["courseCode", "courseName", "creditHours"]);
    if (!Number.isInteger(c.creditHours) || c.creditHours < 1 || c.creditHours > 10)
      throw new HttpError(400, `Invalid creditHours for ${c.courseCode}`);
    if (c.gradePoints !== undefined && c.gradePoints !== null && !(c.gradePoints >= 0 && c.gradePoints <= 4))
      throw new HttpError(400, `gradePoints must be between 0 and 4 for ${c.courseCode}`);
  }

  const semesterId = Number(req.params.semesterId);
  const pool = await getPool();
  const sem = (await pool.request().input("s", sql.Int, semesterId)
    .query("SELECT EnrollmentID FROM Semesters WHERE SemesterID=@s")).recordset[0];
  if (!sem) throw new HttpError(404, "Semester not found");
  await assertEditable(pool, sem.EnrollmentID, req.user.universityId);

  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    for (const c of courses) {
      await new sql.Request(tx)
        .input("s", sql.Int, semesterId)
        .input("code", sql.VarChar(30), c.courseCode)
        .input("name", sql.VarChar(150), c.courseName)
        .input("ch", sql.Int, c.creditHours)
        .input("g", sql.VarChar(10), c.grade || null)
        .input("gp", sql.Decimal(4, 2), c.gradePoints ?? null)
        .query(`INSERT INTO Transcripts (SemesterID,CourseCode,CourseName,CreditHours,Grade,GradePoints)
                VALUES (@s,@code,@name,@ch,@g,@gp)`);
    }
    await tx.commit();
  } catch (e) {
    await tx.rollback();
    throw e;
  }
  await audit(req.user.userId, "COURSES_ADDED", `SemesterID ${semesterId} (${courses.length})`);
  res.status(201).json({ semesterId, coursesAdded: courses.length });
});

// View a student's transcript (admin side)
router.get("/enrollments/:enrollmentId", async (req, res) => {
  const enrollmentId = Number(req.params.enrollmentId);
  const pool = await getPool();
  const own = await pool.request().input("e", sql.Int, enrollmentId).input("u", sql.Int, req.user.universityId)
    .query("SELECT 1 FROM Enrollments WHERE EnrollmentID=@e AND UniversityID=@u");
  if (!own.recordset.length) throw new HttpError(404, "Enrollment not found in your university");
  res.json(await buildTranscript(pool, enrollmentId));
});

module.exports = router;
