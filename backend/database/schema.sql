/* =====================================================================
   DegreeVerificationDB - COMPLETE schema, built from scratch
   Matches the project deck + ERD (students, university admins, HEC,
   verifiers, e-wallet, bulk packages, 60/40 settlements, notifications).

   !!  WARNING: this script DROPS and re-creates DegreeVerificationDB.  !!
   Run it in SSMS (Ctrl+A, F5). Run it again any time you want a clean start.
   ===================================================================== */

USE master;
GO
IF DB_ID(N'DegreeVerificationDB') IS NOT NULL
BEGIN
    ALTER DATABASE DegreeVerificationDB SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
    DROP DATABASE DegreeVerificationDB;
END
GO
CREATE DATABASE DegreeVerificationDB;
GO
USE DegreeVerificationDB;
GO

/* ---------------------------------------------------------------- users */
CREATE TABLE Users
(
    UserID INT IDENTITY(1,1) PRIMARY KEY,
    FullName VARCHAR(100) NOT NULL,
    Email VARCHAR(150) NOT NULL UNIQUE,
    -- bcrypt hash: of the password (staff/verifiers) or of the 12-digit access code (students)
    PasswordHash VARCHAR(255) NOT NULL,
    Role VARCHAR(30) NOT NULL,
    IsActive BIT NOT NULL DEFAULT 1,
    CreatedAt DATETIME DEFAULT GETDATE(),
    CHECK (Role IN ('Student', 'UniversityAdmin', 'HECAdmin', 'Verifier'))
);
GO

CREATE TABLE HECAdmins
(
    HECAdminID INT IDENTITY(1,1) PRIMARY KEY,
    UserID INT NOT NULL UNIQUE,
    FOREIGN KEY (UserID) REFERENCES Users(UserID)
);
GO

CREATE TABLE Universities
(
    UniversityID INT IDENTITY(1,1) PRIMARY KEY,
    UniversityName VARCHAR(150) NOT NULL,
    Email VARCHAR(150),
    Address VARCHAR(255),
    WalletAddress VARCHAR(42) NULL,            -- wallet allowed to issue degrees on the blockchain
    ApprovalStatus VARCHAR(30) NOT NULL DEFAULT 'Pending',
    ApprovedDate DATETIME,
    ApprovedByHECAdminID INT NULL,
    IsActive BIT NOT NULL DEFAULT 1,
    FOREIGN KEY (ApprovedByHECAdminID) REFERENCES HECAdmins(HECAdminID),
    CHECK (ApprovalStatus IN ('Pending', 'Approved', 'Rejected'))
);
GO

CREATE TABLE StudentProfiles
(
    StudentID INT IDENTITY(1,1) PRIMARY KEY,
    UserID INT NOT NULL UNIQUE,
    CNIC VARCHAR(20),
    FatherName VARCHAR(100),
    DateOfBirth DATE,
    ChainAddress VARCHAR(42) NULL,             -- shown as the student's "wallet address" (derived id)
    SignupUniversityID INT NULL,               -- university chosen at self-signup
    FOREIGN KEY (UserID) REFERENCES Users(UserID),
    FOREIGN KEY (SignupUniversityID) REFERENCES Universities(UniversityID)
);
GO

CREATE TABLE UniversityAdmins
(
    UniversityAdminID INT IDENTITY(1,1) PRIMARY KEY,
    UserID INT NOT NULL UNIQUE,
    UniversityID INT NOT NULL,
    FOREIGN KEY (UserID) REFERENCES Users(UserID),
    FOREIGN KEY (UniversityID) REFERENCES Universities(UniversityID)
);
GO

CREATE TABLE Verifiers
(
    VerifierID INT IDENTITY(1,1) PRIMARY KEY,
    UserID INT NOT NULL UNIQUE,
    OrganizationName VARCHAR(150),
    OrganizationType VARCHAR(100),
    FOREIGN KEY (UserID) REFERENCES Users(UserID)
);
GO

/* ------------------------------------------------------------- academics */
CREATE TABLE AcademicPrograms
(
    ProgramID INT IDENTITY(1,1) PRIMARY KEY,
    UniversityID INT NOT NULL,
    ProgramName VARCHAR(150) NOT NULL,
    ProgramLevel VARCHAR(50) NOT NULL,
    DurationYears INT,
    FOREIGN KEY (UniversityID) REFERENCES Universities(UniversityID)
);
GO

