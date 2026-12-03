// UI for reading and writing a UM7700 phonebook in the browser.
// Nothing leaves this page: no network requests, no browser storage.
import { readSession, writeSession } from "./protocol.js";
import { SerialLink } from "./serial.js";
import * as B from "./phonebook.js?v=20261203f";

const $ = (id) => document.getElementById(id);
const state = { link: null, entries: [], settings: null, rawLines: null, busy: false };
// browsers without Web Serial (Safari, Firefox, phones): the connect button stays off and a notice is shown
const hasSerial = "serial" in navigator && window.isSecureContext;

// --- log and status ---------------------------------------------------------------------
function log(msg) {
  const t = new Date().toLocaleTimeString("ja-JP", { hour12: false });
  $("log").textContent += `[${t}] ${msg}\n`;
  $("log").scrollTop = $("log").scrollHeight;
}
const short = (line) => (line.startsWith("DT") ? line.slice(0, 6) + "…" : line);
function status(msg, cls = "") { $("status").textContent = msg; $("status").className = cls; }

function refreshButtons() {
  const c = !!state.link, b = state.busy;
  $("connect").textContent = c ? "切断" : "接続";
  $("connect").disabled = b || !hasSerial;
  $("read").disabled = !c || b;
  $("write").disabled = !c || b || errorCount() > 0;
  $("save-csv").disabled = b || !state.entries.length;
  $("save-raw").disabled = b || !state.rawLines;
  $("add").disabled = b;
  $("clear-all").disabled = b || !state.entries.length;
  $("settings-state").textContent = state.settings
    ? "書き込みの準備ができています（設定の区画は、読み出したデータから写します）。"
    : "読み出さずに書き込むこともできます（設定の区画は既定の値で作ります）。書き込むと電話機の電話帳はまるごと置き換わるので、先にその電話機から読み出して、バックアップを保存しておくことを勧めます。";
  $("settings-state").className = state.settings ? "notice ready" : "notice todo";
}

// --- table ------------------------------------------------------------------------------
function errorCount() {
  let n = 0;
  const seen = new Set();
  for (const e of state.entries) {
    if (B.validateEntry(e).length || seen.has(e.memoryNo)) n++;
    seen.add(e.memoryNo);
  }
  return n;
}

function render() {
  const tbody = $("table").tBodies[0];
  tbody.replaceChildren();
  state.entries.sort((a, b) => a.memoryNo - b.memoryNo);
  const dup = new Set(), seen = new Set();
  for (const e of state.entries) { if (seen.has(e.memoryNo)) dup.add(e.memoryNo); seen.add(e.memoryNo); }
  for (const e of state.entries) tbody.appendChild(rowFor(e, dup));
  $("count").textContent = `${state.entries.length} 件`;
  const n = errorCount();
  $("errors").textContent = n ? `直す必要のある行が ${n} 行` : "";
  refreshButtons();
}

function rowFor(e, dup) {
  const tr = document.createElement("tr");
  const errs = B.validateEntry(e);
  if (dup.has(e.memoryNo)) errs.push("メモリ No. が重なっている");
  const cell = (cls, value, onChange, attrs = {}) => {
    const td = document.createElement("td");
    td.className = cls;
    const input = Object.assign(document.createElement("input"), { value, ...attrs });
    input.addEventListener("change", () => { onChange(input.value); render(); });
    td.appendChild(input);
    tr.appendChild(td);
    return input;
  };
  cell("no", B.pad3(e.memoryNo), (v) => { e.memoryNo = /^\d+$/.test(v) ? Number(v) : -1; }, { inputMode: "numeric" });
  cell("", e.name, (v) => { e.name = v; });
  cell("", e.reading, (v) => { e.reading = v; });
  cell("grp", e.group, (v) => { e.group = v.trim(); }, { maxLength: 1 });
  for (let k = 0; k < 3; k++) {
    cell("", e.numbers[k] ?? "", (v) => {
      const nums = [...e.numbers, "", "", ""].slice(0, 3);
      nums[k] = v.trim().toUpperCase();
      e.numbers = nums.filter(Boolean);
    });
  }
  const td = document.createElement("td");
  const del = Object.assign(document.createElement("button"), { textContent: "削除", type: "button" });
  del.onclick = () => { state.entries.splice(state.entries.indexOf(e), 1); render(); };
  td.appendChild(del);
  tr.appendChild(td);
  if (errs.length) {
    tr.querySelectorAll("input").forEach((i) => i.classList.add("bad"));
    const msg = document.createElement("div");
    msg.className = "msg";
    msg.textContent = errs.join("、");
    tr.children[1].appendChild(msg);
  }
  return tr;
}

$("add").onclick = () => {
  const used = new Set(state.entries.map((e) => e.memoryNo));
  let no = 0;
  while (used.has(no) && no < B.MAX_ENTRIES) no++;
  if (no >= B.MAX_ENTRIES) { status("300 件すべて使われているため、これ以上は追加できません", "ng"); return; }
  state.entries.push({ memoryNo: no, name: "", reading: "", group: "0", numbers: [] });
  render();
};

