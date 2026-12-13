const router = require("express").Router();
const { HttpError } = require("../utils/http");
const chain = require("../blockchain/chain");

// PUBLIC: chain-only check by SHA-256 of the document (no personal data returned)
router.get("/public/:hash", async (req, res) => {
  if (!/^[0-9a-fA-F]{64}$/.test(req.params.hash)) throw new HttpError(400, "Hash must be 64 hex characters (SHA-256)");
  const r = await chain.verifyDegree(req.params.hash.toLowerCase());
  res.json({
    registered: r.exists, revoked: r.revoked,
    universityId: r.exists ? r.universityId : null,
    issuedAt: r.exists ? new Date(r.issuedAt * 1000).toISOString() : null
  });
});

module.exports = router;