CREATE TABLE Enrollments
(
    EnrollmentID INT IDENTITY(1,1) PRIMARY KEY,
    StudentID INT NOT NULL,
    UniversityID INT NOT NULL,
    ProgramID INT NOT NULL,
    RegistrationNumber VARCHAR(50) NOT NULL,
    AdmissionDate DATE,
    GraduationDate DATE,
    EnrollmentStatus VARCHAR(30) NOT NULL DEFAULT 'Active',
    FOREIGN KEY (StudentID) REFERENCES StudentProfiles(StudentID),
    FOREIGN KEY (UniversityID) REFERENCES Universities(UniversityID),
    FOREIGN KEY (ProgramID) REFERENCES AcademicPrograms(ProgramID),
    UNIQUE (UniversityID, RegistrationNumber),
    CHECK (EnrollmentStatus IN ('Active', 'Graduated', 'Withdrawn'))
);
GO

CREATE TABLE Semesters
(
    SemesterID INT IDENTITY(1,1) PRIMARY KEY,
    EnrollmentID INT NOT NULL,
    SemesterName VARCHAR(50) NOT NULL,
    AcademicYear VARCHAR(20),
    StartDate DATE,
    EndDate DATE,
    FOREIGN KEY (EnrollmentID) REFERENCES Enrollments(EnrollmentID)
);
GO

CREATE TABLE Transcripts
(
    TranscriptID INT IDENTITY(1,1) PRIMARY KEY,
    SemesterID INT NOT NULL,
    CourseCode VARCHAR(30) NOT NULL,
    CourseName VARCHAR(150) NOT NULL,
    CreditHours INT,
    Grade VARCHAR(10),
    GradePoints DECIMAL(4,2),
    FOREIGN KEY (SemesterID) REFERENCES Semesters(SemesterID)
);
GO

/* --------------------------------------------------- degrees + blockchain */
CREATE TABLE Degrees
(
    DegreeID INT IDENTITY(1,1) PRIMARY KEY,
    EnrollmentID INT NOT NULL,
    DegreeTitle VARCHAR(150) NOT NULL,
    IssueDate DATE NOT NULL,
    DocumentPath VARCHAR(500),
    DocumentHash VARCHAR(64),                  -- SHA-256 of the PDF = the key stored on the blockchain
    DegreeStatus VARCHAR(30) NOT NULL DEFAULT 'Valid',
    UploadedBy INT,
    CreatedAt DATETIME DEFAULT GETDATE(),
    FOREIGN KEY (EnrollmentID) REFERENCES Enrollments(EnrollmentID),
    FOREIGN KEY (UploadedBy) REFERENCES UniversityAdmins(UniversityAdminID),
    CHECK (DegreeStatus IN ('Valid', 'Revoked', 'Pending'))
);
GO
-- one document can only be registered once
CREATE UNIQUE INDEX UX_Degrees_DocumentHash ON Degrees(DocumentHash) WHERE DocumentHash IS NOT NULL;
GO

CREATE TABLE BlockchainRecords
(
    BlockchainRecordID INT IDENTITY(1,1) PRIMARY KEY,
    DegreeID INT NOT NULL UNIQUE,
    ContractAddress VARCHAR(100),
    TransactionHash VARCHAR(100),
    BlockNumber BIGINT,
    BlockchainHash VARCHAR(66),                -- 0x + SHA-256 (bytes32)
    RegisteredAt DATETIME DEFAULT GETDATE(),
    FOREIGN KEY (DegreeID) REFERENCES Degrees(DegreeID)
);
GO

/* --------------------------------------------- verifier bulk packages */
CREATE TABLE VerificationPackages
(
    PackageID INT IDENTITY(1,1) PRIMARY KEY,
    PackageName VARCHAR(100) NOT NULL,
    Credits INT NOT NULL,
    Price DECIMAL(10,2) NOT NULL,
    IsActive BIT NOT NULL DEFAULT 1,
    CHECK (Credits > 0 AND Price > 0)
);
GO

INSERT INTO VerificationPackages (PackageName, Credits, Price) VALUES
('Standard Package - 50 Degrees', 50, 5000.00),
('Premium Package - 100 Degrees', 100, 10000.00);
GO

CREATE TABLE PackagePurchases
(
    PackagePurchaseID INT IDENTITY(1,1) PRIMARY KEY,
    VerifierID INT NOT NULL,
    PackageID INT NOT NULL,
    CreditsTotal INT NOT NULL,
    CreditsUsed INT NOT NULL DEFAULT 0,
    PricePaid DECIMAL(10,2) NOT NULL,
    PaymentMethod VARCHAR(30),
    PaymentReference VARCHAR(60),
    PurchasedAt DATETIME DEFAULT GETDATE(),
    FOREIGN KEY (VerifierID) REFERENCES Verifiers(VerifierID),
    FOREIGN KEY (PackageID) REFERENCES VerificationPackages(PackageID),
    CHECK (CreditsUsed >= 0 AND CreditsUsed <= CreditsTotal)
);
GO

