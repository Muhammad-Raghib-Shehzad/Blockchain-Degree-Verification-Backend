const jwt = require("jsonwebtoken");
const { HttpError } = require("../utils/http");

function authenticate(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) throw new HttpError(401, "Missing token");
  try {
    req.user = jwt.verify(token, process.env.JWT_SECRET);
    next();
  } catch {
    throw new HttpError(401, "Invalid or expired token");
  }
}

const authorize = (...roles) => (req, res, next) => {
  if (!roles.includes(req.user.role)) throw new HttpError(403, "Forbidden for your role");
  next();
};

module.exports = { authenticate, authorize };
