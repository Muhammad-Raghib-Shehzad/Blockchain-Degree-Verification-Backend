const nodemailer = require("nodemailer");
const { HttpError } = require("./http");

let transporter = null;
if (process.env.SMTP_HOST) {
  const port = Number(process.env.SMTP_PORT || 587);
  transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure: port === 465,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
  });
}

async function sendMail({ to, subject, text }) {
  if (!transporter) {
    // Dev fallback: no SMTP configured -> print to console
    console.log(`\n[DEV MAIL]\nTo: ${to}\nSubject: ${subject}\n${text}\n`);
    return;
  }
  try {
    await transporter.sendMail({ from: process.env.MAIL_FROM || process.env.SMTP_USER, to, subject, text });
  } catch (e) {
    console.error("Mail error:", e.message);
    throw new HttpError(502, "Could not send email. Please try again later.");
  }
}

module.exports = { sendMail };