/* ------------------------------------------------ verification workflow */
CREATE TABLE VerificationRequests
(
    VerificationRequestID INT IDENTITY(1,1) PRIMARY KEY,
    ReferenceNo VARCHAR(20) NULL,              -- VR-0001 ...
    Source VARCHAR(20) NOT NULL DEFAULT 'Verifier',   -- Verifier | Student | HEC
    VerifierID INT NULL,
    StudentID INT NULL,                        -- set when a student requests it (paid from e-wallet)
    DegreeID INT NULL,                         -- resolved when the request is processed
    PackagePurchaseID INT NULL,
    BatchRef VARCHAR(30) NULL,                 -- groups a bulk upload
    ClaimedStudentName VARCHAR(100) NULL,      -- what the verifier typed in the request form
    ClaimedReferenceNo VARCHAR(50) NULL,
    ClaimedUniversityID INT NULL,
    ClaimedDegreeType VARCHAR(100) NULL,
    SubmittedHash VARCHAR(64) NULL,            -- SHA-256 when a PDF was uploaded
    RequestDate DATETIME DEFAULT GETDATE(),
    RequestStatus VARCHAR(30) NOT NULL DEFAULT 'Pending',
    ProcessedByHECAdminID INT NULL,
    ProcessedAt DATETIME NULL,
    FOREIGN KEY (VerifierID) REFERENCES Verifiers(VerifierID),
    FOREIGN KEY (StudentID) REFERENCES StudentProfiles(StudentID),
    FOREIGN KEY (DegreeID) REFERENCES Degrees(DegreeID),
    FOREIGN KEY (PackagePurchaseID) REFERENCES PackagePurchases(PackagePurchaseID),
    FOREIGN KEY (ClaimedUniversityID) REFERENCES Universities(UniversityID),
    FOREIGN KEY (ProcessedByHECAdminID) REFERENCES HECAdmins(HECAdminID),
    CONSTRAINT CK_VR_Status CHECK (RequestStatus IN ('Pending','UnderReview','Completed','Rejected','Withdrawn')),
    CONSTRAINT CK_VR_Source CHECK (Source IN ('Verifier','Student','HEC'))
);
GO
CREATE UNIQUE INDEX UX_VR_ReferenceNo ON VerificationRequests(ReferenceNo) WHERE ReferenceNo IS NOT NULL;
CREATE INDEX IX_VR_Verifier ON VerificationRequests(VerifierID);
CREATE INDEX IX_VR_Student ON VerificationRequests(StudentID);
GO

CREATE TABLE VerificationResults
(
    VerificationResultID INT IDENTITY(1,1) PRIMARY KEY,
    VerificationRequestID INT NOT NULL UNIQUE,
    VerificationStatus VARCHAR(30) NOT NULL,
    ResultMessage VARCHAR(500),
    VerifiedAt DATETIME DEFAULT GETDATE(),
    FOREIGN KEY (VerificationRequestID) REFERENCES VerificationRequests(VerificationRequestID),
    CHECK (VerificationStatus IN ('Verified', 'NotVerified', 'Invalid', 'Revoked', 'Pending'))
);
GO

CREATE TABLE HECReviews
(
    HECReviewID INT IDENTITY(1,1) PRIMARY KEY,
    UniversityID INT NOT NULL,
    HECAdminID INT NOT NULL,
    ReviewStatus VARCHAR(30) NOT NULL,
    Remarks VARCHAR(500),
    ReviewDate DATETIME DEFAULT GETDATE(),
    FOREIGN KEY (UniversityID) REFERENCES Universities(UniversityID),
    FOREIGN KEY (HECAdminID) REFERENCES HECAdmins(HECAdminID),
    CHECK (ReviewStatus IN ('Approved', 'Rejected'))
);
GO

/* ------------------------------------------------------ OTP + payments */
CREATE TABLE OTPs
(
    OTPID INT IDENTITY(1,1) PRIMARY KEY,
    UserID INT NOT NULL,
    OTPHash VARCHAR(255) NOT NULL,
    Purpose VARCHAR(50) NOT NULL,
    ExpiryTime DATETIME NOT NULL,
    IsUsed BIT NOT NULL DEFAULT 0,
    Attempts INT NOT NULL DEFAULT 0,
    CreatedAt DATETIME DEFAULT GETDATE(),
    FOREIGN KEY (UserID) REFERENCES Users(UserID)
);
CREATE INDEX IX_OTPs_Lookup ON OTPs (UserID, Purpose, IsUsed, OTPID DESC);
GO

