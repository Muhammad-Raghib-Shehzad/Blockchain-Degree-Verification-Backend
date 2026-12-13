const router = require("express").Router();
const bcrypt = require("bcryptjs");
const { sql, getPool } = require("../config/db");
const { HttpError, need } = require("../utils/http");
const { audit } = require("../utils/audit");
const { authenticate, authorize } = require("../middleware/auth");
const { generateAccessCode, normalizeCnic, deriveChainAddress } = require("../utils/accessCode");
const { sendMail } = require("../utils/mailer");
const { notify } = require("../services/notify");

router.use(authenticate, authorize("UniversityAdmin"));
const devExpose = () => process.env.NODE_ENV !== "production" && process.env.DEV_EXPOSE_OTP === "true";

// Admin "Add student": registers the student (account + access code + enrollment)
router.post("/", async (req, res) => {
  need(req.body, ["fullName", "email", "cnic", "programId", "registrationNumber"]);
  const b = req.body;
  const cnic = normalizeCnic(b.cnic);
  if (!cnic) throw new HttpError(400, "CNIC must contain 13 digits");
  const pool = await getPool();

  const prog = await pool.request().input("p", sql.Int, b.programId).input("u", sql.Int, req.user.universityId)
    .query("SELECT 1 FROM AcademicPrograms WHERE ProgramID=@p AND UniversityID=@u");
  if (!prog.recordset.length) throw new HttpError(400, "Program does not belong to your university");

  const tx = new sql.Transaction(pool);
  await tx.begin();
  let studentId, userId, newCode = null;
  try {
    const existing = await new sql.Request(tx).input("e", sql.VarChar(150), b.email)
      .query(`SELECT U.UserID, U.Role, S.StudentID, S.CNIC FROM Users U LEFT JOIN StudentProfiles S ON S.UserID = U.UserID WHERE U.Email=@e`);
    if (existing.recordset.length) {
      const row = existing.recordset[0];
      if (row.Role !== "Student" || !row.StudentID) throw new HttpError(409, "Email belongs to a non-student account");
      if (row.CNIC !== cnic) throw new HttpError(409, "CNIC does not match the account registered with this email");
      studentId = row.StudentID; userId = row.UserID;
    } else {
      const dupCnic = await new sql.Request(tx).input("c", sql.VarChar(20), cnic).query("SELECT 1 FROM StudentProfiles WHERE CNIC=@c");
      if (dupCnic.recordset.length) throw new HttpError(409, "This CNIC is already registered under another email");
      newCode = generateAccessCode();
      const hash = await bcrypt.hash(newCode.digits, 10);
      const u = await new sql.Request(tx).input("n", sql.VarChar(100), b.fullName).input("e", sql.VarChar(150), b.email).input("h", sql.VarChar(255), hash)
        .query("INSERT INTO Users (FullName,Email,PasswordHash,Role) OUTPUT INSERTED.UserID VALUES (@n,@e,@h,'Student')");
      userId = u.recordset[0].UserID;
      const sp = await new sql.Request(tx).input("u", sql.Int, userId).input("c", sql.VarChar(20), cnic)
        .input("f", sql.VarChar(100), b.fatherName || null).input("d", sql.Date, b.dateOfBirth || null)
        .input("ca", sql.VarChar(42), deriveChainAddress(cnic, String(b.email).toLowerCase()))
        .query("INSERT INTO StudentProfiles (UserID,CNIC,FatherName,DateOfBirth,ChainAddress) OUTPUT INSERTED.StudentID VALUES (@u,@c,@f,@d,@ca)");
      studentId = sp.recordset[0].StudentID;
    }
    const en = await new sql.Request(tx).input("s", sql.Int, studentId).input("u", sql.Int, req.user.universityId)
      .input("p", sql.Int, b.programId).input("r", sql.VarChar(50), b.registrationNumber).input("a", sql.Date, b.admissionDate || null)
      .query(`INSERT INTO Enrollments (StudentID,UniversityID,ProgramID,RegistrationNumber,AdmissionDate)
              OUTPUT INSERTED.EnrollmentID VALUES (@s,@u,@p,@r,@a)`);
    await tx.commit();

    if (newCode) {
      try {
        await sendMail({ to: b.email, subject: "Your student access code",
          text: `Hello ${b.fullName},\n\nYour university has registered you. Your access code is: ${newCode.display}\nUse it with your email on the Student Login screen.` });
      } catch { /* student can request a new code */ }
    }
    await notify(userId, "System", "Enrolled", `You were enrolled with registration number ${b.registrationNumber}.`);
    await audit(req.user.userId, "STUDENT_ENROLLED", `Reg# ${b.registrationNumber}`);
    res.status(201).json({
      enrollmentId: en.recordset[0].EnrollmentID, studentId,
      accessCodeSent: !!newCode,
      ...(newCode && devExpose() && { devAccessCode: newCode.display })
    });
  } catch (e) {
    await tx.rollback().catch(() => {});
    throw e;
  }
});

