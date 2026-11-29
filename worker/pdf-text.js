// The words on a receipt sent as a PDF (29 Nov 2026). Many UK shops email an in-store purchase as a PDF attached to an
// email that only says "Please find attached the receipts from your recent purchase" (The North Face, Battersea, on
// Connor's phone). pdf-receipts.js reads those PDFs with this, and the text goes through the same receipt reader as an
// email's text. No library: a small reader of the parts of a PDF that hold its words, written to be safe with a PDF made to
// hurt it.
//
// What it reads:
//  * the PDF's objects as written in the file (and objects kept inside object streams), its pages in order;
//  * page contents compressed with FlateDecode (its own inflate below, so it is synchronous and can stop the moment a
//    stream gives more than allowed), ASCIIHex and ASCII85;
//  * text shown with Tj, TJ, ' and ", placed with Td, TD, Tm, T*, TL, cm, q/Q, in form XObjects too, put back into lines
//    from where each piece sits on the page (columns kept apart by spaces, the way a till receipt prints them);
//  * simple fonts (WinAnsi, Differences with glyph names) and ToUnicode CMaps (bfchar, bfrange), one- and two-byte codes.
// What it doesn't: a PDF that is only pictures (a scan, a photo), an encrypted one, fonts with no way back to letters, or
// any filter but those three. Those come back with a reason (why) and no text, and the app says plainly that it couldn't
// read the PDF. Text whose letters can't be worked out is never guessed: a page with too many unknown characters gives none.
//
// Limits (a hostile PDF can't stall reading): the PDF's size, how many objects, pages, form XObjects, operators and
// characters, how much any stream may grow when decompressed (on its own, against its compressed size, and in all), how
// deep anything nests, and a time limit as well as the email's own (opts.tick). Past any of them the PDF is not read.
export const PDF_LIMITS = Object.freeze({
  maxBytes: 2_000_000, maxObjects: 5000, maxPages: 20, maxForms: 50, maxOps: 400_000, maxChars: 60_000,
  maxStreamOut: 1_000_000, maxTotalOut: 4_000_000, maxRatio: 100, ratioFloor: 64 * 1024, maxDepth: 32, maxMs: 2000,
  maxCmapEntries: 20_000
});

class TooMuch extends Error { constructor(what) { super("pdf_too_much:" + what); this.name = "PdfTooMuch"; } }
class Unreadable extends Error { constructor(what) { super("pdf_unreadable:" + what); this.name = "PdfUnreadable"; } }

