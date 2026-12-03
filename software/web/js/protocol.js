// UM7700 phonebook transfer protocol (see spec/protocol.md).
// The sessions talk to a "link": { write(text): Promise, readLine(timeoutMs): Promise<string|null> }.

export const BAUD = 122500;

export function checksum(text) {
  let s = 0;
  for (let i = 0; i < text.length; i++) s = (s + text.charCodeAt(i)) & 0xff;
  return s.toString(16).toUpperCase().padStart(2, "0");
}
export const withChecksum = (body) => body + checksum(body);
export const verifyLine = (line) => line.length >= 4 && checksum(line.slice(0, -2)) === line.slice(-2).toUpperCase();

export class ProtocolError extends Error {}

export function hex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).toUpperCase().padStart(2, "0")).join("");
}
export function unhex(text) {
  if (text.length % 2 || /[^0-9A-Fa-f]/.test(text)) throw new ProtocolError(`16 進でない中身: ${text.slice(0, 16)}…`);
  const out = new Uint8Array(text.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(text.substr(i * 2, 2), 16);
  return out;
}

/** A DT line: kind (4, 5, 6), number (1-based), payload bytes. */
export function parseDataLine(line) {
  if (!line.startsWith("DT") || line.length < 8) throw new ProtocolError(`データの行ではない: ${line.slice(0, 12)}`);
  if (!verifyLine(line)) throw new ProtocolError(`チェックサムが合わない: ${line.slice(0, 8)}…`);
  return { kind: parseInt(line.slice(2, 4), 16), number: parseInt(line.slice(4, 6), 10), payload: unhex(line.slice(6, -2)) };
}
export function dataLineText(d) {
  return withChecksum(`DT${d.kind.toString(16).toUpperCase().padStart(2, "0")}${String(d.number).padStart(2, "0")}${hex(d.payload)}`);
}
const kindText = (line) => line.slice(2, 4);

/**
 * Read: the handset is in "send" mode and this program answers as the receiving handset.
 * Returns { lines, data } where lines are every received line (for a raw backup).
 */
export async function readSession(link, { startTimeoutMs = 120000, idleTimeoutMs = 15000, onProgress = () => {} } = {}) {
  const lines = [], data = [];
  let started = false, naks = 0;
  for (;;) {
    const line = await link.readLine(started ? idleTimeoutMs : startTimeoutMs);
    if (line === null) {
      throw new ProtocolError(started ? "転送の途中で電話機からの行が止まった" : "電話機からの呼びかけがない（電話機で「送信」を押す）");
    }
    started = true;
    lines.push(line);
    if (line.startsWith("ST03")) await link.write("ST0409");
    else if (line.startsWith("ST01")) await link.write("ST0209");
    else if (line.startsWith("DT")) {
      if (!verifyLine(line)) {
        if (++naks > 10) throw new ProtocolError("チェックサムの誤りが多すぎる");
        await link.write(withChecksum("NK" + kindText(line)));
        continue;
      }
      data.push(parseDataLine(line));
      onProgress(data.length);
      await link.write(withChecksum("AK" + kindText(line)));
    } else if (line.startsWith("SP01")) {
      await link.write("SP0104");
      return { lines, data };
    } else if (line.startsWith("SP")) {
      throw new ProtocolError(`電話機が転送を中止した（${line}）`);
    } else {
      throw new ProtocolError(`知らない行: ${line.slice(0, 16)}`);
    }
  }
}

/**
 * Write: the handset is in "receive" mode and this program sends as the sending handset.
 * On any problem it sends SP0205, which makes the handset discard everything.
 */
export async function writeSession(link, data, { tries = 4, intervalMs = 5000, replyTimeoutMs = 3000, nakRetries = 3, onProgress = () => {} } = {}) {
  const expect = async (sent, prefix, timeoutMs) => {
    const got = await link.readLine(timeoutMs);
    if (got === null) return null;
    if (!got.startsWith(prefix)) throw new ProtocolError(`${sent.slice(0, 8)} に ${prefix} を待ったが ${got} が返った`);
    return got;
  };
  try {
    let ok = false;
    for (let i = 0; i < tries && !ok; i++) {
      await link.write("ST030300CD");
      ok = (await expect("ST030300CD", "ST04", intervalMs)) !== null;
    }
    if (!ok) throw new ProtocolError("電話機が返事をしない（電話機で「受信」を押す）");
    await link.write("ST0108");
    if ((await expect("ST0108", "ST02", replyTimeoutMs)) === null) throw new ProtocolError("ST0108 に返事がない");
    let n = 0;
    for (const d of data) {
      const text = dataLineText(d);
      const k = kindText(text);
      let done = false;
      for (let attempt = 0; attempt <= nakRetries && !done; attempt++) {
        await link.write(text);
        const got = await link.readLine(replyTimeoutMs);
        if (got === null) throw new ProtocolError(`${text.slice(0, 6)} に返事がない`);
        if (got.startsWith("AK" + k)) done = true;
        else if (!got.startsWith("NK" + k)) throw new ProtocolError(`${text.slice(0, 6)} に AK${k} を待ったが ${got} が返った`);
      }
      if (!done) throw new ProtocolError(`${text.slice(0, 6)} が ${nakRetries + 1} 回とも NK だった`);
      onProgress(++n);
    }
    await link.write("SP0104");
    if ((await expect("SP0104", "SP01", replyTimeoutMs)) === null) throw new ProtocolError("SP0104 に返事がない");
  } catch (e) {
    try { await link.write("SP0205"); } catch { /* the port may be gone */ }
    throw e;
  }
}
