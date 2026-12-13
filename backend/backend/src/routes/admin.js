const router = require("express").Router();
const { sql, getPool } = require("../config/db");
const { authenticate, authorize } = require("../middleware/auth");
const { listRequests } = require("../services/requests");
const { periodClause } = require("../utils/period");

router.use(authenticate, authorize("UniversityAdmin"));

// Dashboard: students, on chain, pending uploads, verifications
router.get("/dashboard", async (req, res) => {
  const pool = await getPool();
  const rq = () => pool.request().input("u", sql.Int, req.user.universityId);
  const s = (await rq().query(`
    SELECT
     (SELECT COUNT(DISTINCT E.StudentID) FROM Enrollments E WHERE E.UniversityID=@u) AS students,
     (SELECT COUNT(*) FROM Degrees D JOIN Enrollments E ON E.EnrollmentID=D.EnrollmentID WHERE E.UniversityID=@u AND D.DegreeStatus='Valid') AS onChain,
     (SELECT COUNT(*) FROM Enrollments E WHERE E.UniversityID=@u AND E.EnrollmentStatus='Graduated'
        AND NOT EXISTS (SELECT 1 FROM Degrees D WHERE D.EnrollmentID=E.EnrollmentID AND D.DegreeStatus IN ('Valid','Revoked'))) AS pendingUploads,
     (SELECT COUNT(*) FROM VerificationRequests R LEFT JOIN Degrees D ON D.DegreeID=R.DegreeID LEFT JOIN Enrollments E ON E.EnrollmentID=D.EnrollmentID
        WHERE COALESCE(E.UniversityID,R.ClaimedUniversityID)=@u) AS verifications`)).recordset[0];
  const pending = (await rq().query(`
    SELECT TOP 5 E.EnrollmentID, E.RegistrationNumber, E.GraduationDate, Usr.FullName, P.ProgramName,
           CASE WHEN EXISTS (SELECT 1 FROM Degrees D WHERE D.EnrollmentID=E.EnrollmentID AND D.DegreeStatus='Pending') THEN 'Failed' ELSE 'Awaiting file' END AS queueStatus
    FROM Enrollments E JOIN StudentProfiles S ON S.StudentID=E.StudentID JOIN Users Usr ON Usr.UserID=S.UserID JOIN AcademicPrograms P ON P.ProgramID=E.ProgramID
    WHERE E.UniversityID=@u AND E.EnrollmentStatus='Graduated'
      AND NOT EXISTS (SELECT 1 FROM Degrees D WHERE D.EnrollmentID=E.EnrollmentID AND D.DegreeStatus IN ('Valid','Revoked'))
    ORDER BY E.GraduationDate`)).recordset;
  res.json({ cards: s, pendingUploads: pending });
});

// Verification Log: requests routed through HEC and checked against this university's records
router.get("/verification-log", async (req, res) => {
  const pool = await getPool();
  const u = req.user.universityId;
  const bind = (rq) => rq.input("u", sql.Int, u);
  const stats = (await pool.request().input("u", sql.Int, u).query(`
    SELECT COALESCE(SUM(CASE WHEN CAST(R.RequestDate AS DATE)=CAST(GETDATE() AS DATE) THEN 1 ELSE 0 END),0) AS requestsToday,
           COALESCE(SUM(CASE WHEN Res.VerificationStatus='Verified' THEN 1 ELSE 0 END),0) AS verified,
           COALESCE(SUM(CASE WHEN Res.VerificationStatus IN ('Invalid','NotVerified','Revoked') THEN 1 ELSE 0 END),0) AS failed,
           COALESCE(SUM(CASE WHEN R.RequestStatus IN ('Pending','UnderReview') THEN 1 ELSE 0 END),0) AS awaitingRelay
    FROM VerificationRequests R
    LEFT JOIN Degrees D ON D.DegreeID=R.DegreeID LEFT JOIN Enrollments E ON E.EnrollmentID=D.EnrollmentID
    LEFT JOIN VerificationResults Res ON Res.VerificationRequestID=R.VerificationRequestID
    WHERE COALESCE(E.UniversityID,R.ClaimedUniversityID)=@u`)).recordset[0];
  const list = await listRequests(pool, {
    where: ["COALESCE(E.UniversityID, R.ClaimedUniversityID)=@u"], bind,
    search: req.query.search, status: req.query.status, page: req.query.page, pageSize: req.query.pageSize
  });
  res.json({ stats, ...list });
});

// Fee Settlements: university 60% / HEC 40% for every processed request (?period=thisMonth|lastMonth|all)
router.get("/settlements", async (req, res) => {
  const pool = await getPool();
  const range = periodClause(req.query.period);
  const rq = () => pool.request().input("u", sql.Int, req.user.universityId);
  const totals = (await rq().query(`
    SELECT COALESCE(SUM(P.TotalAmount),0) AS totalCollected, COALESCE(SUM(P.UniversityShare),0) AS universityShare, COALESCE(SUM(P.HECShare),0) AS hecShare,
           COALESCE(SUM(CASE WHEN P.SettlementStatus='Pending' THEN P.UniversityShare ELSE 0 END),0) AS universityPending
    FROM Payments P WHERE P.UniversityID=@u AND P.PaymentStatus='Paid' AND ${range}`)).recordset[0];
  const items = (await rq().query(`
    SELECT R.ReferenceNo, P.TotalAmount AS fee, P.UniversityShare, P.HECShare, P.SettlementStatus AS status, P.PaymentDate
    FROM Payments P JOIN VerificationRequests R ON R.VerificationRequestID=P.VerificationRequestID
    WHERE P.UniversityID=@u AND P.PaymentStatus='Paid' AND ${range} ORDER BY P.PaymentID DESC`)).recordset;
  res.json({ period: req.query.period || "thisMonth", split: { universityPercent: Number(process.env.UNIVERSITY_SHARE_PERCENT || 60) }, totals, items });
});

module.exports = router;
