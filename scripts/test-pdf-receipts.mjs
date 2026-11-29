// Offline test: receipts sent as a PDF attached to the email (worker/pdf-receipts.js, worker/pdf-text.js; 29 Nov 2026).
// Every PDF here is made in the test by a tiny PDF writer (scripts/fixtures/pdf-writer.mjs), modelled on a UK in-store
// e-receipt; the shop, its store, the people, the card and everything bought are made up. Real SQLite; Gmail and Anthropic
// are stand-ins.
//  * An email that is a receipt only in its PDF is read from the PDF's text with the same rules: shop, day, items, total,
//    bought in a shop (no UK-law 14 days), a return window only when the receipt prints one. Marked readFrom "pdf_attachment".
//  * Text PDFs, compressed or not, and a font whose codes mean nothing without its ToUnicode CMap; without the CMap, or for
//    a PDF that is only a picture, nothing is guessed and the receipt says why (pdfUnread).
//  * Limits: a hostile PDF (a zip bomb, deep nesting, a huge object count, an endless string) is refused quickly; a PDF over
//    2 MB is never decoded; at most 3 PDFs an email; an email cut short; the email's own time limit is kept.
//  * Only receipts whose details are only in a PDF have their PDFs read; nothing of the PDF is kept.
//  * The AI second reader gets the PDF's text only with personal details hidden, never the PDF; "Send this email to Relay"
//    never gets it. "Read it again" reads the PDF too.
import assert from "node:assert/strict";
import { deflateSync, deflateRawSync } from "node:zlib";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { textReceiptPdf, unicodeReceiptPdf, imageReceiptPdf, bombPdf, buildPdf, contentFor, emailWithPdf } from "./fixtures/pdf-writer.mjs";
import { pdfText, inflate, PDF_LIMITS } from "../worker/pdf-text.js";
import { readReceiptPdf, emailOfPdfText, PDF_MAX_BYTES } from "../worker/pdf-receipts.js";
import { classifyEmail, estimateReturnBy, CONSENT_VERSION, sealToken, PARSER_VERSION } from "../worker/gmail.js";
import { withReadLimit, ReadTooLong } from "../worker/receipt-parser.js";
import { sharedCopy } from "../worker/shared-emails.js";
import { runAiReads } from "../worker/ai-runner.js";
import { handleAuthRoute } from "../worker/auth.js";

assert.equal(PARSER_VERSION, 65, "a new reader: every mailbox is read again, so receipts already in a PDF are read from it");

// ---- The made-up receipts ----------------------------------------------------------------------------------------------------
const L = (y, ...cols) => [y, ...cols];
const head = [L(570, [60, "RIDGELINE OUTDOOR"]), L(558, [50, "Battersea Power Station"]), L(546, [52, "Unit 4, Riverside Walk"]), L(534, [70, "London SW11 8ZZ"]),
  L(520, [10, "VAT No: GB 123 4567 89"]), L(508, [10, "Date: 21/11/2026"], [130, "Time: 14:32"]), L(496, [10, "Store: 0412"], [80, "Till: 2"], [130, "Trans: 58213"]),
  L(484, [10, "Served by: Sam"])];
const goods = [L(466, [10, "Summit Fleece Jacket M"], [180, "£85.00"]), L(454, [10, "Trail Socks 2 Pack"], [180, "£14.00"]), L(442, [10, "Merino Beanie"], [180, "£22.00"]),
  L(424, [10, "Subtotal"], [175, "£121.00"]), L(412, [10, "TOTAL"], [175, "£121.00"]), L(400, [10, "Visa Contactless ************4417"], [175, "£121.00"])];
const thanks = [L(350, [40, "Thank you for shopping with us"])];
const policy = [L(380, [10, "Unworn items can be returned within 28 days of purchase."])];
const RECEIPT = [...head, ...goods, ...thanks];
const RECEIPT_WITH_POLICY = [...head, ...goods, ...policy, ...thanks];
const SHOP = "Ridgeline Outdoor <ereceipts@ridgeline-outdoor.example>";
const BODY = "Please find attached the receipts from your recent purchase";
const mail = (pdfs, o = {}) => emailWithPdf({ from: SHOP, subject: "Your receipt from Ridgeline Outdoor", date: "Sat, 21 Nov 2026 14:35:00 +0000", body: BODY, pdfs, ...o });
const read = (raw, ref = { gmailId: "pdf00001" }) => classifyEmail(raw, ref).details;
const ITEMS = [["Summit Fleece Jacket M", 8500], ["Trail Socks 2 Pack", 1400], ["Merino Beanie", 2200]];
const itemsOf = (d) => (d.items || []).map((i) => [i.name, i.pricePence]);

