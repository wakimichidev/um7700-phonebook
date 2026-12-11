// UM7700 phonebook blocks <-> entries, CSV and raw backups (see spec/protocol.md).
import { decodeSjis, encodeSjis, isHalfWidth } from "./sjis.js";
import { ProtocolError, dataLineText, parseDataLine } from "./protocol.js";

export const MAX_ENTRIES = 300;
const ENTRY = 32, NUMBER = 16, NONE = 0xffff, BITMAP_BYTES = 38;
export const LIMITS = { name: 12, reading: 12, digits: 24, numbers: 3 };
export const CSV_FIELDS = ["memory_no", "name", "reading", "group", "number1", "number2", "number3"];
// The official Windows tool's CSV (from its manual): rows other than FLAG=1 are ignored.
export const OKI_CSV_FIELDS = ["FLAG", "メモリNo", "名前", "カナ", "グループNo", "電話番号1", "電話番号2", "電話番号3"];
// The header line as the manual prints it (Ver1.1, p.29). Same as CSV_HEADER in phonebook.py.
export const CSV_HEADER = "FLAG,メモリ No,名前,カナ,グループ No,電話番号 1,電話番号 2,電話番号 3,";

const DIGIT_DECODE = { 1: "1", 2: "2", 3: "3", 4: "4", 5: "5", 6: "6", 7: "7", 8: "8", 9: "9", 10: "0", 11: "*", 12: "#", 13: "P" };
const DIGIT_ENCODE = Object.fromEntries(Object.entries(DIGIT_DECODE).map(([k, v]) => [v, Number(k)]));

const u16 = (b, i) => b[i] | (b[i + 1] << 8);
const trimNul = (b) => { let e = b.length; while (e > 0 && b[e - 1] === 0) e--; return b.subarray(0, e); };

export function decodeNumber(bytes) {
  let out = "";
  for (const byte of bytes) {
    for (const nib of [byte >> 4, byte & 15]) {
      if (nib === 0) return out;
      if (!(nib in DIGIT_DECODE)) throw new ProtocolError(`知らない数字の符号 ${nib.toString(16)}`);
      out += DIGIT_DECODE[nib];
    }
  }
  return out;
}

export function encodeNumber(text) {
  const codes = [];
  for (const ch of text.toUpperCase()) {
    if (!(ch in DIGIT_ENCODE)) throw new Error(`電話番号に「${ch}」は使えない（0〜9・*・#・P）`);
    codes.push(DIGIT_ENCODE[ch]);
  }
  if (codes.length > LIMITS.digits) throw new Error(`電話番号が ${codes.length} 桁（${LIMITS.digits} 桁まで）`);
  // Rules from the official tool's manual (not measured).
  if (codes[0] === DIGIT_ENCODE.P) throw new Error("電話番号の先頭にポーズ（P）は置けない");
  if (codes.filter((c) => c === DIGIT_ENCODE.P).length > 1) throw new Error("ポーズ（P）は 1 つの番号に 1 個まで");
  codes.push(0);
  if (codes.length % 2) codes.push(0);
  const out = new Uint8Array(NUMBER - 2);
  for (let i = 0; i < codes.length; i += 2) out[i / 2] = (codes[i] << 4) | codes[i + 1];
  return out;
}

function concat(blocks, kind) {
  const parts = blocks.filter((d) => d.kind === kind).sort((a, b) => a.number - b.number);
  if (!parts.length) throw new ProtocolError(`DT${kind.toString(16).padStart(2, "0")} がない`);
  parts.forEach((d, i) => { if (d.number !== i + 1) throw new ProtocolError(`DT0${kind} の ${i + 1} 番がない`); });
  const out = new Uint8Array(parts.reduce((s, d) => s + d.payload.length, 0));
  let o = 0;
  for (const d of parts) { out.set(d.payload, o); o += d.payload.length; }
  return out;
}

