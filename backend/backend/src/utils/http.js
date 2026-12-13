class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

function need(obj, fields) {
  const missing = fields.filter((f) => obj?.[f] === undefined || obj[f] === "");
  if (missing.length) throw new HttpError(400, `Missing fields: ${missing.join(", ")}`);
}

function assertStrongPassword(pw) {
  if (typeof pw !== "string" || pw.length < 8 || !/[A-Za-z]/.test(pw) || !/\d/.test(pw))
    throw new HttpError(400, "Password must be at least 8 characters and contain a letter and a number");
}

module.exports = { HttpError, need, assertStrongPassword };