// ---- 1. Inflate: the same bytes as zlib, every kind of block ----------------------------------------------------------------
{
  const samples = [Buffer.alloc(0), Buffer.from("BT /F1 9 Tf (Hello) Tj ET\n".repeat(200)), randomBytes(70000), Buffer.concat([randomBytes(3000), Buffer.alloc(50000, 65), randomBytes(3000)])];
  for (const s of samples) for (const level of [0, 1, 6, 9]) {
    assert.deepEqual(Buffer.from(inflate(deflateSync(s, { level }), 1e7)), s, "zlib level " + level + ", " + s.length + " bytes");
    assert.deepEqual(Buffer.from(inflate(deflateRawSync(s, { level }), 1e7)), s, "raw deflate level " + level);
  }
  assert.throws(() => inflate(deflateSync(Buffer.alloc(200000)), 100000), /pdf_too_much/, "never past its limit");
  const cut = deflateSync(Buffer.from("Total £121.00 ".repeat(500)));
  assert.ok(inflate(cut.subarray(0, cut.length >> 1), 1e6).length > 0, "a stream cut short gives what came before the cut");
  assert.throws(() => inflate(Buffer.from([0x78, 0x9c, 0xff, 0xff, 0xff, 0xff]), 1e6), "a broken stream is an error, never a hang");
  console.log("ok - inflate matches zlib (stored, fixed and dynamic blocks) and stops at its limit");
}

// ---- 2. The text of a till receipt PDF -------------------------------------------------------------------------------------
{
  for (const flate of [true, false]) {
    const t = pdfText(textReceiptPdf(RECEIPT, { flate }));
    assert.equal(t.why, null);
    assert.match(t.text, /^RIDGELINE OUTDOOR\nBattersea Power Station\n/, "lines top to bottom");
    assert.match(t.text, /\nSummit Fleece Jacket M {3}£85\.00\n/, "columns kept apart, and WinAnsi's pound sign");
    assert.match(t.text, /\nStore: 0412 {3}Till: 2 {3}Trans: 58213\n/);
  }
  const u = pdfText(unicodeReceiptPdf(RECEIPT));
  assert.equal(u.why, null, "a two-byte font read through its ToUnicode CMap (bfchar and bfrange)");
  assert.equal(u.text, pdfText(textReceiptPdf(RECEIPT)).text, "the same words as the plain font");
  const noMap = pdfText(unicodeReceiptPdf(RECEIPT, { withCmap: false }));
  assert.deepEqual([noMap.why, noMap.text], ["unreadable", ""], "glyph numbers with no way back to letters: nothing guessed");
  assert.deepEqual([pdfText(imageReceiptPdf()).why, pdfText(imageReceiptPdf()).text], ["no_text", ""], "a PDF that is only a picture has no text");
  // TJ with kerning and a word gap, ' and ", Td/TD/T*, a form XObject, octal escapes, an inline image skipped.
  const page = ["BT /F1 10 Tf 14 TL 20 500 Td [(Mer) 30 (ino) -300 (Bea) 10 (nie)] TJ", "T* (Gift Bag \\243 0.50) Tj", "(Card ending 4417) '", "0 0 (Returns accepted) \" ET",
    "BI /W 2 /H 2 /CS /G /BPC 8 ID \x00\x01EI(not text) Tj\x02\x03 EI", "q 1 0 0 1 0 -100 cm /Fm1 Do Q"].join("\n");
  const form = "BT /F1 10 Tf 20 500 Td (Inside a form) Tj ET";
  const pdf = buildPdf(["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> /XObject << /Fm1 6 0 R >> >> /Contents 4 0 R >>",
    { dict: "<< /Filter /FlateDecode >>", data: deflateSync(Buffer.from(page, "latin1")) }, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding << /Differences [65 /sterling] >> >>",
    { dict: "<< /Type /XObject /Subtype /Form /BBox [0 0 200 200] /Resources << /Font << /F1 5 0 R >> >> >>", data: Buffer.from(form, "latin1") }]);
  assert.equal(pdfText(pdf).text, "Merino Beanie\nGift Bag £ 0.50\nCard ending 4417\nReturns accepted\nInside a form");
  console.log("ok - a till receipt's lines and columns, from plain, compressed and ToUnicode fonts; pictures and fonts without letters give nothing");
}