$("clear-all").onclick = () => {
  const n = state.entries.length;
  if (!n) return;
  if (!confirm(`表の ${n} 件をすべて削除します。\n電話機の電話帳は、書き込むまで変わりません。よろしいですか？`)) return;
  state.entries = [];
  render();
  status(`表の ${n} 件を削除しました`, "ok");
};

// --- connect / read / write ---------------------------------------------------------------
$("connect").onclick = async () => {
  if (state.link) {
    await state.link.close();
    state.link = null;
    $("port-state").textContent = "未接続";
    log("切断した");
    refreshButtons();
    return;
  }
  try {
    state.link = await SerialLink.open({ onLine: (l) => log(`受信 ${short(l)}`), onSend: (l) => log(`送信 ${short(l)}`) });
    const info = state.link.port.getInfo();
    $("port-state").textContent = `接続中（VID ${info.usbVendorId?.toString(16) ?? "?"}・PID ${info.usbProductId?.toString(16) ?? "?"}）`;
    log("接続した");
  } catch (e) {
    status(`接続できませんでした: ${e.message}`, "ng");
  }
  refreshButtons();
};

async function busy(fn) {
  state.busy = true; refreshButtons();
  try { await fn(); } finally { state.busy = false; refreshButtons(); }
}

$("read").onclick = () => busy(async () => {
  status("電話機で「電話帳転送」の「送信」を選択してください（2 分間待機します）");
  state.link.clear();
  try {
    const res = await readSession(state.link, { onProgress: (n) => status(`読み出し中… ${n} / 48`) });
    const book = B.decode(res.data);
    state.entries = book.entries;
    state.settings = book.settings;
    state.rawLines = res.lines;
    render();
    status(`${book.entries.length} 件を読み出しました。バックアップを保存してください。`, "ok");
  } catch (e) {
    status(`読み出せませんでした: ${e.message}`, "ng");
  }
});

$("write").onclick = () => {
  const dlg = $("confirm-write");
  $("confirm-count").textContent = `${state.entries.length} 件`;
  $("confirm-check").checked = false;
  $("confirm-ok").disabled = true;
  dlg.showModal();
};
$("confirm-check").onchange = () => { $("confirm-ok").disabled = !$("confirm-check").checked; };
$("confirm-write").addEventListener("close", () => {
  if ($("confirm-write").returnValue !== "ok") return;
  busy(async () => {
    let blocks;
    try { blocks = B.encode(state.entries, state.settings); }
    catch (e) { status(e.message, "ng"); return; }
    status("書き込み中です…（電話機を「受信」にしてください）");
    state.link.clear();
    try {
      await writeSession(state.link, blocks, { onProgress: (n) => status(`書き込み中… ${n} / 48`) });
      status(`書き込みを完了しました。電話機の画面に「${state.entries.length}件受信完了」と出ているか確認してください`, "ok");
    } catch (e) {
      status(`書き込めませんでした: ${e.message}`, "ng");
    }
  });
});

// --- files --------------------------------------------------------------------------------
function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
const stamp = () => new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);

$("save-csv").onclick = () => {
  try { download(`um7700-phonebook-${stamp()}.csv`, B.toCsv(state.entries), "text/csv"); }
  catch (e) { status(`CSV を保存できませんでした: ${e.message}`, "ng"); }
};
$("save-raw").onclick = () => download(`um7700-backup-${stamp()}.um7700.txt`, B.rawText(state.rawLines), "text/plain");

$("open-csv").onchange = async (ev) => {
  const f = ev.target.files[0];
  ev.target.value = "";
  if (!f) return;
  try {
    state.entries = B.fromCsv(B.decodeCsvBytes(new Uint8Array(await f.arrayBuffer())));
    render();
    status(`${f.name} を読み込みました（${state.entries.length} 件）`, "ok");
  } catch (e) { status(`CSV を開けませんでした: ${e.message}`, "ng"); }
};

$("open-raw").onchange = async (ev) => {
  const f = ev.target.files[0];
  ev.target.value = "";
  if (!f) return;
  try {
    const text = await f.text();
    const book = B.decode(B.parseRaw(text));
    state.entries = book.entries;
    state.settings = book.settings;
    state.rawLines = text.split(/\r?\n/).filter(Boolean);
    render();
    status(`バックアップ ${f.name} を読み込みました（${book.entries.length} 件）。書き込みにも、このファイルの設定の区画を使います`, "ok");
  } catch (e) { status(`バックアップを開けませんでした: ${e.message}`, "ng"); }
};

if (!hasSerial) $("no-serial").hidden = false;

window.addEventListener("beforeunload", (ev) => { if (state.entries.length) ev.preventDefault(); });
render();
