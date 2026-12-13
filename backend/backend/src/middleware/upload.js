const multer = require("multer");
const { HttpError } = require("../utils/http");

const pdfOnly = (req, file, cb) =>
  file.mimetype === "application/pdf" ? cb(null, true) : cb(new HttpError(400, "Only PDF files are allowed"));

// single file (10 MB)
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 }, fileFilter: pdfOnly });
// bulk: up to 100 files, 5 MB each
upload.bulk = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 100 }, fileFilter: pdfOnly });

module.exports = upload;
