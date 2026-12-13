const { HttpError } = require("../utils/http");
const { newRef } = require("../utils/ref");

const METHODS = ["Card", "BankTransfer", "MobileWallet"];

// MOCK payment gateway - always succeeds. Replace the body of charge() with a real
// provider (JazzCash / Easypaisa / Stripe / bank API) and keep the same return shape.
async function charge({ amount, method, purpose }) {
  if (!METHODS.includes(method)) throw new HttpError(400, `Payment method must be one of: ${METHODS.join(", ")}`);
  if (!(Number(amount) > 0)) throw new HttpError(400, "Amount must be greater than zero");
  return { ok: true, reference: newRef("PAY"), method, amount: Number(amount), purpose };
}

module.exports = { charge, METHODS };