// ---- 3. Read as the receipt, by the same rules -----------------------------------------------------------------------------
{
  for (const [name, pdf] of [["compressed", textReceiptPdf(RECEIPT)], ["plain", textReceiptPdf(RECEIPT, { flate: false })], ["ToUnicode font", unicodeReceiptPdf(RECEIPT)]]) {
    const d = read(mail(pdf));
    assert.equal(d.kind, "receipt", name);
    assert.equal(d.readFrom, "pdf_attachment", name + ": marked as read from the PDF");
    assert.deepEqual([d.retailer.name, d.retailer.domain, d.orderDate, d.totalPence, d.currency], ["Ridgeline Outdoor", "ridgeline-outdoor.example", "2026-11-21", 12100, "GBP"], name);
    assert.deepEqual(itemsOf(d), ITEMS, name);
    assert.equal(d.itemsCheck.complete, true, name + ": the items come to the total");
    assert.equal(d.inStore, true, name + ": a till receipt is bought in a shop");
    assert.equal(d.detailsInAttachment, undefined); assert.equal(d.pdfUnread, undefined);
    // Nothing of the PDF is kept beyond what any receipt keeps: not the store's address, the card, the till or the PDF.
    const kept = JSON.stringify(d);
    for (const s of ["Riverside", "SW11", "4417", "Trans", "58213", "%PDF", "Served by", "VAT No"]) assert.ok(!kept.includes(s), name + ": " + s + " not kept");
  }
  // Bought in a shop: no UK-law 14 days; a window only when the receipt prints one.
  const none = read(mail(textReceiptPdf(RECEIPT)));
  assert.equal(estimateReturnBy(none, "2026-11-22"), null, "a till receipt that states no return window gets none made up");
  const stated = read(mail(textReceiptPdf(RECEIPT_WITH_POLICY)));
  assert.deepEqual([stated.returns.windowDays, stated.returns.deadline], [28, "2026-12-19"], "the receipt's own 28 days, from the day bought");
  assert.equal(none.returns && none.returns.deadline, null, "and none without it");
  // Outlook gives the same email as sent (MIME): read the same.
  assert.deepEqual(itemsOf(read(mail(textReceiptPdf(RECEIPT)), { outlookId: "AAMkAGI2TQ-outlook-0001" })), ITEMS);
  // The PDF's email keeps the shop's headers, and only the PDF's text.
  const own = emailOfPdfText(mail(textReceiptPdf(RECEIPT)), "Hello £1");
  assert.match(own, /^From: Ridgeline Outdoor <ereceipts@ridgeline-outdoor\.example>\r\n/); assert.ok(!/multipart|application\/pdf/i.test(own));
  console.log("ok - the PDF read as the receipt: shop, day, items, total, bought in a shop, a return window only when printed");
}

// ---- 4. What couldn't be read says so, and nothing is guessed ---------------------------------------------------------------
{
  const unread = (pdfs, o) => { const d = read(mail(pdfs, o)); assert.equal(d.kind, "receipt"); assert.deepEqual([d.items, d.totalPence, d.detailsInAttachment, d.readFrom], [[], null, "pdf", undefined]); return d.pdfUnread; };
  assert.equal(unread(imageReceiptPdf()), "no_text", "a picture of the receipt");
  assert.equal(unread(unicodeReceiptPdf(RECEIPT, { withCmap: false })), "unreadable");
  assert.equal(unread(bombPdf(64)), "too_much", "a zip bomb");
  assert.equal(unread(textReceiptPdf(RECEIPT, { flate: false }).subarray(0, 900)), "cut", "an email cut short mid-PDF");
  assert.equal(unread(Buffer.from("%PDF-1.4\n1 0 obj << >> endobj\ntrailer << /Encrypt 2 0 R >>\n%%EOF\n")), "encrypted");
  // Text, but not a receipt the rules can read: kept for the AI (with details hidden), never guessed by the rules.
  assert.equal(unread(textReceiptPdf([L(560, [10, "Thank you for visiting"]), L(540, [10, "Customer: Jess Private"]), L(520, [10, "Our terms of sale apply"])])), "not_read");
  // Over 2 MB: never decoded.
  const big = Buffer.concat([textReceiptPdf(RECEIPT, { flate: false }), Buffer.alloc(PDF_MAX_BYTES, 32)]);
  assert.equal(unread(big), "too_big");
  // Three PDFs at most: a readable fourth is never reached.
  assert.equal(unread([imageReceiptPdf(), imageReceiptPdf(), imageReceiptPdf(), textReceiptPdf(RECEIPT)]), "no_text");
  assert.deepEqual(itemsOf(read(mail([imageReceiptPdf(), textReceiptPdf(RECEIPT)]))), ITEMS, "the receipt among the PDFs is found");
  console.log("ok - a picture, an unreadable font, a bomb, a cut, an encrypted PDF, too big or a fourth PDF: said plainly, nothing guessed");
}

