const router = require("express").Router();
const { sql, getPool } = require("../config/db");
const { HttpError, need } = require("../utils/http");
const { sha256Hex } = require("../utils/hash");
const { audit } = require("../utils/audit");
const { newRef } = require("../utils/ref");
const pricing = require("../config/pricing");
const { authenticate, authorize } = require("../middleware/auth");
const upload = require("../middleware/upload");
const { createRequest, listRequests, getDetail, buildReportPdf } = require("../services/requests");
const { createPayment } = require("../services/payments");
const { processRequest } = require("../services/processor");
const gateway = require("../services/gateway");
const { notify, notifyHec } = require("../services/notify");

router.use(authenticate, authorize("Verifier"));

/* ---------------- Dashboard ---------------- */
router.get("/dashboard", async (req, res) => {
  const pool = await getPool();
  const cards = (await pool.request().input("v", sql.Int, req.user.verifierId).query(`
    SELECT (SELECT COUNT(*) FROM Universities WHERE ApprovalStatus='Approved' AND IsActive=1) AS universities,
           COUNT(*) AS requests,
           COALESCE(SUM(CASE WHEN Res.VerificationStatus='Verified' THEN 1 ELSE 0 END),0) AS verified,
           COALESCE(SUM(CASE WHEN Res.VerificationStatus IN ('Invalid','NotVerified','Revoked') THEN 1 ELSE 0 END),0) AS flagged,
           COALESCE(SUM(CASE WHEN R.RequestStatus IN ('Pending','UnderReview') THEN 1 ELSE 0 END),0) AS pending
    FROM VerificationRequests R LEFT JOIN VerificationResults Res ON Res.VerificationRequestID=R.VerificationRequestID
    WHERE R.VerifierID=@v`)).recordset[0];
  const recent = await listRequests(pool, { where: ["R.VerifierID=@v"], bind: (rq) => rq.input("v", sql.Int, req.user.verifierId), pageSize: 5 });
  const credits = (await pool.request().input("v", sql.Int, req.user.verifierId)
    .query("SELECT COALESCE(SUM(CreditsTotal - CreditsUsed),0) AS n FROM PackagePurchases WHERE VerifierID=@v")).recordset[0].n;
  res.json({ cards, packageCreditsRemaining: credits, recentRequests: recent.items });
});

/* ---------------- Packages (discounted bulk verification) ---------------- */
router.get("/packages", async (req, res) => {
  const pool = await getPool();
  const r = await pool.request().query("SELECT PackageID, PackageName, Credits, Price FROM VerificationPackages WHERE IsActive=1 ORDER BY Credits");
  const single = pricing.verifierRequestFee;
  res.json({
    currency: pricing.currency, singleRequestFee: single,
    packages: r.recordset.map((p) => {
      const perDegree = pricing.round2(p.Price / p.Credits);
      return {
        ...p, perDegree, normalPrice: single * p.Credits, youSave: pricing.round2(single * p.Credits - p.Price),
        savingsPercent: Math.round((1 - perDegree / single) * 100)
      };
    })
  });
});

router.post("/packages/purchase", async (req, res) => {
  need(req.body, ["packageId", "method"]);
  const pool = await getPool();
  const pkg = (await pool.request().input("p", sql.Int, Number(req.body.packageId))
    .query("SELECT PackageID, PackageName, Credits, Price FROM VerificationPackages WHERE PackageID=@p AND IsActive=1")).recordset[0];
  if (!pkg) throw new HttpError(404, "Package not found");
  const paid = await gateway.charge({ amount: pkg.Price, method: req.body.method, purpose: `Package: ${pkg.PackageName}` });
  const r = await pool.request()
    .input("v", sql.Int, req.user.verifierId).input("p", sql.Int, pkg.PackageID).input("c", sql.Int, pkg.Credits)
    .input("price", sql.Decimal(10, 2), pkg.Price).input("m", sql.VarChar(30), paid.method).input("ref", sql.VarChar(60), paid.reference)
    .query(`INSERT INTO PackagePurchases (VerifierID,PackageID,CreditsTotal,PricePaid,PaymentMethod,PaymentReference)
            OUTPUT INSERTED.PackagePurchaseID VALUES (@v,@p,@c,@price,@m,@ref)`);
  await notify(req.user.userId, "Payment", "Package purchased", `${pkg.PackageName}: Rs. ${pkg.Price} paid. ${pkg.Credits} verifications available.`);
  await audit(req.user.userId, "PACKAGE_PURCHASED", `${pkg.PackageName} (${paid.reference})`);
  res.status(201).json({ packagePurchaseId: r.recordset[0].PackagePurchaseID, package: pkg.PackageName, credits: pkg.Credits, pricePaid: pkg.Price, paymentReference: paid.reference });
});