CREATE TABLE Payments
(
    PaymentID INT IDENTITY(1,1) PRIMARY KEY,
    VerificationRequestID INT NOT NULL UNIQUE,
    TotalAmount DECIMAL(10,2) NOT NULL,
    HECShare DECIMAL(10,2) NOT NULL DEFAULT 0,
    UniversityShare DECIMAL(10,2) NOT NULL DEFAULT 0,
    PaymentStatus VARCHAR(30) NOT NULL DEFAULT 'Pending',
    PaymentReference VARCHAR(100),
    PaymentDate DATETIME,
    PayerUserID INT NULL,
    Method VARCHAR(30) NULL,                   -- Wallet | Package | Card | BankTransfer | MobileWallet
    PackagePurchaseID INT NULL,
    UniversityID INT NULL,                     -- university that earns UniversityShare
    SettlementStatus VARCHAR(20) NOT NULL DEFAULT 'Pending',   -- HEC -> university disbursement
    FOREIGN KEY (VerificationRequestID) REFERENCES VerificationRequests(VerificationRequestID),
    FOREIGN KEY (PayerUserID) REFERENCES Users(UserID),
    FOREIGN KEY (PackagePurchaseID) REFERENCES PackagePurchases(PackagePurchaseID),
    FOREIGN KEY (UniversityID) REFERENCES Universities(UniversityID),
    CHECK (PaymentStatus IN ('Pending', 'Paid', 'Failed', 'Refunded')),
    CHECK (SettlementStatus IN ('Pending', 'Settled'))
);
GO

/* ----------------------------------------------------------- e-wallet */
CREATE TABLE Wallets
(
    WalletID INT IDENTITY(1,1) PRIMARY KEY,
    UserID INT NOT NULL UNIQUE,
    Balance DECIMAL(12,2) NOT NULL DEFAULT 0,
    Currency CHAR(3) NOT NULL DEFAULT 'PKR',
    CreatedAt DATETIME DEFAULT GETDATE(),
    UpdatedAt DATETIME DEFAULT GETDATE(),
    FOREIGN KEY (UserID) REFERENCES Users(UserID),
    CHECK (Balance >= 0)                       -- the database itself forbids overdrafts
);
GO

CREATE TABLE WalletTransactions
(
    WalletTransactionID INT IDENTITY(1,1) PRIMARY KEY,
    WalletID INT NOT NULL,
    TxType VARCHAR(20) NOT NULL,
    Amount DECIMAL(12,2) NOT NULL,
    BalanceAfter DECIMAL(12,2) NOT NULL,
    Method VARCHAR(30) NULL,
    Reference VARCHAR(60) NOT NULL,
    VerificationRequestID INT NULL,
    Description VARCHAR(200) NULL,
    CreatedAt DATETIME DEFAULT GETDATE(),
    FOREIGN KEY (WalletID) REFERENCES Wallets(WalletID),
    FOREIGN KEY (VerificationRequestID) REFERENCES VerificationRequests(VerificationRequestID),
    CHECK (TxType IN ('TopUp','Debit','Refund'))
);
CREATE INDEX IX_WalletTx_Wallet ON WalletTransactions(WalletID, WalletTransactionID DESC);
GO

/* ------------------------------------------- notifications + audit trail */
CREATE TABLE Notifications
(
    NotificationID INT IDENTITY(1,1) PRIMARY KEY,
    UserID INT NOT NULL,
    Category VARCHAR(20) NOT NULL,
    Title VARCHAR(150) NOT NULL,
    Message VARCHAR(500) NOT NULL,
    RelatedType VARCHAR(30) NULL,
    RelatedID INT NULL,
    IsRead BIT NOT NULL DEFAULT 0,
    CreatedAt DATETIME DEFAULT GETDATE(),
    FOREIGN KEY (UserID) REFERENCES Users(UserID),
    CHECK (Category IN ('Verification','Payment','System'))
);
CREATE INDEX IX_Notifications_User ON Notifications(UserID, NotificationID DESC);
GO

CREATE TABLE AuditLogs
(
    AuditLogID INT IDENTITY(1,1) PRIMARY KEY,
    UserID INT,
    Action VARCHAR(100) NOT NULL,
    Details VARCHAR(500),
    ActionDate DATETIME DEFAULT GETDATE(),
    FOREIGN KEY (UserID) REFERENCES Users(UserID)
);
GO

/* ------------------------------------------------------------- check */
SELECT name as TableNAME  FROM sys.tables ORDER BY name;
GO

Select * from Transcripts
