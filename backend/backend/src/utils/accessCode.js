const crypto = require("crypto");
const { ethers } = require("ethers");

// Student access code, shown as 0000-0000-0000 (12 digits); only the digits are hashed/stored
function generateAccessCode() {
  const digits = String(crypto.randomInt(0, 1_000_000_000_000)).padStart(12, "0");
  return { digits, display: `${digits.slice(0, 4)}-${digits.slice(4, 8)}-${digits.slice(8)}` };
}

const normalizeAccessCode = (v) => String(v ?? "").replace(/\D/g, "");

// 13 digits -> 12345-1234567-1, otherwise null
function normalizeCnic(v) {
  const d = String(v ?? "").replace(/\D/g, "");
  return d.length === 13 ? `${d.slice(0, 5)}-${d.slice(5, 12)}-${d.slice(12)}` : null;
}

// Deterministic identifier shown as the student's "wallet address" on the Students screen.
// It is derived from public data and has no private key - it identifies the student on the registry.
function deriveChainAddress(...parts) {
  const h = ethers.keccak256(ethers.toUtf8Bytes(parts.join("|")));
  return ethers.getAddress("0x" + h.slice(-40));
}

module.exports = { generateAccessCode, normalizeAccessCode, normalizeCnic, deriveChainAddress };
