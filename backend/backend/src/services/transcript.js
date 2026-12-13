const { sql } = require("../config/db");

const round2 = (n) => Math.round(n * 100) / 100;

// Returns null if the enrollment doesn't exist
async function buildTranscript(pool, enrollmentId) {
  const header = (await pool.request().input("e", sql.Int, enrollmentId).query(`
    SELECT E.EnrollmentID, E.RegistrationNumber, E.EnrollmentStatus, E.AdmissionDate, E.GraduationDate,
           Usr.FullName AS StudentName, S.CNIC, S.FatherName,
           Uni.UniversityName, P.ProgramName, P.ProgramLevel
    FROM Enrollments E
    JOIN StudentProfiles S ON S.StudentID = E.StudentID
    JOIN Users Usr ON Usr.UserID = S.UserID
    JOIN Universities Uni ON Uni.UniversityID = E.UniversityID
    JOIN AcademicPrograms P ON P.ProgramID = E.ProgramID
    WHERE E.EnrollmentID=@e`)).recordset[0];
  if (!header) return null;

  const rows = (await pool.request().input("e", sql.Int, enrollmentId).query(`
    SELECT Sem.SemesterID, Sem.SemesterName, Sem.AcademicYear, Sem.StartDate, Sem.EndDate,
           T.TranscriptID, T.CourseCode, T.CourseName, T.CreditHours, T.Grade, T.GradePoints
    FROM Semesters Sem
    LEFT JOIN Transcripts T ON T.SemesterID = Sem.SemesterID
    WHERE Sem.EnrollmentID=@e
    ORDER BY Sem.StartDate, Sem.SemesterID, T.TranscriptID`)).recordset;

  const bySemester = new Map();
  for (const r of rows) {
    if (!bySemester.has(r.SemesterID)) {
      bySemester.set(r.SemesterID, {
        semesterId: r.SemesterID, semesterName: r.SemesterName, academicYear: r.AcademicYear,
        startDate: r.StartDate, endDate: r.EndDate, courses: []
      });
    }
    if (r.TranscriptID) {
      bySemester.get(r.SemesterID).courses.push({
        courseCode: r.CourseCode, courseName: r.CourseName,
        creditHours: r.CreditHours, grade: r.Grade, gradePoints: r.GradePoints
      });
    }
  }

  let totalCredits = 0, totalPoints = 0;
  const semesters = [...bySemester.values()].map((s) => {
    let credits = 0, points = 0;
    for (const c of s.courses) {
      if (c.creditHours && c.gradePoints !== null) {
        credits += c.creditHours;
        points += c.creditHours * Number(c.gradePoints);
      }
    }
    totalCredits += credits;
    totalPoints += points;
    return { ...s, creditHours: credits, gpa: credits ? round2(points / credits) : null };
  });

  return {
    ...header,
    semesters,
    totalCreditHours: totalCredits,
    cgpa: totalCredits ? round2(totalPoints / totalCredits) : null
  };
}

module.exports = { buildTranscript };