/** Blocks -> { entries, settings }. settings are the DT04 blocks, reused when writing. */
export function decode(blocks) {
  const names = concat(blocks, 5), nums = concat(blocks, 6);
  if (names.length !== MAX_ENTRIES * ENTRY || nums.length !== MAX_ENTRIES * NUMBER) throw new ProtocolError("表の大きさが想定と違う");
  const bitmap = blocks.find((d) => d.kind === 4 && d.number === 1)?.payload;
  const entries = [];
  for (let i = 0; i < MAX_ENTRIES; i++) {
    const r = names.subarray(i * ENTRY, (i + 1) * ENTRY);
    if (r[30] === 0) {
      if (r.subarray(0, 24).some((b) => b)) throw new ProtocolError(`${pad3(i)}: グループがないのに名前がある`);
      continue;
    }
    if (bitmap && !(bitmap[i >> 3] & (0x80 >> (i & 7)))) throw new ProtocolError(`${pad3(i)}: 使用中の表のビットが立っていない`);
    const numbers = [];
    for (let k = 0; k < 3; k++) {
      const ref = u16(r, 24 + 2 * k);
      if (ref === NONE) continue;
      if (ref >= MAX_ENTRIES) throw new ProtocolError(`${pad3(i)}: 番号の位置 ${ref} が範囲外`);
      const nr = nums.subarray(ref * NUMBER, (ref + 1) * NUMBER);
      if (u16(nr, 0) !== i) throw new ProtocolError(`${pad3(i)}: 番号 ${ref} の持ち主が ${u16(nr, 0)}`);
      numbers.push(decodeNumber(nr.subarray(2)));
    }
    entries.push({
      memoryNo: i,
      name: decodeSjis(trimNul(r.subarray(0, 12))),
      reading: decodeSjis(trimNul(r.subarray(12, 24))),
      group: String.fromCharCode(r[30]),
      numbers,
    });
  }
  return { entries, settings: blocks.filter((d) => d.kind === 4) };
}

export const pad3 = (n) => String(n).padStart(3, "0");

// full-width katakana (and marks) -> half-width; voiced kana are split by NFD first (ガ -> カ + ゛)
const HALF_KANA = new Map(Object.entries({
  ァ: "ｧ", ア: "ｱ", ィ: "ｨ", イ: "ｲ", ゥ: "ｩ", ウ: "ｳ", ェ: "ｪ", エ: "ｴ", ォ: "ｫ", オ: "ｵ",
  カ: "ｶ", キ: "ｷ", ク: "ｸ", ケ: "ｹ", コ: "ｺ", サ: "ｻ", シ: "ｼ", ス: "ｽ", セ: "ｾ", ソ: "ｿ",
  タ: "ﾀ", チ: "ﾁ", ッ: "ｯ", ツ: "ﾂ", テ: "ﾃ", ト: "ﾄ", ナ: "ﾅ", ニ: "ﾆ", ヌ: "ﾇ", ネ: "ﾈ", ノ: "ﾉ",
  ハ: "ﾊ", ヒ: "ﾋ", フ: "ﾌ", ヘ: "ﾍ", ホ: "ﾎ", マ: "ﾏ", ミ: "ﾐ", ム: "ﾑ", メ: "ﾒ", モ: "ﾓ",
  ャ: "ｬ", ヤ: "ﾔ", ュ: "ｭ", ユ: "ﾕ", ョ: "ｮ", ヨ: "ﾖ", ラ: "ﾗ", リ: "ﾘ", ル: "ﾙ", レ: "ﾚ", ロ: "ﾛ",
  ワ: "ﾜ", ヲ: "ｦ", ン: "ﾝ", ー: "ｰ", "゙": "ﾞ", "゚": "ﾟ", ゛: "ﾞ", ゜: "ﾟ",
  "「": "｢", "」": "｣", "、": "､", "。": "｡", "・": "･", "　": " ",
}));

/**
 * Turn what people type into the half-width form the handset stores in the reading field:
 * hiragana and full-width katakana -> half-width katakana (ガ -> ｶﾞ), full-width ASCII -> ASCII.
 * Characters with no half-width form (ヮ, ヰ, kanji…) are left as they are, so validation still flags them.
 */
export function toHalfWidthKana(text) {
  let out = "";
  for (let ch of text) {
    const c = ch.codePointAt(0);
    if (c >= 0x3041 && c <= 0x3096) ch = String.fromCodePoint(c + 0x60); // hiragana -> katakana
    else if (c >= 0xff01 && c <= 0xff5e) { out += String.fromCodePoint(c - 0xfee0); continue; }
    const parts = ch >= "゠" && ch <= "ヿ" ? ch.normalize("NFD") : ch;
    for (const p of parts) out += HALF_KANA.get(p) ?? p;
  }
  return out;
}

