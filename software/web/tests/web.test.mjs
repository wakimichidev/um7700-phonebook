// node --test software/web/tests   (dummy data only; never put a real phonebook here)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import * as P from "../js/protocol.js";
import * as B from "../js/phonebook.js";
import { encodeSjis, decodeSjis } from "../js/sjis.js";

const here = dirname(fileURLToPath(import.meta.url));

const ENTRIES = [
  { memoryNo: 0, name: "ダミー太郎", reading: "ﾀﾞﾐｰﾀﾛｳ", group: "0", numbers: ["1234"] },
  { memoryNo: 2, name: "試験", reading: "ｼｹﾝ", group: "1", numbers: ["0120*#", "09000000000", "1P2"] },
  { memoryNo: 299, name: "ABCDEFGHIJKL", reading: "ｶﾞｷﾞｸﾞｹﾞｺﾞﾊﾟ", group: "9", numbers: ["123456789012345678901234"] },
];
const SETTINGS = [
  { kind: 4, number: 1, payload: new Uint8Array([...new Array(38).fill(0), 0xff]) },
  { kind: 4, number: 2, payload: new Uint8Array(300).fill(0xff) },
  { kind: 4, number: 3, payload: new Uint8Array(300).fill(0xff) },
];

test("checksum rule and the ST0409 exception", () => {
  for (const l of ["ST030300CD", "ST0108", "ST0209", "SP0104", "SP0205", "AK04F0", "AK05F1", "AK06F2", "NK04FD"]) assert.ok(P.verifyLine(l), l);
  assert.ok(!P.verifyLine("ST0409"));
});

test("Shift_JIS encode matches the decoder", () => {
  for (const s of ["電話帳試験六", "ﾃﾞﾝﾜﾁｮｳ", "ABC123", "ダミー"]) assert.equal(decodeSjis(encodeSjis(s)), s);
  assert.equal(encodeSjis("ｶﾞ").length, 2);
  assert.throws(() => encodeSjis("😀"));
});

test("number codec", () => {
  assert.equal(P.hex(B.encodeNumber("0120*#").slice(0, 3)), "A12ABC");
  assert.equal(P.hex(B.encodeNumber("1P2").slice(0, 2)), "1D20");
  assert.equal(P.hex(B.encodeNumber("2040").slice(0, 2)), "2A4A");
  for (const n of ["2040", "0120*#", "1P2", "123456789012345678901234"]) assert.equal(B.decodeNumber(B.encodeNumber(n)), n);
  assert.throws(() => B.encodeNumber("1234567890123456789012345"));
});

test("encode -> decode round trip, bitmap", () => {
  const blocks = B.encode(ENTRIES, SETTINGS);
  assert.equal(blocks.length, 48);
  assert.equal(blocks[0].payload[0], 0xa0); // 000 and 002
  assert.equal(blocks[0].payload[37], 0x10); // 299
  assert.deepEqual(B.decode(blocks).entries, ENTRIES);
});

test("validation", () => {
  const bad = (over) => B.validateEntry({ ...ENTRIES[0], ...over });
  assert.match(bad({ name: "あいうえおかき" }).join(), /14 バイト/);
  assert.match(bad({ reading: "アイ" }).join(), /半角カナ/);
  assert.match(bad({ group: "X" }).join(), /グループ/);
  assert.match(bad({ numbers: ["12a"] }).join(), /使えない/);
  assert.match(bad({ group: "" }).join(), /グループ/);
  assert.match(bad({ numbers: [] }).join(), /電話番号 1/);
  assert.match(bad({ numbers: ["P12"] }).join(), /先頭/);
  assert.match(bad({ numbers: ["1P2P3"] }).join(), /1 個まで/);
  assert.deepEqual(bad({}), []);
});

test("official tool's CSV (Shift_JIS and UTF-8)", () => {
  const csv = "FLAG,メモリ No,名前,カナ,グループ No,電話番号 1,電話番号 2,電話番号 3,\r\n"
    + "1,0,ダミー太郎,ﾀﾞﾐｰ ﾀﾛｳ,1,10001,,,\r\n"
    + "0,1,捨てる件,ｽﾃﾙ,1,10002,,,\r\n"
    + "1,2,試験,ｼｹﾝ,3,0120*#,1P2,,\r\n";
  const want = [
    { memoryNo: 0, name: "ダミー太郎", reading: "ﾀﾞﾐｰ ﾀﾛｳ", group: "1", numbers: ["10001"] },
    { memoryNo: 2, name: "試験", reading: "ｼｹﾝ", group: "3", numbers: ["0120*#", "1P2"] },
  ];
  const sjis = Uint8Array.from(csv.split("\r\n").flatMap((l) => [...encodeSjis(l), 0x0d, 0x0a]));
  assert.deepEqual(B.fromCsv(B.decodeCsvBytes(sjis)), want);
  assert.deepEqual(B.fromCsv(B.decodeCsvBytes(new TextEncoder().encode(csv))), want);
});