// ---- 5. Hostile PDFs are refused quickly ------------------------------------------------------------------------------------
{
  const quick = (label, buf, why) => { const t0 = Date.now(); const r = pdfText(buf); const ms = Date.now() - t0; assert.equal(r.why, why, label); assert.ok(ms < PDF_LIMITS.maxMs + 1500, label + " took " + ms + "ms"); };
  quick("a zip bomb", bombPdf(64), "too_much");
  // Many small bombs: each under its own limit, too much together.
  const many = Array.from({ length: 12 }, (_, i) => ({ dict: "<< /Filter /FlateDecode >>", data: deflateSync(Buffer.alloc(900000, 32)) }));
  quick("bombs together", buildPdf(["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /Contents [" + many.map((_, i) => (i + 4) + " 0 R").join(" ") + "] >>", ...many]), "too_much");
  quick("deep nesting", buildPdf(["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>",
    { dict: "<< >>", data: Buffer.from("[".repeat(100000)) }]), "too_much");
  quick("too many objects", buildPdf(Array.from({ length: PDF_LIMITS.maxObjects + 10 }, () => "<< >>")), "too_much");
  quick("an endless string and operators", buildPdf(["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>",
    { dict: "<< /Filter /FlateDecode >>", data: deflateSync(Buffer.from("q Q ".repeat(250000) + "(" + "x".repeat(100000))) }]), "too_much");
  quick("pages that hold each other", buildPdf(["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [2 0 R 3 0 R] /Count 1 >>", "<< /Type /Pages /Kids [2 0 R 3 0 R] >>"]), "unreadable");
  quick("a form that shows itself", buildPdf(["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /Resources << /XObject << /X 4 0 R >> >> /Contents 4 0 R >>", { dict: "<< /Subtype /Form /Resources << /XObject << /X 4 0 R >> >> >>", data: Buffer.from("/X Do /X Do /X Do") }]), "no_text");
  quick("garbage", randomBytes(200000), "not_pdf");
  // The email's own time limit is kept: a reading past it stops the email, as any slow email does.
  assert.throws(() => withReadLimit(-1, () => readReceiptPdf(mail(textReceiptPdf(RECEIPT)))), (e) => e instanceof ReadTooLong);
  console.log("ok - bombs, nesting, object floods, endless strings, loops and garbage are refused quickly; the email's time limit holds");
}

// ---- 6. Only receipts only in a PDF have their PDFs read ----------------------------------------------------------------------
{
  // A newsletter with a PDF attached: not a receipt, the PDF never read (a bomb would show as pdfUnread if it were).
  const news = emailWithPdf({ from: SHOP, subject: "Our winter brochure", date: "Sat, 21 Nov 2026 14:35:00 +0000", body: "Our new winter brochure is here. Have a look at the PDF.", pdfs: textReceiptPdf(RECEIPT) });
  assert.equal(read(news).kind, "not_receipt", "the PDF of a newsletter is never read as a receipt");
  // A receipt whose email lists the order: the email is read, the attached PDF (an invoice copy) is not.
  const listed = emailWithPdf({ from: SHOP, subject: "Your Ridgeline Outdoor order 40021", date: "Sat, 21 Nov 2026 14:35:00 +0000",
    body: "Thanks for your order 40021.\n\nRain Shell Jacket   £95.00\n\nTotal   £95.00\n\nYour invoice is attached.", pdfs: bombPdf(8) });
  const d = read(listed);
  assert.deepEqual([d.kind, d.totalPence, d.readFrom, d.pdfUnread], ["receipt", 9500, undefined, undefined]);
  console.log("ok - only an email that is a receipt only in its PDF has its PDF read");
}