/** Problems with one entry, as a list of messages (empty when the entry can be written). */
export function validateEntry(e) {
  const errs = [];
  if (!Number.isInteger(e.memoryNo) || e.memoryNo < 0 || e.memoryNo >= MAX_ENTRIES) errs.push("メモリ No. は 000〜299");
  try { const n = encodeSjis(e.name).length; if (n > LIMITS.name) errs.push(`名前が ${n} バイト（12 バイトまで。全角は 1 文字 2 バイト）`); }
  catch (err) { errs.push(err.message); }
  try {
    const n = encodeSjis(e.reading).length;
    if (n > LIMITS.reading) errs.push(`読みが ${n} 文字（半角カナ 12 文字まで。濁点も 1 文字）`);
    if (!isHalfWidth(e.reading)) errs.push("読みは半角カナで書く");
  } catch (err) { errs.push(err.message); }
  if (!/^[0-9]$/.test(e.group)) errs.push("グループは 0〜9");
  if (!e.numbers.length) errs.push("電話番号 1 がない（番号は 1 個以上要る）");
  if (e.numbers.length > LIMITS.numbers) errs.push("電話番号は 3 個まで");
  for (const num of e.numbers) { try { encodeNumber(num); } catch (err) { errs.push(err.message); } }
  return errs;
}

/**
 * DT04 for a write without a read of the handset. Measured: every read had 02-03 = FF x 300,
 * and the handset stores byte 39 of 01 as 00 whatever was sent.
 */
export const defaultSettings = () => [
  { kind: 4, number: 1, payload: new Uint8Array(BITMAP_BYTES + 1) },
  { kind: 4, number: 2, payload: new Uint8Array(300).fill(0xff) },
  { kind: 4, number: 3, payload: new Uint8Array(300).fill(0xff) },
];
const SETTINGS_SIZES = { 1: BITMAP_BYTES + 1, 2: 300, 3: 300 };

/**
 * Entries + settings -> the 48 blocks to send. settings are the DT04 blocks from a read of the
 * same model (copied, except the bitmap); null or omitted uses defaultSettings().
 */
export function encode(entries, settings = null) {
  settings ??= defaultSettings();
  const names = new Uint8Array(MAX_ENTRIES * ENTRY);
  for (let i = 0; i < MAX_ENTRIES; i++) names.fill(0xff, i * ENTRY + 24, i * ENTRY + 30);
  const nums = new Uint8Array(MAX_ENTRIES * NUMBER);
  let used = 0;
  const seen = new Set();
  for (const e of [...entries].sort((a, b) => a.memoryNo - b.memoryNo)) {
    const errs = validateEntry(e);
    if (errs.length) throw new Error(`${pad3(e.memoryNo)}: ${errs.join("、")}`);
    if (seen.has(e.memoryNo)) throw new Error(`${pad3(e.memoryNo)}: メモリ No. が重なっている`);
    seen.add(e.memoryNo);
    const base = e.memoryNo * ENTRY;
    names.set(encodeSjis(e.name), base);
    names.set(encodeSjis(e.reading), base + 12);
    e.numbers.forEach((num, k) => {
      if (used >= MAX_ENTRIES) throw new Error("電話番号が全部で 300 個を超える");
      const o = used * NUMBER;
      nums[o] = e.memoryNo & 0xff; nums[o + 1] = e.memoryNo >> 8;
      nums.set(encodeNumber(num), o + 2);
      names[base + 24 + 2 * k] = used & 0xff; names[base + 25 + 2 * k] = used >> 8;
      used++;
    });
    names[base + 30] = e.group.charCodeAt(0);
  }
  for (let i = used; i < MAX_ENTRIES; i++) { nums[i * NUMBER] = 0xff; nums[i * NUMBER + 1] = 0xff; }

  const s = (n) => settings.find((d) => d.kind === 4 && d.number === n);
  if (!s(1) || !s(2) || !s(3)) throw new Error("設定の区画（DT04）の 01〜03 がそろっていない");
  for (const n of [1, 2, 3]) {
    if (s(n).payload.length !== SETTINGS_SIZES[n]) throw new Error(`設定の区画 DT04-0${n} の長さが ${s(n).payload.length} バイト（${SETTINGS_SIZES[n]} バイトのはず）`);
  }
  const bitmap = new Uint8Array(s(1).payload);
  bitmap.fill(0, 0, BITMAP_BYTES);
  for (const no of seen) bitmap[no >> 3] |= 0x80 >> (no & 7);

  const out = [{ kind: 4, number: 1, payload: bitmap }, s(2), s(3)];
  for (let i = 0; i < 30; i++) out.push({ kind: 5, number: i + 1, payload: names.slice(i * 320, (i + 1) * 320) });
  for (let i = 0; i < 15; i++) out.push({ kind: 6, number: i + 1, payload: nums.slice(i * 320, (i + 1) * 320) });
  return out;
}