// ---- Inflate (RFC 1951), synchronous, never past maxOut ----------------------------------------------------------------
const LBASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DBASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DEXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
function huffman(lengths, n) {
  const count = new Uint16Array(16), symbol = new Uint16Array(n), offs = new Uint16Array(16);
  for (let i = 0; i < n; i++) count[lengths[i]]++;
  let left = 1;
  for (let len = 1; len < 16; len++) { left <<= 1; left -= count[len]; if (left < 0) throw new Unreadable("huffman"); }
  for (let len = 1; len < 15; len++) offs[len + 1] = offs[len] + count[len];
  for (let i = 0; i < n; i++) if (lengths[i]) symbol[offs[lengths[i]]++] = i;
  return { count, symbol };
}
let FIXED = null;
function fixedTables() {
  if (FIXED) return FIXED;
  const l = new Uint8Array(288);
  for (let i = 0; i < 288; i++) l[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
  const d = new Uint8Array(30).fill(5);
  return (FIXED = { lit: huffman(l, 288), dist: huffman(d, 30) });
}
// Returns the bytes inflated, at most maxOut of them (more is TooMuch). A stream cut short gives what came before the cut.
export function inflate(src, maxOut, tick) {
  let pos = 0, buf = 0, cnt = 0, n = 0;
  if (src.length >= 2 && (src[0] & 0x0f) === 8 && ((src[0] << 8) | src[1]) % 31 === 0) {
    if (src[1] & 0x20) throw new Unreadable("preset_dictionary");
    pos = 2;
  }
  let out = new Uint8Array(Math.min(maxOut, Math.max(4096, src.length * 4)));
  const room = (k) => {
    if (n + k <= out.length) return;
    if (n + k > maxOut) throw new TooMuch("inflate");
    const next = new Uint8Array(Math.min(maxOut, Math.max(out.length * 2, n + k)));
    next.set(out.subarray(0, n)); out = next;
  };
  const EOF = {};
  const bits = (k) => {
    while (cnt < k) { if (pos >= src.length) throw EOF; buf |= src[pos++] << cnt; cnt += 8; }
    const v = buf & ((1 << k) - 1); buf >>>= k; cnt -= k; return v;
  };
  const decode = (h) => {
    let code = 0, first = 0, index = 0;
    for (let len = 1; len < 16; len++) {
      code |= bits(1);
      const c = h.count[len];
      if (code - c < first) return h.symbol[index + (code - first)];
      index += c; first += c; first <<= 1; code <<= 1;
    }
    throw new Unreadable("code");
  };
  try {
    for (let last = 0, blocks = 0; !last; blocks++) {
      if (tick && (blocks & 15) === 0) tick();
      last = bits(1);
      const type = bits(2);
      if (type === 0) {
        buf = 0; cnt = 0;
        if (pos + 4 > src.length) throw EOF;
        const len = src[pos] | (src[pos + 1] << 8), nlen = src[pos + 2] | (src[pos + 3] << 8);
        pos += 4;
        if ((len ^ 0xffff) !== nlen) throw new Unreadable("stored");
        const take = Math.min(len, src.length - pos);
        room(take); out.set(src.subarray(pos, pos + take), n); n += take; pos += take;
        if (take < len) throw EOF;
        continue;
      }
      let lit, dist;
      if (type === 1) ({ lit, dist } = fixedTables());
      else if (type === 2) {
        const hlit = bits(5) + 257, hdist = bits(5) + 1, hclen = bits(4) + 4;
        if (hlit > 286 || hdist > 30) throw new Unreadable("lengths");
        const cl = new Uint8Array(19);
        for (let i = 0; i < hclen; i++) cl[CL_ORDER[i]] = bits(3);
        const clh = huffman(cl, 19), lens = new Uint8Array(hlit + hdist);
        for (let i = 0; i < hlit + hdist; ) {
          const sym = decode(clh);
          if (sym < 16) { lens[i++] = sym; continue; }
          let rep = 0, val = 0;
          if (sym === 16) { if (!i) throw new Unreadable("repeat"); val = lens[i - 1]; rep = 3 + bits(2); }
          else if (sym === 17) rep = 3 + bits(3);
          else rep = 11 + bits(7);
          if (i + rep > hlit + hdist) throw new Unreadable("repeat");
          while (rep--) lens[i++] = val;
        }
        lit = huffman(lens.subarray(0, hlit), hlit); dist = huffman(lens.subarray(hlit), hdist);
      } else throw new Unreadable("block");
      for (let k = 0; ; k++) {
        if (tick && (k & 0xffff) === 0xffff) tick();
        const sym = decode(lit);
        if (sym < 256) { room(1); out[n++] = sym; continue; }
        if (sym === 256) break;
        const li = sym - 257;
        if (li >= 29) throw new Unreadable("length");
        const len = LBASE[li] + bits(LEXT[li]);
        const di = decode(dist);
        if (di >= 30) throw new Unreadable("distance");
        const d = DBASE[di] + bits(DEXT[di]);
        if (d > n) throw new Unreadable("distance");
        room(len);
        for (let j = 0; j < len; j++, n++) out[n] = out[n - d];
      }
    }
  } catch (e) { if (e !== EOF) throw e; }
  return out.subarray(0, n);
}

// ---- The PDF's own syntax ------------------------------------------------------------------------------------------------
class Name { constructor(n) { this.n = n; } }
class Str { constructor(b) { this.b = b; } }      // the string's bytes, as a binary string
class Ref { constructor(num) { this.num = num; } }
class Op { constructor(o) { this.o = o; } }
const WS = new Set([0, 9, 10, 12, 13, 32]);
const DELIM = new Set([40, 41, 60, 62, 91, 93, 123, 125, 47, 37]);
const isWs = (c) => WS.has(c), isDelim = (c) => DELIM.has(c);

// A reader over a binary string s (one character per byte).
class Lexer {
  constructor(s, at = 0, end = s.length) { this.s = s; this.p = at; this.end = end; }
  skip() {
    const s = this.s;
    for (;;) {
      while (this.p < this.end && isWs(s.charCodeAt(this.p))) this.p++;
      if (this.p < this.end && s.charCodeAt(this.p) === 37) { while (this.p < this.end && s.charCodeAt(this.p) !== 10 && s.charCodeAt(this.p) !== 13) this.p++; continue; }
      return;
    }
  }
  // One value, or an Op for a bare word, or undefined at the end.
  value(depth = 0) {
    if (depth > PDF_LIMITS.maxDepth) throw new TooMuch("depth");
    this.skip();
    const s = this.s;
    if (this.p >= this.end) return undefined;
    const c = s.charCodeAt(this.p);
    if (c === 60 && s.charCodeAt(this.p + 1) === 60) {
      this.p += 2;
      const d = new Map();
      for (let guard = 0; ; guard++) {
        if (guard > 10000) throw new TooMuch("dict");
        this.skip();
        if (this.p >= this.end) return d;
        if (s.charCodeAt(this.p) === 62 && s.charCodeAt(this.p + 1) === 62) { this.p += 2; return d; }
        const k = this.value(depth + 1);
        if (!(k instanceof Name)) { if (k === undefined) return d; continue; }
        const v = this.value(depth + 1);
        if (v instanceof Op && v.o === ">>") return d;
        d.set(k.n, v);
      }
    }
    if (c === 62 && s.charCodeAt(this.p + 1) === 62) { this.p += 2; return new Op(">>"); }
    if (c === 60) {
      const close = s.indexOf(">", this.p + 1);
      const hex = s.slice(this.p + 1, close === -1 || close > this.end ? this.end : close).replace(/[^0-9a-fA-F]/g, "");
      this.p = close === -1 ? this.end : close + 1;
      let b = "";
      for (let i = 0; i < hex.length; i += 2) b += String.fromCharCode(parseInt((hex[i] + (hex[i + 1] || "0")), 16));
      return new Str(b);
    }
    if (c === 91) {
      this.p++;
      const a = [];
      for (;;) {
        this.skip();
        if (this.p >= this.end) return a;
        if (s.charCodeAt(this.p) === 93) { this.p++; return a; }
        if (a.length > 100000) throw new TooMuch("array");
        const v = this.value(depth + 1);
        if (v === undefined) return a;
        a.push(v);
      }
    }
    if (c === 40) return new Str(this.literal());
    if (c === 47) {
      let q = this.p + 1;
      while (q < this.end && !isWs(s.charCodeAt(q)) && !isDelim(s.charCodeAt(q))) q++;
      const raw = s.slice(this.p + 1, q);
      this.p = q;
      return new Name(raw.includes("#") ? raw.replace(/#([0-9a-fA-F]{2})/g, (m, h) => String.fromCharCode(parseInt(h, 16))) : raw);
    }
    if (c === 41 || c === 93 || c === 62 || c === 123 || c === 125) { this.p++; return new Op(String.fromCharCode(c)); }
    let q = this.p;
    while (q < this.end && !isWs(s.charCodeAt(q)) && !isDelim(s.charCodeAt(q))) q++;
    if (q === this.p) q++;
    const word = s.slice(this.p, q);
    this.p = q;
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(word)) {
      const num = Number(word);
      // "12 0 R": a reference to object 12.
      if (/^\d+$/.test(word)) {
        const save = this.p, m = /^\s+(\d+)\s+R(?![^\s<>\[\]()\/%{}])/.exec(s.slice(this.p, Math.min(this.end, this.p + 24)));
        if (m) { this.p = save + m[0].length; return new Ref(num); }
      }
      return num;
    }
    if (word === "true") return true;
    if (word === "false") return false;
    if (word === "null") return null;
    return new Op(word);
  }
  literal() {
    const s = this.s;
    let depth = 1, out = "", i = this.p + 1;
    for (; i < this.end; i++) {
      const ch = s[i];
      if (ch === "\\") {
        const nx = s[++i];
        if (nx === undefined) break;
        if (nx === "n") out += "\n"; else if (nx === "r") out += "\r"; else if (nx === "t") out += "\t"; else if (nx === "b") out += "\b"; else if (nx === "f") out += "\f";
        else if (nx === "\r") { if (s[i + 1] === "\n") i++; }
        else if (nx === "\n") { /* a line carried on */ }
        else if (nx >= "0" && nx <= "7") {
          let o = nx;
          while (o.length < 3 && s[i + 1] >= "0" && s[i + 1] <= "7") o += s[++i];
          out += String.fromCharCode(parseInt(o, 8) & 255);
        } else out += nx;
        continue;
      }
      if (ch === "(") depth++;
      else if (ch === ")" && --depth === 0) break;
      out += ch;
    }
    this.p = i + 1;
    return out;
  }
}

const get = (d, k) => (d instanceof Map ? d.get(k) : undefined);
const nameOf = (v) => (v instanceof Name ? v.n : null);

// ---- Reading the file -----------------------------------------------------------------------------------------------------
function toBinary(bytes) {
  if (typeof bytes === "string") return bytes;
  let s = "";
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
  return s;
}
function binToBytes(s) { const b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 255; return b; }

class Doc {
  constructor(s, opts) {
    this.s = s; this.objects = new Map(); this.out = 0; this.ops = 0; this.forms = 0;
    const started = Date.now(), outer = opts.tick;
    this.tick = () => { if (Date.now() - started > PDF_LIMITS.maxMs) throw new TooMuch("time"); if (outer) outer(); };
  }
  scan() {
    const s = this.s, re = /(\d{1,7})\s+(\d{1,5})\s+obj\b/g;
    let m, count = 0;
    while ((m = re.exec(s))) {
      if (++count > PDF_LIMITS.maxObjects) throw new TooMuch("objects");
      if ((count & 63) === 0) this.tick();
      const num = Number(m[1]), lx = new Lexer(s, re.lastIndex);
      let v;
      try { v = lx.value(); } catch (e) { if (e instanceof TooMuch) throw e; continue; }
      lx.skip();
      if (v instanceof Map && s.startsWith("stream", lx.p)) {
        let start = lx.p + 6;
        if (s[start] === "\r") start++;
        if (s[start] === "\n") start++;
        const len = get(v, "Length");
        let end = -1;
        if (Number.isInteger(len) && len >= 0 && start + len <= s.length && /^\s*endstream/.test(s.slice(start + len, start + len + 32))) end = start + len;
        if (end === -1) { end = s.indexOf("endstream", start); if (end === -1) end = s.length; while (end > start && (s[end - 1] === "\n" || s[end - 1] === "\r")) end--; }
        this.objects.set(num, { dict: v, start, end });
        re.lastIndex = Math.max(end, re.lastIndex);
      } else {
        this.objects.set(num, { value: v });
        re.lastIndex = Math.max(lx.p, re.lastIndex);
      }
    }
    // Objects kept inside object streams (only where the file doesn't write the object itself).
    for (const [, o] of [...this.objects]) {
      if (!o.dict || nameOf(get(o.dict, "Type")) !== "ObjStm") continue;
      const data = this.streamText(o);
      if (data == null) continue;
      const n = get(o.dict, "N"), first = get(o.dict, "First");
      if (!Number.isInteger(n) || !Number.isInteger(first) || n < 0 || n > PDF_LIMITS.maxObjects) continue;
      const head = new Lexer(data, 0, Math.min(first, data.length)), pairs = [];
      for (let i = 0; i < n; i++) { const a = head.value(), b = head.value(); if (!Number.isInteger(a) || !Number.isInteger(b)) break; pairs.push([a, b]); }
      for (const [num, off] of pairs) {
        if (this.objects.has(num)) continue;
        if (this.objects.size >= PDF_LIMITS.maxObjects) throw new TooMuch("objects");
        try { this.objects.set(num, { value: new Lexer(data, first + off).value() }); } catch (e) { if (e instanceof TooMuch) throw e; }
      }
    }
  }
  resolve(v) {
    for (let i = 0; v instanceof Ref && i < 12; i++) { const o = this.objects.get(v.num); v = o ? (o.dict || o.value) : null; }
    return v instanceof Ref ? null : v;
  }
  objOf(v) {
    for (let i = 0; v instanceof Ref && i < 12; i++) { const o = this.objects.get(v.num); if (!o) return null; if (o.dict) return o; v = o.value; }
    return null;
  }
  encrypted() {
    if (/trailer\s*<<[\s\S]{0,4000}?\/Encrypt\b/.test(this.s)) return true;
    for (const [, o] of this.objects) if (o.dict && nameOf(get(o.dict, "Type")) === "XRef" && get(o.dict, "Encrypt") !== undefined) return true;
    return false;
  }
  // A stream's data after its filters, as a binary string; null when a filter isn't one this reads.
  streamText(o) {
    const d = o.dict;
    let filters = this.resolve(get(d, "Filter"));
    filters = filters == null ? [] : Array.isArray(filters) ? filters.map((f) => this.resolve(f)) : [filters];
    let parms = this.resolve(get(d, "DecodeParms"));
    parms = Array.isArray(parms) ? parms.map((p) => this.resolve(p)) : [parms];
    if (parms.some((p) => p instanceof Map && Number(this.resolve(get(p, "Predictor")) || 1) > 1)) return null;
    let data = this.s.slice(o.start, o.end);
    const inLen = data.length;
    for (const f of filters) {
      const name = nameOf(f);
      this.tick();
      if (name === "FlateDecode" || name === "Fl") {
        const cap = Math.min(PDF_LIMITS.maxStreamOut, PDF_LIMITS.maxTotalOut - this.out, Math.max(PDF_LIMITS.ratioFloor, inLen * PDF_LIMITS.maxRatio));
        if (cap <= 0) throw new TooMuch("total");
        data = toBinary(inflate(binToBytes(data), cap, this.tick));
      } else if (name === "ASCIIHexDecode" || name === "AHx") {
        const hex = data.split(">")[0].replace(/[^0-9a-fA-F]/g, "");
        let b = ""; for (let i = 0; i < hex.length; i += 2) b += String.fromCharCode(parseInt(hex[i] + (hex[i + 1] || "0"), 16));
        data = b;
      } else if (name === "ASCII85Decode" || name === "A85") data = ascii85(data);
      else return null;
      this.out += data.length;
      if (this.out > PDF_LIMITS.maxTotalOut) throw new TooMuch("total");
    }
    return data;
  }
  pages() {
    let root = null;
    for (const [, o] of this.objects) { const v = o.dict || o.value; if (v instanceof Map && nameOf(get(v, "Type")) === "Catalog") root = v; }
    const out = [], seen = new Set();
    const walk = (node, inherited, depth) => {
      if (out.length >= PDF_LIMITS.maxPages || depth > 16) return;
      const key = node instanceof Ref ? node.num : null;
      if (key != null) { if (seen.has(key)) return; seen.add(key); }
      const d = this.resolve(node);
      if (!(d instanceof Map)) return;
      const res = get(d, "Resources") !== undefined ? get(d, "Resources") : inherited;
      const kids = this.resolve(get(d, "Kids"));
      if (Array.isArray(kids)) { for (const k of kids) walk(k, res, depth + 1); return; }
      if (nameOf(get(d, "Type")) === "Page" || get(d, "Contents") !== undefined) out.push({ d, res });
    };
    if (root) walk(get(root, "Pages"), undefined, 0);
    if (!out.length) {
      // No page tree to follow: every page object, in the order the file numbers them.
      const nums = [...this.objects.keys()].sort((a, b) => a - b);
      for (const num of nums) {
        if (out.length >= PDF_LIMITS.maxPages) break;
        const v = this.objects.get(num).value;
        if (v instanceof Map && nameOf(get(v, "Type")) === "Page") out.push({ d: v, res: get(v, "Resources") });
      }
    }
    return out;
  }
}
function ascii85(s) {
  const t = s.replace(/^\s*<~/, "").split("~>")[0].replace(/\s+/g, "");
  let out = "", group = [];
  const flush = (g, n) => {
    let v = 0; for (let i = 0; i < 5; i++) v = v * 85 + (g[i] !== undefined ? g[i] : 84);
    const b = [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
    out += String.fromCharCode(...b.slice(0, n));
  };
  for (const ch of t) {
    if (ch === "z" && !group.length) { out += "\0\0\0\0"; continue; }
    const c = ch.charCodeAt(0) - 33;
    if (c < 0 || c > 84) continue;
    group.push(c);
    if (group.length === 5) { flush(group, 4); group = []; }
  }
  if (group.length > 1) flush(group, group.length - 1);
  return out;
}

// ---- Fonts: from the bytes shown to letters ------------------------------------------------------------------------------
const WIN_HIGH = { 0x80: "€", 0x82: "‚", 0x83: "ƒ", 0x84: "„", 0x85: "…", 0x86: "†", 0x87: "‡", 0x88: "ˆ", 0x89: "‰", 0x8a: "Š", 0x8b: "‹", 0x8c: "Œ", 0x8e: "Ž",
  0x91: "‘", 0x92: "’", 0x93: "“", 0x94: "”", 0x95: "•", 0x96: "–", 0x97: "—", 0x98: "˜", 0x99: "™", 0x9a: "š", 0x9b: "›", 0x9c: "œ", 0x9e: "ž", 0x9f: "Ÿ" };
const winAnsi = (c) => (c >= 32 && c < 127) || c >= 160 ? String.fromCharCode(c) : WIN_HIGH[c] || null;
const GLYPHS = { space: " ", exclam: "!", quotedbl: '"', numbersign: "#", dollar: "$", percent: "%", ampersand: "&", quotesingle: "'", quoteright: "’", quoteleft: "‘",
  parenleft: "(", parenright: ")", asterisk: "*", plus: "+", comma: ",", hyphen: "-", minus: "-", period: ".", slash: "/", colon: ":", semicolon: ";", less: "<",
  equal: "=", greater: ">", question: "?", at: "@", bracketleft: "[", backslash: "\\", bracketright: "]", underscore: "_", braceleft: "{", bar: "|", braceright: "}",
  sterling: "£", Euro: "€", euro: "€", endash: "–", emdash: "—", bullet: "•", degree: "°", multiply: "×", quotedblleft: "“", quotedblright: "”", ellipsis: "…",
  zero: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", nbspace: " ", eacute: "é", egrave: "è", agrave: "à",
  ccedilla: "ç", odieresis: "ö", udieresis: "ü", adieresis: "ä", copyright: "©", registered: "®", trademark: "™", grave: "`", asciitilde: "~", asciicircum: "^" };
function glyphChar(name) {
  if (GLYPHS[name] !== undefined) return GLYPHS[name];
  if (/^[A-Za-z]$/.test(name)) return name;
  const u = /^uni([0-9A-Fa-f]{4})$/.exec(name) || /^u([0-9A-Fa-f]{4,6})$/.exec(name);
  if (u) { const cp = parseInt(u[1], 16); return cp >= 32 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : null; }
  return null;
}
function utf16be(b) {
  let out = "";
  for (let i = 0; i + 1 < b.length; i += 2) out += String.fromCharCode((b.charCodeAt(i) << 8) | b.charCodeAt(i + 1));
  return out;
}
const codeOf = (b) => { let v = 0; for (let i = 0; i < b.length; i++) v = v * 256 + b.charCodeAt(i); return v; };
function parseCmap(text) {
  const map = new Map();
  let bytes = 1, entries = 0;
  const cs = /begincodespacerange([\s\S]*?)endcodespacerange/.exec(text);
  if (cs) { const h = /<([0-9a-fA-F]+)>/.exec(cs[1]); if (h) bytes = Math.max(1, Math.min(4, Math.ceil(h[1].length / 2))); }
  const lx = (body) => { const l = new Lexer(body), out = []; for (let v; (v = l.value()) !== undefined; ) { out.push(v); if (out.length > PDF_LIMITS.maxCmapEntries * 4) throw new TooMuch("cmap"); } return out; };
  for (const m of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    const t = lx(m[1]);
    for (let i = 0; i + 1 < t.length; i += 2) {
      if (!(t[i] instanceof Str)) continue;
      if (++entries > PDF_LIMITS.maxCmapEntries) throw new TooMuch("cmap");
      const dst = t[i + 1] instanceof Str ? utf16be(t[i + 1].b) : t[i + 1] instanceof Name ? glyphChar(t[i + 1].n) : null;
      if (dst != null) map.set(codeOf(t[i].b), dst);
    }
  }
  for (const m of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    const t = lx(m[1]);
    for (let i = 0; i + 2 < t.length; i += 3) {
      if (!(t[i] instanceof Str) || !(t[i + 1] instanceof Str)) continue;
      const lo = codeOf(t[i].b), hi = codeOf(t[i + 1].b), dst = t[i + 2];
      if (hi < lo || hi - lo > 65535) continue;
      entries += hi - lo + 1;
      if (entries > PDF_LIMITS.maxCmapEntries) throw new TooMuch("cmap");
      if (Array.isArray(dst)) { for (let c = lo; c <= hi && c - lo < dst.length; c++) if (dst[c - lo] instanceof Str) map.set(c, utf16be(dst[c - lo].b)); }
      else if (dst instanceof Str) {
        const base = utf16be(dst.b);
        if (!base) continue;
        const head = base.slice(0, -1), last = base.charCodeAt(base.length - 1);
        for (let c = lo; c <= hi; c++) map.set(c, head + String.fromCharCode(last + (c - lo)));
      }
    }
  }
  return { map, bytes };
}
function makeFont(doc, ref) {
  const d = doc.resolve(ref);
  if (!(d instanceof Map)) return null;
  const sub = nameOf(get(d, "Subtype"));
  const type0 = sub === "Type0";
  let cmap = null;
  const tu = doc.objOf(get(d, "ToUnicode"));
  if (tu) { const t = doc.streamText(tu); if (t != null) { doc.tick(); cmap = parseCmap(t); } }
  const font = { type0, bytes: type0 ? 2 : 1, cmap, diff: new Map(), widths: new Map(), dw: type0 ? 1000 : 500, unknown: 0, known: 0 };
  if (cmap && !type0) font.bytes = cmap.bytes === 2 ? 2 : 1;
  if (type0) {
    const enc = nameOf(get(d, "Encoding"));
    if (enc && !/^Identity-[HV]$/.test(enc) && !cmap) return font;    // a named CMap (an Asian font's): no letters without ToUnicode
    const desc = doc.resolve((doc.resolve(get(d, "DescendantFonts")) || [])[0]);
    if (desc instanceof Map) {
      const dw = doc.resolve(get(desc, "DW")); if (typeof dw === "number") font.dw = dw;
      const w = doc.resolve(get(desc, "W"));
      if (Array.isArray(w)) for (let i = 0; i < w.length && font.widths.size < 20000; ) {
        const a = doc.resolve(w[i]), b = doc.resolve(w[i + 1]);
        if (Array.isArray(b)) { b.forEach((x, k) => { x = doc.resolve(x); if (typeof x === "number") font.widths.set(a + k, x); }); i += 2; }
        else { const c = doc.resolve(w[i + 2]); if (typeof a === "number" && typeof b === "number" && typeof c === "number" && b - a < 20000) for (let k = a; k <= b; k++) font.widths.set(k, c); i += 3; }
      }
    }
  } else {
    const enc = doc.resolve(get(d, "Encoding"));
    const diffs = enc instanceof Map ? doc.resolve(get(enc, "Differences")) : null;
    if (Array.isArray(diffs)) { let code = 0; for (const x of diffs.slice(0, 2000)) { const v = doc.resolve(x); if (typeof v === "number") code = v; else if (v instanceof Name) { const ch = glyphChar(v.n); font.diff.set(code++, ch); } } }
    const fc = doc.resolve(get(d, "FirstChar")), ws = doc.resolve(get(d, "Widths"));
    if (Number.isInteger(fc) && Array.isArray(ws)) ws.slice(0, 256).forEach((x, k) => { x = doc.resolve(x); if (typeof x === "number") font.widths.set(fc + k, x); });
  }
  return font;
}
// The letters of one shown string, and how wide it is (in thousandths of the font size).
function decodeShown(font, b) {
  let text = "", width = 0, spaces = 0, guessed = false;
  const step = font ? font.bytes : 1;
  for (let i = 0; i < b.length; i += step) {
    const code = step === 2 ? ((b.charCodeAt(i) << 8) | (b.charCodeAt(i + 1) || 0)) : b.charCodeAt(i);
    let ch = null;
    if (font && font.cmap && font.cmap.map.has(code)) ch = font.cmap.map.get(code);
    else if (font && font.diff.has(code)) ch = font.diff.get(code);
    else if (!font || !font.type0) ch = winAnsi(code);
    // (A character that is no letter at all, a control code from a font with no way back to letters, is unknown.)
    if (ch != null) ch = ch.replace(/[\u0000-\u001f�]/g, "");
    if (ch == null || ch === "") { if (font) font.unknown++; text += "�"; }
    else { if (font) font.known++; text += ch; if (ch === " ") spaces++; }
    if (font && font.widths.has(code)) width += font.widths.get(code); else { width += font ? font.dw : 500; guessed = true; }
  }
  return { text, width, spaces, guessed, count: Math.ceil(b.length / step) };
}

// ---- Running a page's contents --------------------------------------------------------------------------------------------
const mul = (a, b) => [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3], a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5]];
const ID = [1, 0, 0, 1, 0, 0];
function runContents(doc, data, resources, runs, ctm0, depth) {
  const res = doc.resolve(resources);
  const fontsDict = doc.resolve(get(res, "Font")), xobjects = doc.resolve(get(res, "XObject"));
  const fonts = new Map();
  const fontFor = (name) => {
    if (!fonts.has(name)) fonts.set(name, fontsDict instanceof Map && get(fontsDict, name) !== undefined ? makeFont(doc, get(fontsDict, name)) : null);
    return fonts.get(name);
  };
  let ctm = ctm0, tm = ID, tlm = ID, font = null, size = 0, tc = 0, tw = 0, th = 1, tl = 0, rise = 0;
  const stack = [];
  // moved: the text was placed anew (Td, Tm, T*…) since the last piece shown. join: a piece of the same TJ, which carries on
  // the piece before it (a space where the TJ leaves a gap of a quarter of the font's size or more).
  let moved = true;
  const show = (str, join = null) => {
    const g = decodeShown(font, str.b);
    const m = mul([size * th, 0, 0, size, 0, rise], mul(tm, ctm));
    const fs = Math.hypot(m[2], m[3]) || Math.abs(size) || 1;
    const adv = (g.width / 1000) * size + tc * g.count + tw * g.spaces;
    const end = mul([1, 0, 0, 1, adv * th, 0], mul(tm, ctm));
    const last = runs[runs.length - 1];
    if (join != null && last && last.tj === join) { last.text += (join.gap ? " " : "") + g.text; last.endX = end[4]; last.guessed = last.guessed || g.guessed; join.gap = false; }
    else runs.push({ x: m[4], y: m[5], endX: end[4], size: fs, text: g.text, guessed: g.guessed, moved, tj: join });
    moved = false;
    tm = mul([1, 0, 0, 1, adv * th, 0], tm);
  };
  const lx = new Lexer(data);
  let args = [];
  for (;;) {
    const v = lx.value();
    if (v === undefined) break;
    if (!(v instanceof Op)) { if (args.length < 64) args.push(v); continue; }
    if (++doc.ops > PDF_LIMITS.maxOps) throw new TooMuch("ops");
    if ((doc.ops & 1023) === 0) doc.tick();
    const o = v.o, a = args; args = [];
    const num = (i) => (typeof a[i] === "number" ? a[i] : 0);
    switch (o) {
      case "q": if (stack.length < 64) stack.push(ctm); break;
      case "Q": if (stack.length) ctm = stack.pop(); break;
      case "cm": if (a.length >= 6) ctm = mul(a.slice(0, 6).map((x, i) => num(i)), ctm); break;
      case "BT": moved = true; tm = tlm = ID; break;
      case "Tf": font = fontFor(nameOf(a[0])); size = num(1); break;
      case "Tc": tc = num(0); break;
      case "Tw": tw = num(0); break;
      case "Tz": th = num(0) / 100; break;
      case "TL": tl = num(0); break;
      case "Ts": rise = num(0); break;
      case "Td": moved = true; tlm = mul([1, 0, 0, 1, num(0), num(1)], tlm); tm = tlm; break;
      case "TD": moved = true; tl = -num(1); tlm = mul([1, 0, 0, 1, num(0), num(1)], tlm); tm = tlm; break;
      case "Tm": moved = true; if (a.length >= 6) { tlm = a.slice(0, 6).map((x, i) => num(i)); tm = tlm; } break;
      case "T*": moved = true; tlm = mul([1, 0, 0, 1, 0, -tl], tlm); tm = tlm; break;
      case "Tj": if (a[0] instanceof Str) show(a[0]); break;
      case "'": tlm = mul([1, 0, 0, 1, 0, -tl], tlm); tm = tlm; if (a[0] instanceof Str) show(a[0]); break;
      case '"': tw = num(0); tc = num(1); tlm = mul([1, 0, 0, 1, 0, -tl], tlm); tm = tlm; if (a[2] instanceof Str) show(a[2]); break;
      case "TJ":
        if (Array.isArray(a[0])) {
          const join = { gap: false };
          for (const el of a[0]) {
            if (el instanceof Str) show(el, join);
            else if (typeof el === "number") {
              const gap = (-el / 1000) * size;
              if (-el >= 250) join.gap = true;
              tm = mul([1, 0, 0, 1, gap * th, 0], tm);
            }
          }
        }
        break;
      case "BI": {
        // An image written into the page: skipped whole, to its "EI".
        const id = lx.s.indexOf("ID", lx.p);
        const m = id === -1 ? null : /[\s\0]EI(?=[\s\0]|$)/g;
        if (m) { m.lastIndex = id + 2; const hit = m.exec(lx.s); lx.p = hit ? hit.index + 3 : lx.end; } else lx.p = lx.end;
        break;
      }
      case "Do": {
        if (depth >= 3 || !(xobjects instanceof Map)) break;
        const xo = doc.objOf(get(xobjects, nameOf(a[0])));
        if (!xo || nameOf(get(xo.dict, "Subtype")) !== "Form") break;
        if (++doc.forms > PDF_LIMITS.maxForms) throw new TooMuch("forms");
        const t = doc.streamText(xo);
        if (t == null) break;
        const fm = doc.resolve(get(xo.dict, "Matrix"));
        const m = Array.isArray(fm) && fm.length === 6 && fm.every((x) => typeof x === "number") ? fm : ID;
        runContents(doc, t, get(xo.dict, "Resources") !== undefined ? get(xo.dict, "Resources") : resources, runs, mul(m, ctm), depth + 1);
        break;
      }
      default: break;
    }
  }
}

// The pieces of text on one page put back into lines, top to bottom, left to right. Pieces far apart on a line (a till
// receipt's columns) keep three spaces between them, so the receipt reader sees the columns it sees in an email.
function linesOf(runs) {
  const rs = runs.filter((r) => r.text && Number.isFinite(r.x) && Number.isFinite(r.y)).sort((a, b) => b.y - a.y || a.x - b.x);
  const lines = [];
  for (const r of rs) {
    const line = lines[lines.length - 1];
    if (line && Math.abs(line.y - r.y) <= Math.max(1, Math.min(line.size, r.size) * 0.4)) line.runs.push(r);
    else lines.push({ y: r.y, size: r.size, runs: [r] });
  }
  return lines.map((l) => {
    const sorted = l.runs.sort((a, b) => a.x - b.x);
    let out = "", prevEnd = null, prevSize = l.size, prevGuessed = false, prevX = 0;
    for (const r of sorted) {
      if (prevEnd != null) {
        const gap = r.x - prevEnd, em = Math.max(1, Math.min(prevSize, r.size));
        // (A piece placed on its own after one whose width is only guessed, a standard font with no widths written: a
        // column of its own, as tills place them, never run into the piece before.)
        if (gap > em * 1.2 || (r.moved && prevGuessed && r.x > prevX + em)) out = out.replace(/ +$/, "") + "   ";
        else if (gap > em * 0.2 && !/ $/.test(out) && !/^ /.test(r.text)) out += " ";
      }
      out += r.text;
      prevEnd = Math.max(r.endX, r.x); prevSize = r.size; prevGuessed = r.guessed; prevX = r.x;
    }
    return out.replace(/\s+$/, "");
  }).filter((t) => t.trim());
}

// The text of a PDF: { text, pages, why }. why is null when there is text, otherwise one of "not_pdf", "cut" (the file ends
// before its end: an email cut short), "encrypted", "no_text" (only pictures, or nothing on its pages), "unreadable" (letters
// that can't be worked out, or a part this doesn't read) and "too_much" (past a limit). text is "" whenever why is set.
export function pdfText(input, opts = {}) {
  const s = toBinary(input);
  if (s.length > PDF_LIMITS.maxBytes) return { text: "", pages: 0, why: "too_big" };
  if (!/^\s*%PDF-\d/.test(s.slice(0, 1024))) return { text: "", pages: 0, why: "not_pdf" };
  if (!/%%EOF\s*$/.test(s.slice(-2048))) return { text: "", pages: 0, why: "cut" };
  const doc = new Doc(s, opts);
  try {
    doc.scan();
    if (doc.encrypted()) return { text: "", pages: 0, why: "encrypted" };
    const pages = doc.pages();
    const texts = [];
    let chars = 0, unknown = 0, known = 0;
    for (const pg of pages) {
      let contents = doc.resolve(get(pg.d, "Contents"));
      const parts = Array.isArray(contents) ? contents : get(pg.d, "Contents") !== undefined ? [get(pg.d, "Contents")] : [];
      let data = "";
      for (const c of parts) { const o = doc.objOf(c); if (!o) continue; const t = doc.streamText(o); if (t != null) data += t + "\n"; }
      if (!data) continue;
      const runs = [];
      runContents(doc, data, pg.res, runs, ID, 0);
      for (const r of runs) for (const ch of r.text) { if (ch === "�") unknown++; else if (ch.trim()) known++; }
      const lines = linesOf(runs).map((l) => l.replace(/�/g, "").replace(/\s+$/, "")).filter((l) => l.trim());
      const pageText = lines.join("\n");
      chars += pageText.length;
      if (chars > PDF_LIMITS.maxChars) throw new TooMuch("chars");
      if (pageText) texts.push(pageText);
    }
    // Letters Relay can't work out are never guessed: when more than one character in twenty can't be read, nothing is.
    if (unknown > 0 && unknown > (known + unknown) * 0.05) return { text: "", pages: pages.length, why: "unreadable" };
    const text = texts.join("\n\n");
    if (!/\p{L}{2}/u.test(text)) return { text: "", pages: pages.length, why: pages.length ? "no_text" : "unreadable" };
    return { text, pages: pages.length, why: null };
  } catch (e) {
    if (e instanceof TooMuch) return { text: "", pages: 0, why: "too_much" };
    // (The email's own time limit, receipt-parser.js ReadTooLong: passed on, so the scan treats the email as it always has.)
    if (e && e.name === "ReadTooLong") throw e;
    return { text: "", pages: 0, why: "unreadable" };
  }
}
