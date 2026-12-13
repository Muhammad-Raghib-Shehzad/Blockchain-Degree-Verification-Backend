const { sql } = require("../config/db");
const wallet = require("./wallet");
const { newRef } = require("../utils/ref");

async function createPayment(tx, { requestId, amount, status, method = null, payerUserId = null, packagePurchaseId = null, reference = null }) {
  await new sql.Request(tx)
    .input("r", sql.Int, requestId).input("a", sql.Decimal(10, 2), amount).input("s", sql.VarChar(30), status)
    .input("ref", sql.VarChar(100), reference).input("m", sql.VarChar(30), method)
    .input("u", sql.Int, payerUserId).input("p", sql.Int, packagePurchaseId)
    .query(`INSERT INTO Payments (VerificationRequestID,TotalAmount,PaymentStatus,PaymentReference,PaymentDate,Method,PayerUserID,PackagePurchaseID)
            VALUES (@r,@a,@s,@ref, CASE WHEN @s='Paid' THEN GETDATE() ELSE NULL END,@m,@u,@p)`);
}

// Gives the money (or package credit) back for a withdrawn / rejected request
async function refundPayment(tx, requestId, reason) {
  const p = (await new sql.Request(tx).input("r", sql.Int, requestId)
    .query("SELECT PaymentID, TotalAmount, PaymentStatus, Method, PayerUserID, PackagePurchaseID FROM Payments WHERE VerificationRequestID=@r")).recordset[0];
  if (!p || p.PaymentStatus === "Refunded") return null;

  let balanceAfter = null;
  if (p.Method === "Wallet" && p.PaymentStatus === "Paid") {
    const w = (await new sql.Request(tx).input("u", sql.Int, p.PayerUserID)
      .query("SELECT WalletID FROM Wallets WHERE UserID=@u")).recordset[0];
    const c = await wallet.credit(tx, w.WalletID, p.TotalAmount, "Refund", {
      reference: newRef("RFD"), requestId, description: reason
    });
    balanceAfter = c.balanceAfter;
  } else if (p.Method === "Package" && p.PackagePurchaseID) {
    await new sql.Request(tx).input("p", sql.Int, p.PackagePurchaseID)
      .query("UPDATE PackagePurchases SET CreditsUsed = CreditsUsed - 1 WHERE PackagePurchaseID=@p AND CreditsUsed > 0");
  }
  await new sql.Request(tx).input("id", sql.Int, p.PaymentID)
    .query("UPDATE Payments SET PaymentStatus='Refunded', HECShare=0, UniversityShare=0, UniversityID=NULL WHERE PaymentID=@id");
  return { amount: p.TotalAmount, method: p.Method, balanceAfter };
}

module.exports = { createPayment, refundPayment };