test("CSV writing (the official tool's format)", () => {
  const entries = [
    { memoryNo: 0, name: "ダミー太郎", reading: "ﾀﾞﾐｰ ﾀﾛｳ", group: "1", numbers: ["10001"] },
    { memoryNo: 2, name: "試験", reading: "ｼｹﾝ", group: "3", numbers: ["0120*#", "1P2"] },
  ];
  const bytes = B.toCsv(entries);
  const want = ["FLAG,メモリ No,名前,カナ,グループ No,電話番号 1,電話番号 2,電話番号 3,",
    "1,0,ダミー太郎,ﾀﾞﾐｰ ﾀﾛｳ,1,10001,,,", "1,2,試験,ｼｹﾝ,3,0120*#,1P2,,"];
  assert.deepEqual(bytes, Uint8Array.from(want.flatMap((l) => [...encodeSjis(l), 0x0d, 0x0a])));
  assert.deepEqual(B.fromCsv(B.decodeCsvBytes(bytes)), entries);
  assert.throws(() => B.toCsv([{ ...entries[0], name: "山田,花子" }]), /カンマ/);
  // the same bytes as phonebook.csv_bytes()
  const py = execFileSync(process.env.PYTHON ?? "python3", ["-c", `
import sys
sys.path.insert(0, ${JSON.stringify(join(here, "../.."))})
from um7700pb import phonebook
es = [phonebook.Entry(0, "ダミー太郎", "ﾀﾞﾐｰ ﾀﾛｳ", "1", ["10001"]), phonebook.Entry(2, "試験", "ｼｹﾝ", "3", ["0120*#", "1P2"])]
sys.stdout.buffer.write(phonebook.csv_bytes(es))
`]);
  assert.deepEqual(new Uint8Array(py), bytes);
});

test("CSV round trip", () => {
  assert.deepEqual(B.fromCsv(B.decodeCsvBytes(B.toCsv(ENTRIES))), ENTRIES);
});

test("same bytes as the Python implementation", () => {
  const csv = B.decodeCsvBytes(B.toCsv(ENTRIES));
  const settingsRaw = B.blocksToRaw(SETTINGS);
  const py = execFileSync(process.env.PYTHON ?? "python3", ["-c", `
import sys, pathlib, tempfile
sys.path.insert(0, ${JSON.stringify(join(here, "../.."))})
from um7700pb import phonebook
d = pathlib.Path(tempfile.mkdtemp())
(d/"a.csv").write_text(sys.argv[1], encoding="utf-8")
(d/"s.txt").write_bytes(sys.argv[2].encode())
blocks = phonebook.encode(phonebook.read_csv(d/"a.csv"), {(x.kind, x.number): x.payload for x in phonebook.read_raw(d/"s.txt")})
sys.stdout.write("".join(b.to_line().decode() for b in blocks))
`, csv.replace(/^﻿/, ""), settingsRaw], { encoding: "utf-8" });
  assert.equal(B.blocksToRaw(B.encode(ENTRIES, SETTINGS)), py);
});

test("encode without settings uses the default DT04", () => {
  const blocks = B.encode(ENTRIES);
  assert.deepEqual(blocks, B.encode(ENTRIES, null));
  assert.deepEqual(blocks, B.encode(ENTRIES, B.defaultSettings()));
  assert.equal(blocks[0].payload.length, 39);
  assert.equal(blocks[0].payload[0], 0xa0);
  assert.equal(blocks[0].payload[38], 0x00);
  for (const k of [1, 2]) assert.ok(blocks[k].payload.length === 300 && blocks[k].payload.every((x) => x === 0xff));
  assert.deepEqual(B.decode(blocks).entries, ENTRIES);
});

test("encode refuses DT04 blocks of the wrong size", () => {
  const bad = B.defaultSettings();
  bad[1] = { kind: 4, number: 2, payload: new Uint8Array(299).fill(0xff) };
  assert.throws(() => B.encode(ENTRIES, bad));
});

