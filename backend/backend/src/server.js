require("dotenv").config();
const express = require("express");
const cors = require("cors");
const { getPool } = require("./config/db");
const chain = require("./blockchain/chain");

const app = express();
app.use(cors());
app.use(express.json());

app.get("/api/health", async (req, res) => {
  const pool = await getPool();
  await pool.request().query("SELECT 1 AS ok");
  const blockNumber = await chain.provider.getBlockNumber();
  res.json({
    status: "ok", database: "connected",
    blockchain: { connected: true, blockNumber, contract: chain.contractAddress, ...chain.deployment },
    autoProcessRequests: process.env.AUTO_PROCESS_REQUESTS === "true"
  });
});

app.use("/api/auth", require("./routes/auth"));
app.use("/api/notifications", require("./routes/notifications"));
app.use("/api/universities", require("./routes/universities"));
app.use("/api/programs", require("./routes/programs"));
app.use("/api/enrollments", require("./routes/enrollments"));
app.use("/api/transcripts", require("./routes/transcripts"));
app.use("/api/degrees", require("./routes/degrees"));
app.use("/api/students", require("./routes/students"));
app.use("/api/admin", require("./routes/admin"));
app.use("/api/verifier", require("./routes/verifier"));
app.use("/api/hec", require("./routes/hec"));
app.use("/api/verification", require("./routes/verification"));

app.use((req, res) => res.status(404).json({ error: "Route not found" }));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err.name === "MulterError") return res.status(400).json({ error: err.message });
  if (err.number === 2627 || err.number === 2601) return res.status(409).json({ error: "Duplicate record (unique constraint)" });
  if (err.status) return res.status(err.status).json({ error: err.message, ...(err.details || {}) });
  console.error(err);
  res.status(500).json({ error: "Internal server error" });
});

const port = process.env.PORT || 3000;
app.listen(port, () => {
  console.log(`API running on http://localhost:${port}`);
  chain.assertSetup()
    .then((i) => console.log(`Blockchain OK -> ${i.network} (chain ${i.chainId}), contract ${i.contract}\n  HEC wallet: ${i.hecWallet}\n  Issuer wallet: ${i.issuerWallet}`))
    .catch((e) => console.error("\n!! BLOCKCHAIN SETUP PROBLEM:", e.message, "\n"));
});