router.get("/packages/mine", async (req, res) => {
  const pool = await getPool();
  const r = await pool.request().input("v", sql.Int, req.user.verifierId).query(`
    SELECT PP.PackagePurchaseID, P.PackageName, PP.CreditsTotal, PP.CreditsUsed, PP.CreditsTotal - PP.CreditsUsed AS creditsRemaining,
           PP.PricePaid, PP.PaymentReference, PP.PurchasedAt
    FROM PackagePurchases PP JOIN VerificationPackages P ON P.PackageID=PP.PackageID
    WHERE PP.VerifierID=@v ORDER BY PP.PackagePurchaseID DESC`);
  res.json(r.recordset);
});

/* ---------------- Request Verification form ---------------- */
// Pay per request (PKR 300, billed to Fee Settlement) or pass packagePurchaseId to use one package credit.
// Optional file field "document" lets you also attach the degree PDF (matched by SHA-256).
router.post("/requests", upload.single("document"), async (req, res) => {
  need(req.body, ["studentName", "degreeReferenceNo", "universityId"]);
  const pool = await getPool();
  const uni = await pool.request().input("u", sql.Int, Number(req.body.universityId))
    .query("SELECT 1 FROM Universities WHERE UniversityID=@u AND ApprovalStatus='Approved' AND IsActive=1");
  if (!uni.recordset.length) throw new HttpError(400, "Issuing university not found or not approved");

  const tx = new sql.Transaction(pool);
  await tx.begin();
  let created, amount = pricing.verifierRequestFee, payStatus = "Pending", method = null, payRef = null;
  const packageId = req.body.packagePurchaseId ? Number(req.body.packagePurchaseId) : null;
  try {
    if (packageId) {
      const pk = await new sql.Request(tx).input("p", sql.Int, packageId).input("v", sql.Int, req.user.verifierId)
        .query(`UPDATE PackagePurchases SET CreditsUsed = CreditsUsed + 1
                OUTPUT INSERTED.PricePaid, INSERTED.CreditsTotal, INSERTED.CreditsUsed, INSERTED.PaymentReference
                WHERE PackagePurchaseID=@p AND VerifierID=@v AND CreditsUsed < CreditsTotal`);
      if (!pk.recordset.length) throw new HttpError(402, "No credits left in this package (or package not found)");
      const row = pk.recordset[0];
      amount = pricing.round2(row.PricePaid / row.CreditsTotal); payStatus = "Paid"; method = "Package"; payRef = row.PaymentReference;
    }
    created = await createRequest(tx, {
      source: "Verifier", status: "Pending", verifierId: req.user.verifierId, packagePurchaseId: packageId,
      claimedStudentName: req.body.studentName, claimedReferenceNo: req.body.degreeReferenceNo,
      claimedUniversityId: Number(req.body.universityId), claimedDegreeType: req.body.degreeType,
      submittedHash: req.file ? sha256Hex(req.file.buffer) : null
    });
    await createPayment(tx, { requestId: created.requestId, amount, status: payStatus, method, payerUserId: req.user.userId, packagePurchaseId: packageId, reference: payRef });
    await tx.commit();
  } catch (e) { await tx.rollback(); throw e; }

  await notify(req.user.userId, "Verification", "Request submitted", `Request ${created.referenceNo} submitted.`, { type: "VerificationRequest", id: created.requestId });
  await notifyHec("Verification", "New verification request", `${created.referenceNo} is waiting in the queue.`, { type: "VerificationRequest", id: created.requestId });
  let result;
  if (pricing.autoProcess()) result = await processRequest(pool, created.requestId, {});
  res.status(201).json({
    requestId: created.requestId, referenceNo: created.referenceNo, fee: amount, feeType: packageId ? "Package credit" : "Pay per request",
    paymentStatus: payStatus, status: result ? "Completed" : "Pending", ...(result && { result })
  });
});