test("default DT04: same bytes as the Python implementation", () => {
  const csv = B.decodeCsvBytes(B.toCsv(ENTRIES));
  const py = execFileSync(process.env.PYTHON ?? "python3", ["-c", `
import sys, pathlib, tempfile
sys.path.insert(0, ${JSON.stringify(join(here, "../.."))})
from um7700pb import phonebook
d = pathlib.Path(tempfile.mkdtemp())
(d/"a.csv").write_text(sys.argv[1], encoding="utf-8")
blocks = phonebook.encode(phonebook.read_csv(d/"a.csv"))
sys.stdout.write("".join(b.to_line().decode() for b in blocks))
`, csv.replace(/^﻿/, "")], { encoding: "utf-8" });
  assert.equal(B.blocksToRaw(B.encode(ENTRIES)), py);
});

// --- sessions against fake handsets -------------------------------------------------------
class FakeLink {
  constructor(respond) { this.queue = []; this.sent = []; this.respond = respond; }
  async write(text) { this.sent.push(text); for (const r of this.respond(text, this) ?? []) this.queue.push(r); }
  async readLine() { return this.queue.length ? this.queue.shift() : null; }
}

test("read session against a sending handset (one NK on the first data line)", async () => {
  const blocks = B.encode(ENTRIES, SETTINGS);
  const script = [...blocks.map(P.dataLineText), "SP0104"];
  let corrupted = false;
  const link = new FakeLink((text) => {
    if (text === "ST0409") return ["ST0108"];
    if (text === "ST0209" || text.startsWith("AK")) return [script.shift()];
    if (text.startsWith("NK")) return [script.shift()];
    return [];
  });
  // first data line arrives corrupted once
  const first = script[0];
  script.unshift(first.slice(0, -2) + "00");
  link.queue.push("ST030300CD");
  const res = await P.readSession(link);
  assert.equal(res.data.length, 48);
  assert.ok(link.sent.includes("NK04FD"));
  assert.equal(link.sent.at(-1), "SP0104");
  assert.deepEqual(B.decode(res.data).entries, ENTRIES);
});

test("write session against a receiving handset", async () => {
  let ignore = 1, nkOnce = true;
  const got = [];
  const link = new FakeLink((text) => {
    got.push(text);
    if (ignore) { ignore--; return []; }
    if (text.startsWith("ST03")) return ["ST0409"];
    if (text.startsWith("ST01")) return ["ST0209"];
    if (text.startsWith("DT")) {
      if (nkOnce) { nkOnce = false; return [P.withChecksum("NK" + text.slice(2, 4))]; }
      assert.ok(P.verifyLine(text));
      return [P.withChecksum("AK" + text.slice(2, 4))];
    }
    if (text.startsWith("SP01")) return ["SP0104"];
    return [];
  });
  await P.writeSession(link, B.encode(ENTRIES, SETTINGS));
  assert.deepEqual(got.slice(0, 3), ["ST030300CD", "ST030300CD", "ST0108"]);
  assert.equal(got.filter((t) => t.startsWith("DT")).length, 49);
  assert.equal(got.at(-1), "SP0104");
});

test("write session aborts with SP0205 on a wrong reply", async () => {
  const link = new FakeLink((text) => {
    if (text.startsWith("ST03")) return ["ST0409"];
    if (text.startsWith("ST01")) return ["ST0209"];
    if (text.startsWith("DT")) return ["XX0000"];
    return [];
  });
  await assert.rejects(P.writeSession(link, B.encode(ENTRIES, SETTINGS)), P.ProtocolError);
  assert.equal(link.sent.at(-1), "SP0205");
});

test("reading: full-width kana and hiragana become half-width kana", () => {
  assert.equal(B.toHalfWidthKana("ダミータロウ"), "ﾀﾞﾐｰﾀﾛｳ");
  assert.equal(B.toHalfWidthKana("がぎぐげごぱ"), "ｶﾞｷﾞｸﾞｹﾞｺﾞﾊﾟ");
  assert.equal(B.toHalfWidthKana("ヴァ　ＡＢ１"), "ｳﾞｧ AB1");
  assert.equal(B.toHalfWidthKana("ｼｹﾝ"), "ｼｹﾝ");            // already half-width: unchanged
  assert.equal(B.toHalfWidthKana("ヮ漢"), "ヮ漢");           // no half-width form: left for validation
  assert.ok(B.validateEntry({ memoryNo: 1, name: "x", reading: B.toHalfWidthKana("ばっちり"), group: "0", numbers: ["1"] }).length === 0);
});
