// A tiny PDF writer for Relay's tests (scripts/test-pdf-receipts.mjs): made-up receipts as real PDF files, built in the
// test itself so no receipt file is ever kept in the repository. Text-based pages (FlateDecode or not), a font with a
// ToUnicode CMap and two-byte codes, a page that is only a picture, and hostile shapes.
import { deflateSync } from "node:zlib";

const bin = (s) => Buffer.from(s, "latin1");
// Builds a PDF from objects: each is a string (the object's body) or { dict, data } for a stream (data: Buffer).
export function buildPdf(objects, { rootNum = 1, encrypt = false } = {}) {
  const parts = [bin("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")];
  let at = parts[0].length;
  const offsets = [];
  objects.forEach((o, i) => {
    offsets.push(at);
    const head = bin((i + 1) + " 0 obj\n");
    let body;
    if (typeof o === "string") body = Buffer.concat([head, bin(o + "\nendobj\n")]);
    else body = Buffer.concat([head, bin(o.dict.replace(/>>\s*$/, "/Length " + o.data.length + " >>") + "\nstream\n"), o.data, bin("\nendstream\nendobj\n")]);
    parts.push(body); at += body.length;
  });
  const xref = ["xref", "0 " + (objects.length + 1), "0000000000 65535 f "].concat(offsets.map((n) => String(n).padStart(10, "0") + " 00000 n ")).join("\n");
  parts.push(bin(xref + "\ntrailer\n<< /Size " + (objects.length + 1) + " /Root " + rootNum + " 0 R" + (encrypt ? " /Encrypt 99 0 R" : "") + " >>\nstartxref\n" + at + "\n%%EOF\n"));
  return Buffer.concat(parts);
}
const esc = (t) => t.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
// A page's content: each line is [y, [x, text], [x, text]…] in points, shown in font F1 at the size given.
export function contentFor(lines, { size = 9, hex = null } = {}) {
  const ops = ["BT", "/F1 " + size + " Tf"];
  for (const [y, ...cols] of lines) for (const [x, text] of cols) {
    ops.push("1 0 0 1 " + x + " " + y + " Tm");
    ops.push(hex ? "<" + hex(text) + "> Tj" : "(" + esc(text) + ") Tj");
  }
  ops.push("ET");
  return ops.join("\n");
}
// A one-page text receipt in Helvetica (WinAnsi: "£" is byte 0xA3). flate: compress the page.
export function textReceiptPdf(lines, { flate = true, size = 9 } = {}) {
  const content = bin(contentFor(lines, { size }));
  return buildPdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 227 600] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    flate ? { dict: "<< /Filter /FlateDecode >>", data: deflateSync(content) } : { dict: "<< >>", data: content },
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"
  ]);
}
// The same, with a Type0 font whose codes are two bytes that mean nothing without its ToUnicode CMap (glyph ids, as an
// embedded subset font writes them).
export function unicodeReceiptPdf(lines, { withCmap = true } = {}) {
  const chars = [...new Set(lines.flatMap(([, ...cols]) => cols.flatMap(([, t]) => [...t])))];
  const gid = new Map(chars.map((c, i) => [c, i + 3]));
  const hex = (t) => [...t].map((c) => gid.get(c).toString(16).padStart(4, "0")).join("");
  const cmap = ["/CIDInit /ProcSet findresource begin", "12 dict begin", "begincmap", "/CMapName /Relay-Test def", "1 begincodespacerange", "<0000> <FFFF>", "endcodespacerange"];
  // Half as single codes, the rest as a range where they run on (bfchar and bfrange both used).
  const entries = chars.map((c) => [gid.get(c), c]);
  const singles = entries.filter((e, i) => i % 2 === 0), ranged = entries.filter((e, i) => i % 2 === 1);
  cmap.push(singles.length + " beginbfchar", ...singles.map(([g, c]) => "<" + g.toString(16).padStart(4, "0") + "> <" + c.codePointAt(0).toString(16).padStart(4, "0") + ">"), "endbfchar");
  cmap.push(ranged.length + " beginbfrange", ...ranged.map(([g, c]) => "<" + g.toString(16).padStart(4, "0") + "> <" + g.toString(16).padStart(4, "0") + "> <" + c.codePointAt(0).toString(16).padStart(4, "0") + ">"), "endbfrange");
  cmap.push("endcmap", "CMapName currentdict /CMap defineresource pop", "end", "end");
  const content = bin(contentFor(lines, { hex }));
  return buildPdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 227 600] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    { dict: "<< /Filter /FlateDecode >>", data: deflateSync(content) },
    "<< /Type /Font /Subtype /Type0 /BaseFont /ABCDEF+RelaySans /Encoding /Identity-H /DescendantFonts [6 0 R]" + (withCmap ? " /ToUnicode 7 0 R" : "") + " >>",
    "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /ABCDEF+RelaySans /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /DW 556 >>",
    { dict: "<< /Filter /FlateDecode >>", data: deflateSync(bin(cmap.join("\n"))) }
  ]);
}
// A page that is only a photo of the till receipt (a made-up grey picture): no text at all.
export function imageReceiptPdf() {
  const w = 40, h = 80, pixels = Buffer.alloc(w * h, 0xc8);
  return buildPdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 227 600] /Resources << /XObject << /Im1 5 0 R >> >> /Contents 4 0 R >>",
    { dict: "<< >>", data: bin("q 227 0 0 600 0 0 cm /Im1 Do Q") },
    { dict: "<< /Type /XObject /Subtype /Image /Width " + w + " /Height " + h + " /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode >>", data: deflateSync(pixels) }
  ]);
}
// A hostile PDF: its page's contents are a few KB that inflate to many MB (a "zip bomb").
export function bombPdf(mb = 64) {
  const content = Buffer.alloc(mb * 1024 * 1024, 0x20);
  return buildPdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 227 600] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    { dict: "<< /Filter /FlateDecode >>", data: deflateSync(content, { level: 9 }) },
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"
  ]);
}
// An email with a PDF attached (base64, as shops send it), and a short text part.
export function emailWithPdf({ from, to = "Alex Example <alex.example@mail.example>", subject, date, body, pdfs, name = "receipt.pdf" }) {
  const b = "relay-test-boundary-7f3a";
  const parts = ["From: " + from, "To: " + to, "Subject: " + subject, "Date: " + date, "Message-ID: <test-" + subject.length + "@mail.example>", "MIME-Version: 1.0",
    "Content-Type: multipart/mixed; boundary=\"" + b + "\"", "", "--" + b, "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: 7bit", "", body, ""];
  (Array.isArray(pdfs) ? pdfs : [pdfs]).forEach((pdf, i) => {
    parts.push("--" + b, "Content-Type: application/pdf; name=\"" + (i ? i + "-" : "") + name + "\"", "Content-Disposition: attachment; filename=\"" + (i ? i + "-" : "") + name + "\"",
      "Content-Transfer-Encoding: base64", "", pdf.toString("base64").replace(/.{1,76}/g, "$&\n").trim(), "");
  });
  parts.push("--" + b + "--", "");
  return parts.join("\r\n");
}