// ---- 7. Personal details hidden before the AI; "Send this email to Relay" never gets the PDF ------------------------------
{
  const lines = [L(560, [10, "RIDGELINE OUTDOOR"]), L(548, [10, "Customer: Jess Private"]), L(536, [10, "Delivery address"]), L(524, [10, "12 High Street"]), L(512, [10, "London"]),
    L(500, [10, "SW1A 1AA"]), L(480, [10, "Card 4929 1234 5678 9012"]), L(460, [10, "Ring 07700 900123 or help@ridgeline-outdoor.example"]), L(440, [10, "Our terms of sale apply"])];
  const raw = mail(textReceiptPdf(lines));
  const text = readReceiptPdf(raw).text;
  assert.match(text, /Jess Private/, "the PDF's own text has the details");
  const copy = sharedCopy(raw, ["Jess", "Private"], { attachedText: text });
  assert.match(copy.text, /The receipt attached as a PDF:/);
  for (const s of ["Jess", "Private", "12 High Street", "SW1A 1AA", "4929 1234 5678 9012", "07700 900123", "help@ridgeline"]) assert.ok(!copy.text.includes(s), s + " hidden");
  assert.match(copy.text, /Our terms of sale apply/);
  assert.ok(!sharedCopy(raw, ["Jess"]).text.includes("RIDGELINE OUTDOOR"), "the copy sent to Relay's team has the email's text only");
  console.log("ok - the PDF's text is hidden like an email's before the AI; the copy for Relay's team never has it");
}

