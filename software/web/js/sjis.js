// Shift_JIS (Windows-31J) encoder built from the platform's decoder, so no table has to be shipped.
// The handset stores names in Shift_JIS; browsers can decode it but cannot encode it.

let encodeMap = null;

function buildMap() {
  const dec = new TextDecoder("shift_jis", { fatal: false });
  const map = new Map();
  // single bytes: ASCII and half-width katakana
  for (let b = 0x20; b <= 0x7e; b++) map.set(String.fromCharCode(b), [b]);
  for (let b = 0xa1; b <= 0xdf; b++) map.set(dec.decode(new Uint8Array([b])), [b]);
  // double bytes
  const leads = [];
  for (let b = 0x81; b <= 0x9f; b++) leads.push(b);
  for (let b = 0xe0; b <= 0xfc; b++) leads.push(b);
  for (const hi of leads) {
    for (let lo = 0x40; lo <= 0xfc; lo++) {
      if (lo === 0x7f) continue;
      const ch = dec.decode(new Uint8Array([hi, lo]));
      if (ch.length === 1 && ch !== "�" && !map.has(ch)) map.set(ch, [hi, lo]);
    }
  }
  return map;
}

/** Encode a string to Shift_JIS bytes. Throws on a character that has no Shift_JIS code. */
export function encodeSjis(text) {
  if (!encodeMap) encodeMap = buildMap();
  const out = [];
  for (const ch of text) {
    const code = encodeMap.get(ch);
    if (!code) throw new Error(`「${ch}」は Shift_JIS で書けない文字です`);
    out.push(...code);
  }
  return new Uint8Array(out);
}

export function decodeSjis(bytes) {
  return new TextDecoder("shift_jis").decode(bytes);
}

/** True if every character is a single byte (ASCII or half-width katakana). */
export function isHalfWidth(text) {
  return encodeSjis(text).length === [...text].length;
}
