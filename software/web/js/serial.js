// Web Serial link: line-oriented write/readLine with timeouts, for protocol.js.
import { BAUD } from "./protocol.js";

export class SerialLink {
  constructor(port, { onLine = () => {}, onSend = () => {} } = {}) {
    this.port = port;
    this.lines = [];
    this.waiters = [];
    this.buf = "";
    this.onLine = onLine;
    this.onSend = onSend;
    this.closed = false;
  }

  static async open({ baudRate = BAUD, ...hooks } = {}) {
    if (!("serial" in navigator)) throw new Error("このブラウザは Web Serial に対応していない（パソコンの Chrome・Edge・Opera を使う）");
    const port = await navigator.serial.requestPort();
    await port.open({ baudRate, dataBits: 8, parity: "none", stopBits: 1, flowControl: "none" });
    const link = new SerialLink(port, hooks);
    link.readLoop();
    return link;
  }

  /** What the page shows while connected. */
  get label() {
    const info = this.port.getInfo();
    return `接続中（VID ${info.usbVendorId?.toString(16) ?? "?"}・PID ${info.usbProductId?.toString(16) ?? "?"}）`;
  }

  async readLoop() {
    const dec = new TextDecoder("latin1");
    while (!this.closed && this.port.readable) {
      this.reader = this.port.readable.getReader();
      try {
        for (;;) {
          const { value, done } = await this.reader.read();
          if (done) break;
          this.buf += dec.decode(value, { stream: true });
          let i;
          while ((i = this.buf.indexOf("\r\n")) >= 0) {
            const line = this.buf.slice(0, i);
            this.buf = this.buf.slice(i + 2);
            this.onLine(line);
            const w = this.waiters.shift();
            if (w) w(line); else this.lines.push(line);
          }
        }
      } catch {
        // a read error (e.g. the cable was pulled) ends this reader; the loop retries while open
      } finally {
        this.reader.releaseLock();
      }
    }
  }

  /** Drop anything received before a new session starts. */
  clear() { this.lines = []; this.buf = ""; }

  async write(text) {
    const w = this.port.writable.getWriter();
    try { await w.write(new TextEncoder().encode(text + "\r\n")); } finally { w.releaseLock(); }
    this.onSend(text);
  }

  readLine(timeoutMs) {
    if (this.lines.length) return Promise.resolve(this.lines.shift());
    return new Promise((resolve) => {
      const waiter = (line) => { clearTimeout(timer); resolve(line); };
      const timer = setTimeout(() => {
        const i = this.waiters.indexOf(waiter);
        if (i >= 0) this.waiters.splice(i, 1);
        resolve(null);
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  async close() {
    this.closed = true;
    try { await this.reader?.cancel(); } catch { /* already closed */ }
    try { await this.port.close(); } catch { /* already closed */ }
  }
}