/* ---------------- BULK verification (uses a package) ---------------- */
// Either attach many PDFs as "documents", or send JSON { items: [{ degreeReferenceNo, universityId, studentName?, degreeType? }] }
router.post("/bulk", upload.bulk.array("documents", 100), async (req, res) => {
  need(req.body, ["packagePurchaseId"]);
  let items = [];
  if (req.files?.length) {
    items = req.files.map((f) => ({ submittedHash: sha256Hex(f.buffer), claimedReferenceNo: f.originalname }));
  } else if (Array.isArray(req.body.items) && req.body.items.length) {
    items = req.body.items.map((i) => {
      need(i, ["degreeReferenceNo", "universityId"]);
      return { claimedStudentName: i.studentName, claimedReferenceNo: i.degreeReferenceNo, claimedUniversityId: Number(i.universityId), claimedDegreeType: i.degreeType };
    });
  } else throw new HttpError(400, "Attach PDFs in 'documents' or send a JSON 'items' array");
  if (items.length > 100) throw new HttpError(400, "A bulk upload can contain at most 100 degrees");

  const pool = await getPool();
  const packageId = Number(req.body.packagePurchaseId);
  const pk = (await pool.request().input("p", sql.Int, packageId).input("v", sql.Int, req.user.verifierId)
    .query("SELECT CreditsTotal, CreditsUsed FROM PackagePurchases WHERE PackagePurchaseID=@p AND VerifierID=@v")).recordset[0];
  if (!pk) throw new HttpError(404, "Package not found");
  const remaining = pk.CreditsTotal - pk.CreditsUsed;
  if (items.length > remaining)
    throw new HttpError(402, "Not enough package credits", { code: "INSUFFICIENT_CREDITS", requested: items.length, remaining, hint: "Buy another package or send fewer degrees." });

  const batchRef = newRef("BATCH");
  const tx = new sql.Transaction(pool);
  await tx.begin();
  const created = [];
  try {
    const upd = await new sql.Request(tx).input("p", sql.Int, packageId).input("v", sql.Int, req.user.verifierId).input("n", sql.Int, items.length)
      .query(`UPDATE PackagePurchases SET CreditsUsed = CreditsUsed + @n
              OUTPUT INSERTED.PricePaid, INSERTED.CreditsTotal, INSERTED.CreditsUsed, INSERTED.PaymentReference
              WHERE PackagePurchaseID=@p AND VerifierID=@v AND CreditsUsed + @n <= CreditsTotal`);
    if (!upd.recordset.length) throw new HttpError(402, "Not enough package credits");
    const row = upd.recordset[0];
    const unit = pricing.round2(row.PricePaid / row.CreditsTotal);
    for (const it of items) {
      const c = await createRequest(tx, { source: "Verifier", status: "Pending", verifierId: req.user.verifierId, packagePurchaseId: packageId, batchRef, ...it });
      await createPayment(tx, { requestId: c.requestId, amount: unit, status: "Paid", method: "Package", payerUserId: req.user.userId, packagePurchaseId: packageId, reference: row.PaymentReference });
      created.push(c);
    }
    await tx.commit();
    var creditsRemaining = row.CreditsTotal - row.CreditsUsed;
    var unitFee = unit;
  } catch (e) { await tx.rollback(); throw e; }

  await notify(req.user.userId, "Verification", "Bulk upload submitted", `${created.length} degrees submitted (batch ${batchRef}).`);
  await notifyHec("Verification", "Bulk verification batch", `${created.length} requests (${batchRef}) are waiting in the queue.`);
  await audit(req.user.userId, "BULK_VERIFICATION_SUBMITTED", `${batchRef}: ${created.length} degrees`);
  if (pricing.autoProcess()) for (const c of created) { try { await processRequest(pool, c.requestId, {}); } catch { /* reported via status */ } }
  res.status(201).json({
    batchRef, submitted: created.length, perDegreeFee: unitFee, totalFee: pricing.round2(unitFee * created.length), creditsRemaining,
    status: pricing.autoProcess() ? "Processed" : "Pending", requests: created
  });
});