// ---- 8. Through the real server: the AI second reader and "Read it again" -------------------------------------------------
{
  const sqlite = new DatabaseSync(":memory:");
  for (const f of readdirSync("worker/migrations").filter((f) => f.endsWith(".sql")).sort()) sqlite.exec(readFileSync("worker/migrations/" + f, "utf8"));
  const stmt = (sql, args = []) => ({ bind: (...a) => stmt(sql, a), async run() { const r = sqlite.prepare(sql).run(...args); return { meta: { changes: r.changes } }; },
    async first() { return sqlite.prepare(sql).get(...args) ?? null; }, async all() { return { results: sqlite.prepare(sql).all(...args) }; }, _exec() { sqlite.prepare(sql).run(...args); } });
  const db = { prepare: (sql) => stmt(sql), async batch(list) { sqlite.exec("BEGIN"); try { list.forEach((s) => s._exec()); sqlite.exec("COMMIT"); } catch (e) { sqlite.exec("ROLLBACK"); throw e; } return []; } };
  // (Test secrets made here, never kept: scripts/check-secrets.mjs.)
  const env = { RELAY_DB: db, AUTH_SECRET: randomBytes(24).toString("hex"), RESEND_API_KEY: "fake-" + randomBytes(4).toString("hex"), GOOGLE_CLIENT_ID: "client-id.apps.test", GOOGLE_CLIENT_SECRET: "test-" + randomBytes(6).toString("hex") };
  const gmail = {}, aiCalls = [];
  let emails = [];
  const fetchImpl = async (url, init = {}) => {
    url = String(url);
    if (url.startsWith("https://api.resend.com/emails")) { emails.push(JSON.parse(init.body)); return new Response("{}"); }
    if (url === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "access-gmail" });
    const g = /^https:\/\/gmail\.googleapis\.com\/gmail\/v1\/users\/me\/messages\/([A-Za-z0-9]+)\?format=raw$/.exec(url);
    if (g) return gmail[g[1]] ? Response.json({ raw: Buffer.from(gmail[g[1]]).toString("base64url") }) : new Response("{}", { status: 404 });
    if (url === "https://api.anthropic.com/v1/messages") {
      aiCalls.push(JSON.parse(init.body));
      return Response.json({ content: [{ type: "text", text: JSON.stringify({ isPurchase: true, shop: "Ridgeline Outdoor", orderRef: null, orderDate: "2026-11-21", currency: "GBP", totalPence: 4000, items: [{ name: "Hiking Map", qty: 1, pricePence: 4000 }] }) }] });
    }
    return new Response("{}", { status: 404 });
  };
  const clock = Date.UTC(2026, 10, 22, 9);
  const call = (path, { method = "GET", body, token, ip = "1.1.1.1", e = env } = {}) =>
    handleAuthRoute(new Request("https://w.test" + path, { method, headers: { "content-type": "application/json", "cf-connecting-ip": ip, ...(token ? { authorization: "Bearer " + token } : {}) },
      body: body ? JSON.stringify(body) : undefined }), e, new URL("https://w.test" + path), {}, { now: clock, fetchImpl });
  emails = [];
  await call("/relay/auth/request", { method: "POST", body: { email: "jess.private@example.com" }, ip: "5.5.5.1" });
  const jess = (await (await call("/relay/auth/verify", { method: "POST", body: { token: /#signin=([A-Za-z0-9_-]{43})/.exec(emails[0].text)[1] } })).json()).sessionToken;
  const J = sqlite.prepare("SELECT id FROM shoppers WHERE email = ?").get("jess.private@example.com").id;
  assert.equal((await call("/relay/my/consent", { method: "POST", token: jess, body: { version: CONSENT_VERSION } })).status, 200);
  await call("/relay/my/receipts", { token: jess });
  await call("/relay/my/profile", { method: "POST", token: jess, body: { name: "Jess Private" } });
  const s = await sealToken(env, "refresh-" + J);
  sqlite.prepare("INSERT INTO gmail_connections (shopper_id, google_email, token_iv, token_data, connected_at) VALUES (?,?,?,?,?)").run(J, "jess.private@example.com", s.iv, s.data, clock);
  let n = 0;
  const add = (gid, raw) => {
    gmail[gid] = raw;
    const id = "00000000-0000-4000-8000-" + String(++n).padStart(12, "0");
    sqlite.prepare("INSERT INTO captured_receipts (id, shopper_id, message_ref, status, details, created_at) VALUES (?,?,?,?,?,?)").run(id, J, "m" + n, "pending", JSON.stringify(read(raw, { gmailId: gid })), clock - n * 1000);
    return id;
  };
  // One whose PDF has text the rules can't read (with Jess's details in it), one that is only a picture.
  const priv = [L(560, [10, "RIDGELINE OUTDOOR"]), L(548, [10, "Customer: Jess Private"]), L(536, [10, "Delivery address"]), L(524, [10, "12 High Street"]), L(512, [10, "London"]),
    L(500, [10, "SW1A 1AA"]), L(480, [10, "Card 4929 1234 5678 9012"]), L(460, [10, "Hiking Map, the full list is on our website"])];
  const notRead = add("pdfnotread1", mail(textReceiptPdf(priv)));
  add("pdfpicture1", mail(imageReceiptPdf()));
  const env2 = { ...env, ANTHROPIC_API_KEY: "test-" + randomBytes(6).toString("hex") };
  const ran = await runAiReads(env2, clock, fetchImpl);
  assert.equal(ran.read, 2, "both unsure receipts go to the AI, as any unsure receipt does");
  const sent = aiCalls.map((b) => b.messages[0].content);
  const withPdf = sent.filter((c) => c.includes("The receipt attached as a PDF:"));
  assert.equal(withPdf.length, 1, "only the receipt with text in its PDF has it sent; a picture is never sent");
  assert.match(withPdf[0], /Hiking Map/);
  for (const c of sent) {
    for (const x of ["Jess", "12 High Street", "SW1A 1AA", "4929 1234 5678 9012", "%PDF", "JVBERi0"]) assert.ok(!c.includes(x), x + " never sent to the AI");
  }
  const list = (await (await call("/relay/my/receipts?all=1", { token: jess })).json()).receipts;
  const card = list.find((r) => r.id === notRead);
  assert.deepEqual([card.totalPence, card.pdfUnread, card.needsShopperConfirmation], [4000, "not_read", true], "the AI's reading fills the gap, marked for the shopper to check, as for any email");
  // "Read it again" reads the PDF too: a receipt kept from before this reader (read as the email alone) is read from its PDF.
  const old = add("pdfreread01", mail(textReceiptPdf(RECEIPT)));
  sqlite.prepare("UPDATE captured_receipts SET details = ? WHERE id = ?").run(JSON.stringify({ kind: "receipt", gmailId: "pdfreread01", retailer: { name: "Ridgeline Outdoor", domain: "ridgeline-outdoor.example" },
    currency: "GBP", totalPence: null, items: [], detailsInAttachment: "pdf", itemsCheck: { complete: false, inAttachment: "pdf" }, parserVersion: 64 }), old);
  const rr = await call("/relay/my/receipts/" + old + "/reread", { method: "POST", token: jess });
  const body = await rr.json();
  assert.equal(rr.status, 200, JSON.stringify(body));
  assert.deepEqual([body.complete, body.via, body.totalPence, body.items.map((i) => [i.name, i.pricePence])], [true, "rules", 12100, ITEMS]);
  const after = JSON.parse(sqlite.prepare("SELECT details FROM captured_receipts WHERE id = ?").get(old).details);
  assert.deepEqual([after.readFrom, after.detailsInAttachment, after.itemsFrom], ["pdf_attachment", undefined, "rules"]);
  console.log("ok - the AI gets the PDF's text only with details hidden, never the PDF or a picture; Read it again reads the PDF");
}
