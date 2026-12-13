// Generates FRESH sample PDFs (a degree hash can only be registered once, so run this before every Postman run).
//   node make-sample-pdfs.js
const fs = require("fs");

function makePdf(path, lines) {
  const content = "BT /F1 18 Tf 72 720 Td 24 TL\n" + lines.map((l) => `(${l}) Tj T*`).join("\n") + "\nET";
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"
  ];
  let out = "%PDF-1.4\n";
  const offsets = [];
  objs.forEach((o, i) => { offsets.push(Buffer.byteLength(out)); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  offsets.forEach((o) => (out += `${String(o).padStart(10, "0")} 00000 n \n`));
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  fs.writeFileSync(path, out, "latin1");
}

const run = Date.now().toString(36).toUpperCase();
const students = [["2020-CS-001", "Ali Raza"], ["2020-CS-002", "Sara Khan"], ["2020-CS-003", "Usman Tariq"]];
for (const [reg, name] of students)
  makePdf(`${reg}.pdf`, ["Test University", "Bachelor of Science in Software Engineering", `Awarded to: ${name}`, `Reg no: ${reg}`, `Serial: ${run}-${reg}`]);
makePdf("forged.pdf", ["Test University", "Bachelor of Science in Software Engineering", "Awarded to: Fake Person", `Serial: FORGED-${run}`]);
console.log("Created 2020-CS-001.pdf, 2020-CS-002.pdf, 2020-CS-003.pdf, forged.pdf  (run id " + run + ")");