// Results of one bulk batch
router.get("/bulk/:batchRef", async (req, res) => {
  const pool = await getPool();
  const list = await listRequests(pool, {
    where: ["R.VerifierID=@v", "R.BatchRef=@b"], bind: (rq) => rq.input("v", sql.Int, req.user.verifierId).input("b", sql.VarChar(30), req.params.batchRef), pageSize: 100
  });
  if (!list.total) throw new HttpError(404, "Batch not found");
  const c = (s) => list.items.filter((i) => i.displayStatus === s).length;
  res.json({
    batchRef: req.params.batchRef,
    summary: { total: list.total, verified: c("Verified"), invalid: c("Invalid"), revoked: c("Revoked"), pending: list.items.filter((i) => i.status === "Pending").length },
    items: list.items
  });
});

/* ---------------- My Requests / Result / Proof / Report ---------------- */
router.get("/requests", async (req, res) => {
  const pool = await getPool();
  res.json(await listRequests(pool, {
    where: ["R.VerifierID=@v"], bind: (rq) => rq.input("v", sql.Int, req.user.verifierId),
    search: req.query.search, status: req.query.status, page: req.query.page, pageSize: req.query.pageSize
  }));
});

async function ownRequest(id, verifierId) {
  const d = await getDetail(await getPool(), id);
  if (!d || d.request.verifierId !== verifierId) throw new HttpError(404, "Request not found");
  return d;
}

// Verification Result screen (+ Blockchain Proof in `proof`)
router.get("/requests/:id", async (req, res) => res.json(await ownRequest(Number(req.params.id), req.user.verifierId)));

