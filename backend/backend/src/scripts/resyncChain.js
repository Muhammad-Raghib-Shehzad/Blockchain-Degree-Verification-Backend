// After the local blockchain is restarted it is EMPTY, but the database still lists degrees.
// This script rebuilds the on-chain state from the database (the database is the source of truth):
//   1. re-approves every approved university wallet
//   2. re-registers every Valid/Revoked degree hash (re-revoking the revoked ones)
//   3. updates BlockchainRecords with the new transaction hash / block number
// Usage (right after `npm run deploy`):  npm run resync
require("dotenv").config();
const { sql, getPool } = require("../config/db");
const chain = require("../blockchain/chain");

(async () => {
  const info = await chain.assertSetup();
  console.log(`Chain OK: ${info.network} (chain ${info.chainId}), contract ${info.contract}`);
  const pool = await getPool();

  const unis = (await pool.request().query(`
    SELECT UniversityID, UniversityName, WalletAddress FROM Universities
    WHERE ApprovalStatus='Approved' AND IsActive=1 AND WalletAddress IS NOT NULL ORDER BY UniversityID`)).recordset;
  if (!unis.length) console.log("No approved universities in the database - nothing to do.");

  let anchored = 0, alreadyThere = 0, revoked = 0, noKey = 0;
  for (const u of unis) {
    await chain.setIssuer(u.WalletAddress, u.UniversityID, true);
    console.log(`[${u.UniversityID}] ${u.UniversityName}: wallet approved`);

    const degrees = (await pool.request().input("u", sql.Int, u.UniversityID).query(`
      SELECT D.DegreeID, D.DocumentHash, D.DegreeStatus FROM Degrees D
      JOIN Enrollments E ON E.EnrollmentID = D.EnrollmentID
      WHERE E.UniversityID=@u AND D.DegreeStatus IN ('Valid','Revoked') ORDER BY D.DegreeID`)).recordset;

    // Only the wallet whose key this backend holds can sign issueDegree
    if (u.WalletAddress.toLowerCase() !== info.issuerWallet.toLowerCase()) {
      if (degrees.length) console.log(`    ! ${degrees.length} degree(s) skipped: this backend only holds the key for ${info.issuerWallet}`);
      noKey += degrees.length;
      continue;
    }
    for (const d of degrees) {
      if ((await chain.verifyDegree(d.DocumentHash)).exists) { alreadyThere++; continue; }
      const r = await chain.issueDegree(d.DocumentHash);
      if (d.DegreeStatus === "Revoked") { await chain.revokeDegree(d.DocumentHash); revoked++; }
      await pool.request().input("d", sql.Int, d.DegreeID).input("c", sql.VarChar(100), chain.contractAddress)
        .input("t", sql.VarChar(100), r.txHash).input("b", sql.BigInt, r.blockNumber)
        .query("UPDATE BlockchainRecords SET ContractAddress=@c, TransactionHash=@t, BlockNumber=@b, RegisteredAt=GETDATE() WHERE DegreeID=@d");
      anchored++;
    }
  }
  console.log(`\nDone. Re-registered: ${anchored} (of which re-revoked: ${revoked}), already on chain: ${alreadyThere}, skipped (no key): ${noKey}`);
  console.log("Now restart the backend (npm run dev) so it loads the new contract address.");
  process.exit(0);
})().catch((e) => { console.error("\nResync failed:", e.message); process.exit(1); });
