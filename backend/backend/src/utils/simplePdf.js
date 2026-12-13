// Tiny dependency-free PDF writer (text only) used for verification reports and audit receipts.
const esc = (s) =>
  String(s).replace(/[^\x20-\x7E]/g, "?").replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");

function buildPdf(title, lines) {
  const wrapped = [];
  for (const l of lines) {
    const s = String(l);
    if (s.length <= 85) wrapped.push(s);
    else for (let i = 0; i < s.length; i += 85) wrapped.push(s.slice(i, i + 85));
  }
  const perPage = 44;
  const pages = [];
  for (let i = 0; i < wrapped.length; i += perPage) pages.push(wrapped.slice(i, i + perPage));
  if (!pages.length) pages.push([""]);

  const objs = [];
  objs[0] = "<< /Type /Catalog /Pages 2 0 R >>";
  objs[1] = `<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(" ")}] /Count ${pages.length} >>`;
  objs[2] = "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>";
  pages.forEach((pl, i) => {
    const content = [
      `BT /F1 16 Tf 50 800 Td (${esc(title)}) Tj ET`,
      "BT /F1 10 Tf 50 775 Td 15 TL",
      ...pl.map((l) => `(${esc(l)}) Tj T*`),
      "ET"
    ].join("\n");
    objs[3 + i * 2] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents ${5 + i * 2} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`;
    objs[4 + i * 2] = `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`;
  });

  let out = "%PDF-1.4\n";
  const offsets = [];
  objs.forEach((o, i) => {
    offsets.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  offsets.forEach((off) => (out += `${String(off).padStart(10, "0")} 00000 n \n`));
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

module.exports = { buildPdf };
