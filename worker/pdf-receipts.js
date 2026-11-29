// Receipts sent as a PDF attached to the email (29 Nov 2026). An in-store purchase at The North Face (Battersea) came as an
// email that only says "Please find attached the receipts from your recent purchase", with the till receipt as a PDF; many
// UK shops send in-store e-receipts that way. Until now Relay never read attachments, so the card showed nothing useful.
//
// Rules (do not weaken):
//  * Only for an email the reader already takes for a receipt whose details are only in its attachment
//    (receipt-parser.js detailsInAttachment "pdf", no items read). No other email's attachments are ever decoded.
//  * The PDF is already part of the email Relay downloads to read it (an email is read whole up to MAX_EMAIL_BYTES), so
//    nothing more is asked of Gmail or Outlook. At most PDFS_PER_EMAIL PDFs, each at most PDF_MAX_BYTES; pdf-text.js has
//    the reading's own limits, inside the email's own time limit.
//  * The PDF's text goes through the same receipt reader as an email's text, and nothing else: what it can't read is
//    never guessed. A PDF that is only a picture, or can't be read, leaves the receipt as it was, saying so (pdfUnread).
//  * Nothing of the PDF is kept: not the file, not its text. Only what Relay keeps for any receipt, marked
//    readFrom "pdf_attachment".
//  * The AI second reader (ai-runner.js, receipt-reread.js) may read a PDF's text only as it reads an email: with the
//    shopper's personal details hidden first (shared-emails.js hideDetails), never the PDF itself.
import { pdfText } from "./pdf-text.js";
import { attachedPdfs, rawHeaderLines, parseReceiptEmail, readInTime } from "./receipt-parser.js";

export const PDF_MAX_BYTES = 2_000_000;
export const PDFS_PER_EMAIL = 3;

// Whether an email's reading is one whose receipt is only in an attached PDF.
export const onlyInPdf = (r) => Boolean(r && r.ok && r.detailsInAttachment === "pdf" && !(r.items || []).length);

// The text of each PDF attached to an email: [{ text, why }] (why as pdf-text.js gives it, or "too_big").
export function attachedPdfTexts(raw) {
  return attachedPdfs(raw, { most: PDFS_PER_EMAIL, maxBytes: PDF_MAX_BYTES }).map((p) =>
    p.tooBig ? { text: "", why: "too_big" } : pdfText(p.bytes || "", { tick: readInTime }));
}

// An email with the same headers as the one sent, whose only text is the PDF's: so the reader reads it exactly as it reads
// an email from that shop (its sender, date and subject decide the same things they always do).
const DROP_HEADER = /^(?:content-type|content-transfer-encoding|content-disposition|mime-version)\s*:/i;
function utf8Base64(text) {
  const b = new TextEncoder().encode(text);
  let s = "";
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode.apply(null, b.subarray(i, i + 8192));
  return btoa(s).replace(/.{1,76}/g, "$&\r\n");
}
export function emailOfPdfText(raw, text) {
  const kept = [];
  let dropping = false;
  for (const line of rawHeaderLines(raw)) {
    if (/^[ \t]/.test(line)) { if (!dropping) kept.push(line); continue; }
    dropping = DROP_HEADER.test(line);
    if (!dropping) kept.push(line);
  }
  return kept.join("\r\n") + "\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n" + utf8Base64(text);
}

// Reads the PDFs of an email whose receipt is only in its attachment. Returns { receipt, why, text }:
//  * receipt: the reader's reading of the first PDF it could read as this purchase (with a total or items), marked
//    readFrom "pdf_attachment"; null when none could be;
//  * why: null when read; "not_read" when a PDF had text the rules couldn't read as a receipt (the AI may, with details
//    hidden); otherwise why no text came out of any PDF ("no_text" for a PDF that is only pictures, "unreadable",
//    "too_big", "too_much", "encrypted", "cut", "not_pdf", "none" when there is no PDF part to read);
//  * text: the PDF's text when why is "not_read", or of the PDF read, for the AI's copy with details hidden. Never kept.
export function readReceiptPdf(raw, opts = {}) {
  const texts = attachedPdfTexts(raw);
  if (!texts.length) return { receipt: null, why: "none", text: "" };
  let unread = null;
  for (const t of texts) {
    if (!t.text) continue;
    const r = parseReceiptEmail(emailOfPdfText(raw, t.text), opts);
    if (r.ok && ((r.items || []).length || r.totalPence != null)) return { receipt: { ...r, readFrom: "pdf_attachment" }, why: null, text: t.text };
    if (unread == null) unread = t.text;
  }
  if (unread != null) return { receipt: null, why: "not_read", text: unread };
  // (The reason of the first PDF: an image-only receipt says "no_text" even beside a PDF of terms that couldn't be read.)
  const order = ["no_text", "unreadable", "encrypted", "too_big", "too_much", "cut", "not_pdf"];
  const why = texts.map((t) => t.why).sort((a, b) => order.indexOf(a) - order.indexOf(b))[0] || "unreadable";
  return { receipt: null, why, text: "" };
}