// Students who signed up claiming this university but are not enrolled yet
router.get("/signups", async (req, res) => {
  const pool = await getPool();
  const r = await pool.request().input("u", sql.Int, req.user.universityId).query(`
    SELECT S.StudentID, U.FullName, U.Email, S.CNIC, U.CreatedAt
    FROM StudentProfiles S JOIN Users U ON U.UserID = S.UserID
    WHERE S.SignupUniversityID=@u
      AND NOT EXISTS (SELECT 1 FROM Enrollments E WHERE E.StudentID=S.StudentID AND E.UniversityID=@u)
    ORDER BY U.CreatedAt DESC`);
  res.json(r.recordset);
});

// Students screen: ?search= &programId= &degreeStatus=Valid|Pending|Revoked|None
router.get("/", async (req, res) => {
  const pool = await getPool();
  const rq = pool.request().input("u", sql.Int, req.user.universityId);
  const where = ["E.UniversityID=@u"];
  if (req.query.search) { rq.input("q", sql.VarChar(120), `%${req.query.search}%`); where.push("(Usr.FullName LIKE @q OR E.RegistrationNumber LIKE @q)"); }
  if (req.query.programId) { rq.input("p", sql.Int, Number(req.query.programId)); where.push("E.ProgramID=@p"); }
  if (req.query.degreeStatus === "None") where.push("DG.DegreeStatus IS NULL");
  else if (req.query.degreeStatus) { rq.input("ds", sql.VarChar(30), req.query.degreeStatus); where.push("DG.DegreeStatus=@ds"); }
  const r = await rq.query(`
    SELECT E.EnrollmentID, E.RegistrationNumber, E.EnrollmentStatus, E.AdmissionDate, E.GraduationDate,
           Usr.FullName, Usr.Email, S.CNIC, S.ChainAddress AS walletAddress, P.ProgramID, P.ProgramName,
           DG.DegreeStatus
    FROM Enrollments E
    JOIN StudentProfiles S ON S.StudentID = E.StudentID
    JOIN Users Usr ON Usr.UserID = S.UserID
    JOIN AcademicPrograms P ON P.ProgramID = E.ProgramID
    OUTER APPLY (SELECT TOP 1 D.DegreeStatus FROM Degrees D WHERE D.EnrollmentID = E.EnrollmentID ORDER BY D.DegreeID DESC) DG
    WHERE ${where.join(" AND ")} ORDER BY E.EnrollmentID DESC`);
  res.json(r.recordset);
});

router.patch("/:id/graduate", async (req, res) => {
  const pool = await getPool();
  const r = await pool.request().input("id", sql.Int, Number(req.params.id)).input("u", sql.Int, req.user.universityId)
    .input("g", sql.Date, req.body?.graduationDate || new Date())
    .query(`UPDATE Enrollments SET EnrollmentStatus='Graduated', GraduationDate=@g
            WHERE EnrollmentID=@id AND UniversityID=@u AND EnrollmentStatus='Active'`);
  if (!r.rowsAffected[0]) throw new HttpError(404, "Active enrollment not found");
  await audit(req.user.userId, "STUDENT_GRADUATED", `EnrollmentID ${req.params.id}`);
  res.json({ enrollmentId: Number(req.params.id), status: "Graduated" });
});

module.exports = router;