// --- files ----------------------------------------------------------------------------
export const rawText = (lines) => lines.map((l) => l + "\r\n").join("");
export const blocksToRaw = (blocks) => rawText(blocks.map(dataLineText));
export function parseRaw(text) {
  return text.split(/\r?\n/).filter((l) => l.startsWith("DT")).map(parseDataLine);
}

// CSV in the official tool's format, as Shift_JIS bytes: CRLF, FLAG=1, unpadded memory No., trailing comma.
// The format has no quoting, so names with a comma, quote or line break are refused.
export function toCsv(entries) {
  const lines = [CSV_HEADER];
  for (const e of entries) {
    for (const [label, v] of [["名前", e.name], ["カナ", e.reading]]) {
      if (/[",\r\n]/.test(v)) throw new Error(`メモリ No ${pad3(e.memoryNo)} の${label}「${v}」に半角のカンマ・引用符・改行がある（CSV では扱えない）`);
    }
    const n = [...e.numbers, "", "", ""].slice(0, 3);
    lines.push(["1", String(e.memoryNo), e.name, e.reading, e.group, ...n].join(",") + ",");
  }
  return Uint8Array.from(lines.flatMap((l) => [...encodeSjis(l), 0x0d, 0x0a]));
}

function parseCsvRows(text) {
  const rows = [];
  let row = [], cell = "", q = false;
  text = text.replace(/^﻿/, "");
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

/** CSV file bytes -> text: UTF-8 (with or without BOM) first; the official tool writes Shift_JIS. */
export function decodeCsvBytes(bytes) {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { return new TextDecoder("shift_jis").decode(bytes); }
}

const normHead = (c) => c.trim().replace(/^\uFEFF/, "").replace(/[ \u3000]/g, "");

export function fromCsv(text) {
  const [head0, ...rows] = parseCsvRows(text);
  const head = (head0 ?? []).map(normHead);
  if (OKI_CSV_FIELDS.every((f, i) => head[i] === f)) {
    return rows.filter((r) => (r[0] ?? "").trim() === "1").map((r) => {
      if (!/^\d+$/.test((r[1] ?? "").trim())) throw new Error(`CSV のメモリ No「${r[1] ?? ""}」が数字でない`);
      return {
        memoryNo: Number(r[1].trim()),
        name: r[2] ?? "",
        reading: r[3] ?? "",
        group: (r[4] ?? "").trim(),
        numbers: [5, 6, 7].map((k) => (r[k] ?? "").trim()).filter(Boolean),
      };
    });
  }
  const missing = CSV_FIELDS.filter((f) => !head?.includes(f));
  if (missing.length) throw new Error(`CSV に列がない: ${missing.join(", ")}`);
  const col = Object.fromEntries(CSV_FIELDS.map((f) => [f, head.indexOf(f)]));
  return rows.map((r, i) => {
    const get = (f) => (r[col[f]] ?? "").trim();
    const memoryNo = Number(get("memory_no"));
    if (!/^\d+$/.test(get("memory_no"))) throw new Error(`CSV の ${i + 2} 行目: メモリ No が数字でない`);
    return {
      memoryNo,
      name: r[col.name] ?? "",
      reading: r[col.reading] ?? "",
      group: get("group"),
      numbers: ["number1", "number2", "number3"].map(get).filter(Boolean),
    };
  });
}
