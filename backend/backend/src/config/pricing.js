const round2 = (n) => Math.round(n * 100) / 100;
const pct = Number(process.env.UNIVERSITY_SHARE_PERCENT || 60);

module.exports = {
  currency: "PKR",
  studentRequestFee: Number(process.env.STUDENT_REQUEST_FEE || 500),
  verifierRequestFee: Number(process.env.VERIFIER_REQUEST_FEE || 300),
  universitySharePercent: pct,
  topUpMin: 100,
  topUpMax: 100000,
  autoProcess: () => process.env.AUTO_PROCESS_REQUESTS === "true",
  round2,
  // Splits a fee between the university and HEC (HEC keeps everything if no university is known)
  split(amount, hasUniversity) {
    const universityShare = hasUniversity ? round2((amount * pct) / 100) : 0;
    return { universityShare, hecShare: round2(amount - universityShare) };
  }
};
