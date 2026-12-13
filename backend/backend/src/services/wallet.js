const { sql } = require("../config/db");
const { HttpError } = require("../utils/http");

async function getOrCreateWallet(pool, userId) {
  const get = () => pool.request().input("u", sql.Int, userId)
    .query("SELECT WalletID, Balance, Currency FROM Wallets WHERE UserID=@u");
  let r = await get();
  if (r.recordset[0]) return r.recordset[0];
  try {
    await pool.request().input("u", sql.Int, userId).query("INSERT INTO Wallets (UserID) VALUES (@u)");
  } catch (e) {
    if (e.number !== 2627 && e.number !== 2601) throw e; // created concurrently
  }
  r = await get();
  return r.recordset[0];
}

async function logTx(tx, walletId, type, amount, balanceAfter, { method = null, reference, requestId = null, description = null }) {
  await new sql.Request(tx)
    .input("w", sql.Int, walletId).input("t", sql.VarChar(20), type)
    .input("a", sql.Decimal(12, 2), amount).input("b", sql.Decimal(12, 2), balanceAfter)
    .input("m", sql.VarChar(30), method).input("r", sql.VarChar(60), reference)
    .input("q", sql.Int, requestId).input("d", sql.VarChar(200), description)
    .query(`INSERT INTO WalletTransactions (WalletID,TxType,Amount,BalanceAfter,Method,Reference,VerificationRequestID,Description)
            VALUES (@w,@t,@a,@b,@m,@r,@q,@d)`);
}

// tx = an open sql.Transaction
async function credit(tx, walletId, amount, type, info) {
  const r = await new sql.Request(tx).input("w", sql.Int, walletId).input("a", sql.Decimal(12, 2), amount)
    .query("UPDATE Wallets SET Balance = Balance + @a, UpdatedAt = GETDATE() OUTPUT INSERTED.Balance WHERE WalletID=@w");
  const balanceAfter = r.recordset[0].Balance;
  await logTx(tx, walletId, type, amount, balanceAfter, info);
  return { balanceAfter, reference: info.reference };
}

// Atomic: the WHERE clause makes overdrafts impossible even with concurrent requests
async function debit(tx, walletId, amount, info) {
  const r = await new sql.Request(tx).input("w", sql.Int, walletId).input("a", sql.Decimal(12, 2), amount)
    .query(`UPDATE Wallets SET Balance = Balance - @a, UpdatedAt = GETDATE()
            OUTPUT INSERTED.Balance WHERE WalletID=@w AND Balance >= @a`);
  if (!r.recordset.length) throw new HttpError(402, "Insufficient wallet balance", { code: "INSUFFICIENT_BALANCE" });
  const balanceAfter = r.recordset[0].Balance;
  await logTx(tx, walletId, "Debit", amount, balanceAfter, info);
  return { balanceAfter, reference: info.reference };
}

module.exports = { getOrCreateWallet, credit, debit };