router.get("/requests/:id/report", async (req, res) => {
  const d = await ownRequest(Number(req.params.id), req.user.verifierId);
  res.set({ "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="${d.request.referenceNo}-report.pdf"` }).send(buildReportPdf(d));
});

/* ---------------- Fee Settlement ---------------- */
router.get("/settlements", async (req, res) => {
  const pool = await getPool();
  const v = req.user.verifierId;
  const rq = () => pool.request().input("v", sql.Int, v);
  const first = "DATEFROMPARTS(YEAR(GETDATE()), MONTH(GETDATE()), 1)";

  const pay = (await rq().query(`
    SELECT COALESCE(SUM(CASE WHEN P.PaymentStatus='Paid' AND P.Method <> 'Package' THEN P.TotalAmount ELSE 0 END),0) AS paid,
           COALESCE(SUM(CASE WHEN P.PaymentStatus='Pending' THEN P.TotalAmount ELSE 0 END),0) AS pending,
           COALESCE(SUM(CASE WHEN P.PaymentStatus='Paid' AND P.Method <> 'Package' AND P.PaymentDate >= ${first} THEN P.TotalAmount ELSE 0 END),0) AS paidThisMonth,
           MAX(CASE WHEN P.PaymentStatus='Paid' AND P.Method <> 'Package' THEN P.PaymentDate END) AS lastPaid
    FROM Payments P JOIN VerificationRequests R ON R.VerificationRequestID=P.VerificationRequestID WHERE R.VerifierID=@v`)).recordset[0];
  const pk = (await rq().query(`
    SELECT COALESCE(SUM(PricePaid),0) AS paid, COALESCE(SUM(CASE WHEN PurchasedAt >= ${first} THEN PricePaid ELSE 0 END),0) AS paidThisMonth, MAX(PurchasedAt) AS lastPaid
    FROM PackagePurchases WHERE VerifierID=@v`)).recordset[0];
  const lastDates = [pay.lastPaid, pk.lastPaid].filter(Boolean).map((d) => new Date(d).getTime());

  const payments = (await rq().query(`
    SELECT P.PaymentID, 'Request' AS type, R.ReferenceNo AS reference, P.TotalAmount AS amount, P.PaymentStatus AS status, P.Method, P.PaymentDate AS date, R.RequestDate AS createdAt
    FROM Payments P JOIN VerificationRequests R ON R.VerificationRequestID=P.VerificationRequestID
    WHERE R.VerifierID=@v AND (P.Method IS NULL OR P.Method <> 'Package')`)).recordset;
  const purchases = (await rq().query(`
    SELECT NULL AS PaymentID, 'Package' AS type, P.PackageName AS reference, PP.PricePaid AS amount, 'Paid' AS status, PP.PaymentMethod AS Method, PP.PurchasedAt AS date, PP.PurchasedAt AS createdAt
    FROM PackagePurchases PP JOIN VerificationPackages P ON P.PackageID=PP.PackageID WHERE PP.VerifierID=@v`)).recordset;

  const tab = req.query.tab || "mine";
  let rows = [...payments, ...purchases];
  if (tab === "pending") rows = rows.filter((r) => r.status === "Pending");
  else if (tab === "history") rows = rows.filter((r) => r.status === "Paid");
  rows.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

  res.json({
    tab,
    summary: {
      totalPaid: pricing.round2(pay.paid + pk.paid), pending: pay.pending,
      thisMonth: pricing.round2(pay.paidThisMonth + pk.paidThisMonth),
      lastSettlement: lastDates.length ? new Date(Math.max(...lastDates)).toISOString() : null
    },
    items: rows
  });
});

// Pay all (or selected) pending request fees
router.post("/settlements/pay", async (req, res) => {
  need(req.body, ["method"]);
  const pool = await getPool();
  const ids = Array.isArray(req.body.paymentIds) ? req.body.paymentIds.map(Number) : null;
  const pending = (await pool.request().input("v", sql.Int, req.user.verifierId).query(`
    SELECT P.PaymentID, P.TotalAmount FROM Payments P JOIN VerificationRequests R ON R.VerificationRequestID=P.VerificationRequestID
    WHERE R.VerifierID=@v AND P.PaymentStatus='Pending'`)).recordset.filter((p) => !ids || ids.includes(p.PaymentID));
  if (!pending.length) throw new HttpError(400, "No pending fees to pay");
  const total = pricing.round2(pending.reduce((s, p) => s + p.TotalAmount, 0));
  const paid = await gateway.charge({ amount: total, method: req.body.method, purpose: "Verification fee settlement" });

  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    for (const p of pending)
      await new sql.Request(tx).input("id", sql.Int, p.PaymentID).input("m", sql.VarChar(30), paid.method).input("ref", sql.VarChar(100), paid.reference).input("u", sql.Int, req.user.userId)
        .query("UPDATE Payments SET PaymentStatus='Paid', PaymentDate=GETDATE(), Method=@m, PaymentReference=@ref, PayerUserID=@u WHERE PaymentID=@id AND PaymentStatus='Pending'");
    await tx.commit();
  } catch (e) { await tx.rollback(); throw e; }
  await notify(req.user.userId, "Payment", "Fees settled", `Rs. ${total} paid for ${pending.length} verification request(s).`);
  await audit(req.user.userId, "FEES_SETTLED", `Rs ${total} (${paid.reference})`);
  res.json({ settled: pending.length, amount: total, paymentReference: paid.reference });
});

module.exports = router;
