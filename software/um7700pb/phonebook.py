"""UM7700 phonebook: decode the DT blocks into entries and write CSV.

Block layout (measured, see spec/):
  DT04 01..03  settings (kept as raw bytes, meaning partly unknown)
  DT05 01..30  entries: 300 records x 32 bytes; the record index is the memory No. (000-299)
                 0-11  name  (Shift_JIS, NUL padded)
                 12-23 reading (half-width katakana, Shift_JIS, NUL padded)
                 24-29 index of number 1..3 in the DT06 table (uint16 little-endian, FFFF = none)
                 30    group No. as an ASCII digit
                 31    unknown (00)
  DT06 01..15  numbers: 300 records x 16 bytes
                 0-1   index of the owning entry (uint16 LE, FFFF = unused)
                 2-15  digits, 4 bits each, high nibble first:
                       1-9 = digit, A = 0, B = *, C = #, D = pause (P), 0 = end
"""
from __future__ import annotations

import csv
import io
from dataclasses import dataclass, field
from pathlib import Path

from .protocol import DataLine, ProtocolError

ENTRY_SIZE = 32
NUMBER_SIZE = 16
MAX_ENTRIES = 300
NONE16 = 0xFFFF

_DIGIT_DECODE = {**{i: str(i) for i in range(1, 10)}, 0xA: "0", 0xB: "*", 0xC: "#", 0xD: "P"}
_DIGIT_ENCODE = {v: k for k, v in _DIGIT_DECODE.items()}

CSV_FIELDS = ["memory_no", "name", "reading", "group", "number1", "number2", "number3"]
# Columns of the CSV that the official Windows tool (UM7700 電話帳編集ツール) reads and writes.
# Documented in its manual: rows other than FLAG=1 are ignored, and the header ends with a comma.
OKI_CSV_FIELDS = ["FLAG", "メモリNo", "名前", "カナ", "グループNo", "電話番号1", "電話番号2", "電話番号3"]
# The header line as the manual prints it (Ver1.1, p.29), with the trailing comma. The official
# tool is a Windows program, so its files are taken to be Shift_JIS with CRLF (not tested with the tool).
OKI_CSV_HEADER = "FLAG,メモリ No,名前,カナ,グループ No,電話番号 1,電話番号 2,電話番号 3,"
CSV_FORMATS = ("tool", "oki")


def decode_number(raw: bytes) -> str:
    out = []
    for byte in raw:
        for nib in (byte >> 4, byte & 0xF):
            if nib == 0:
                return "".join(out)
            if nib not in _DIGIT_DECODE:
                raise ProtocolError(f"unknown digit code {nib:X} in {raw.hex()}")
            out.append(_DIGIT_DECODE[nib])
    return "".join(out)


def encode_number(text: str, size: int = NUMBER_SIZE - 2) -> bytes:
    """Encode a number string (0-9 * # P) into the 4-bit digit field."""
    codes = []
    for ch in text.upper():
        if ch not in _DIGIT_ENCODE:
            raise ValueError(f"cannot store {ch!r} in a phone number: {text!r}")
        codes.append(_DIGIT_ENCODE[ch])
    if len(codes) > 24:
        raise ValueError(f"phone number longer than 24 digits: {text!r}")
    # Rules from the official tool's manual (not measured): no pause first, at most one pause.
    if codes and codes[0] == _DIGIT_ENCODE["P"]:
        raise ValueError(f"a phone number cannot start with a pause (P): {text!r}")
    if codes.count(_DIGIT_ENCODE["P"]) > 1:
        raise ValueError(f"a phone number can hold only one pause (P): {text!r}")
    codes.append(0)
    if len(codes) % 2:
        codes.append(0)
    raw = bytes((codes[i] << 4) | codes[i + 1] for i in range(0, len(codes), 2))
    return raw.ljust(size, b"\0")[:size]


@dataclass
class Entry:
    memory_no: int
    name: str
    reading: str
    group: str
    numbers: list[str] = field(default_factory=list)


@dataclass
class Phonebook:
    entries: list[Entry]
    raw_blocks: dict[tuple[int, int], bytes]  # (kind, number) -> payload, for exact write-back


def _concat(blocks: dict[tuple[int, int], bytes], kind: int) -> bytes:
    nums = sorted(n for k, n in blocks if k == kind)
    if not nums:
        raise ProtocolError(f"no DT{kind:02X} blocks received")
    if nums != list(range(1, len(nums) + 1)):
        raise ProtocolError(f"DT{kind:02X} blocks missing: got {nums}")
    return b"".join(blocks[(kind, n)] for n in nums)


def decode(data: list[DataLine]) -> Phonebook:
    blocks = {(d.kind, d.number): d.payload for d in data}
    names = _concat(blocks, 0x05)
    nums = _concat(blocks, 0x06)
    if len(names) != MAX_ENTRIES * ENTRY_SIZE or len(nums) != MAX_ENTRIES * NUMBER_SIZE:
        raise ProtocolError(f"unexpected table sizes: DT05 {len(names)}, DT06 {len(nums)}")

    bitmap = blocks.get((0x04, 1), b"")
    entries = []
    for i in range(MAX_ENTRIES):
        r = names[i * ENTRY_SIZE:(i + 1) * ENTRY_SIZE]
        # An unused record has no group digit at byte 30 and no name/reading
        # (its number references are 0000 or FFFF depending on its history).
        if r[30] == 0:
            if any(r[:24]):
                raise ProtocolError(f"entry {i:03d}: no group digit but not empty: {r.hex()}")
            continue
        refs = [int.from_bytes(r[24 + 2 * k:26 + 2 * k], "little") for k in range(3)]
        numbers = []
        for ref in refs:
            if ref == NONE16:
                continue
            if ref >= MAX_ENTRIES:
                raise ProtocolError(f"entry {i:03d}: number index {ref} out of range")
            nr = nums[ref * NUMBER_SIZE:(ref + 1) * NUMBER_SIZE]
            owner = int.from_bytes(nr[:2], "little")
            if owner != i:
                raise ProtocolError(f"entry {i:03d}: number {ref} belongs to entry {owner}")
            numbers.append(decode_number(nr[2:]))
        if bitmap and not bitmap[i // 8] & (0x80 >> (i % 8)):
            raise ProtocolError(f"entry {i:03d} has data but its bit in DT04-01 is clear")
        entries.append(Entry(
            memory_no=i,
            name=r[0:12].rstrip(b"\0").decode("cp932"),
            reading=r[12:24].rstrip(b"\0").decode("cp932"),
            group=chr(r[30]) if r[30] else "",
            numbers=numbers,
        ))
    return Phonebook(entries=entries, raw_blocks=blocks)


def write_csv(book: Phonebook, path: Path, bom: bool = True) -> None:
    """Write entries as CSV (UTF-8, with BOM by default so that Excel opens it correctly)."""
    with open(path, "w", encoding="utf-8-sig" if bom else "utf-8", newline="") as f:
        w = csv.DictWriter(f, fieldnames=CSV_FIELDS)
        w.writeheader()
        for e in book.entries:
            nums = (e.numbers + ["", "", ""])[:3]
            w.writerow({
                "memory_no": f"{e.memory_no:03d}",
                "name": e.name,
                "reading": e.reading,
                "group": e.group,
                "number1": nums[0],
                "number2": nums[1],
                "number3": nums[2],
            })


def oki_csv_bytes(entries: list[Entry]) -> bytes:
    """The official tool's CSV: Shift_JIS, CRLF, FLAG=1 on every row and a comma at the end of each line.

    The manual says a half-width comma in a name or kana makes the tool drop that data when it
    reads the file, and the format has no quoting, so such values are refused here.
    """
    lines = [OKI_CSV_HEADER]
    for e in entries:
        for label, value in (("name", e.name), ("reading", e.reading)):
            if any(c in value for c in ',"\r\n'):
                raise ValueError(f"memory_no {e.memory_no:03d}: {label} {value!r} contains a comma, quote or "
                                 "line break, which the official tool's CSV cannot hold")
        nums = (e.numbers + ["", "", ""])[:3]
        lines.append(",".join(["1", str(e.memory_no), e.name, e.reading, e.group, *nums]) + ",")
    return ("\r\n".join(lines) + "\r\n").encode("cp932")


def write_entries_csv(entries: list[Entry], path: Path, fmt: str = "tool", bom: bool = True) -> None:
    """Write entries in this tool's CSV format ("tool") or in the official tool's ("oki")."""
    if fmt == "oki":
        Path(path).write_bytes(oki_csv_bytes(entries))
    elif fmt == "tool":
        write_csv(Phonebook(entries=entries, raw_blocks={}), path, bom=bom)
    else:
        raise ValueError(f"unknown CSV format {fmt!r} (use one of {CSV_FORMATS})")


def write_raw(lines: list[bytes], path: Path) -> None:
    """Save the received lines exactly as they came (needed for write-back)."""
    with open(path, "wb") as f:
        for line in lines:
            f.write(line + b"\r\n")


def read_raw(path: Path) -> list[DataLine]:
    data = []
    for line in Path(path).read_bytes().split(b"\r\n"):
        if line.startswith(b"DT"):
            data.append(DataLine.parse(line))
    return data


# --- writing ------------------------------------------------------------------------
BITMAP_BYTES = (MAX_ENTRIES + 7) // 8  # 38


def used_bitmap(memory_nos: list[int], template: bytes) -> bytes:
    """DT04 block 01: one bit per memory No. (000 = MSB of byte 0) set when the entry is used.

    For example, no entries -> 00 and entries 000-002 -> E0. Measured: the handset ignores
    entries whose bit is clear. Bytes after the bitmap are copied from the template.
    """
    bits = bytearray(BITMAP_BYTES)
    for no in memory_nos:
        bits[no // 8] |= 0x80 >> (no % 8)
    return bytes(bits) + template[BITMAP_BYTES:]
def _check_text(value: str, label: str, size: int, halfwidth_only: bool) -> bytes:
    try:
        raw = value.encode("cp932")
    except UnicodeEncodeError as e:
        raise ValueError(f"{label} {value!r}: cannot be written in Shift_JIS ({e})") from e
    if len(raw) > size:
        raise ValueError(f"{label} {value!r}: {len(raw)} bytes, max {size}")
    if halfwidth_only and len(raw) != len(value):
        raise ValueError(f"{label} {value!r}: use half-width characters only (ｶﾀｶﾅ)")
    return raw.ljust(size, b"\0")


def _read_csv_text(path: Path) -> str:
    """UTF-8 (with or without BOM) first; the official tool writes Shift_JIS."""
    raw = Path(path).read_bytes()
    try:
        return raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        return raw.decode("cp932")


def _normalize_header(cell: str) -> str:
    return cell.strip().lstrip("\ufeff").replace(" ", "").replace("\u3000", "")


def read_csv(path: Path) -> list[Entry]:
    """Read and validate a CSV: the format of write_csv(), or the official tool's format."""
    rows = list(csv.reader(io.StringIO(_read_csv_text(path), newline="")))
    rows = [r for r in rows if any(c.strip() for c in r)]
    if not rows:
        raise ValueError(f"{path}: empty CSV")
    head = [_normalize_header(c) for c in rows[0]]
    if head[:len(OKI_CSV_FIELDS)] == OKI_CSV_FIELDS:
        # FLAG, memory No., name, kana, group, number 1..3 (by position)
        records = [(n, dict(zip(CSV_FIELDS, r[1:8] + [""] * (8 - len(r)))))
                   for n, r in enumerate(rows[1:], start=2) if r and r[0].strip() == "1"]
    else:
        missing = set(CSV_FIELDS) - set(head)
        if missing:
            raise ValueError(f"CSV columns missing: {sorted(missing)}")
        col = {f: head.index(f) for f in CSV_FIELDS}
        records = [(n, {f: (r[col[f]] if col[f] < len(r) else "") for f in CSV_FIELDS})
                   for n, r in enumerate(rows[1:], start=2)]

    entries: list[Entry] = []
    seen: set[int] = set()
    for line_no, row in records:
        where = f"{path}:{line_no}"
        try:
            no = int(row["memory_no"])
        except ValueError:
            raise ValueError(f"{where}: memory_no {row['memory_no']!r} is not a number") from None
        if not 0 <= no < MAX_ENTRIES or no in seen:
            raise ValueError(f"{where}: memory_no {no} out of range or duplicated")
        seen.add(no)
        group = row["group"].strip()
        if group not in "0123456789" or len(group) != 1:
            raise ValueError(f"{where}: group {group!r} must be one digit 0-9")
        # Numbers are packed to the front, so number 2 never exists without number 1.
        numbers = [row[k].strip() for k in ("number1", "number2", "number3") if row[k].strip()]
        if not numbers:
            raise ValueError(f"{where}: no phone number (number1 is required)")
        e = Entry(no, row["name"], row["reading"], group, numbers)
        try:
            _check_text(e.name, "name", 12, False)
            _check_text(e.reading, "reading", 12, True)
            for n in numbers:
                encode_number(n)
        except ValueError as err:
            raise ValueError(f"{where}: {err}") from None
        entries.append(e)
    return sorted(entries, key=lambda e: e.memory_no)


def encode(entries: list[Entry], settings: dict[tuple[int, int], bytes]) -> list[DataLine]:
    """Build the DT04/05/06 blocks for a write.

    settings: the DT04 blocks taken from a read of the same model (meaning partly unknown,
    so they are copied as they are).
    """
    # An unused record as a freshly reset handset sends it: no text, no numbers (FFFF x 3).
    empty = b"\0" * 24 + b"\xff" * 6 + b"\0\0"
    names = bytearray(empty * MAX_ENTRIES)
    nums = bytearray()
    for e in entries:
        refs = []
        for text in e.numbers:
            refs.append(len(nums) // NUMBER_SIZE)
            nums += e.memory_no.to_bytes(2, "little") + encode_number(text)
        rec = _check_text(e.name, "name", 12, False) + _check_text(e.reading, "reading", 12, True)
        for k in range(3):
            rec += (refs[k] if k < len(refs) else NONE16).to_bytes(2, "little")
        rec += e.group.encode("ascii") + b"\0"
        names[e.memory_no * ENTRY_SIZE:(e.memory_no + 1) * ENTRY_SIZE] = rec
    if len(nums) > MAX_ENTRIES * NUMBER_SIZE:
        raise ValueError("more than 300 phone numbers in total")
    while len(nums) < MAX_ENTRIES * NUMBER_SIZE:
        nums += b"\xff\xff" + b"\0" * (NUMBER_SIZE - 2)

    hdr = sorted(n for k, n in settings if k == 0x04)
    if hdr != [1, 2, 3]:
        raise ProtocolError(f"settings must have DT04 blocks 1-3, got {hdr}")
    out = [DataLine(0x04, 1, used_bitmap([e.memory_no for e in entries], settings[(0x04, 1)]))]
    out += [DataLine(0x04, n, settings[(0x04, n)]) for n in (2, 3)]
    out += [DataLine(0x05, i + 1, bytes(names[i * 320:(i + 1) * 320])) for i in range(30)]
    out += [DataLine(0x06, i + 1, bytes(nums[i * 320:(i + 1) * 320])) for i in range(15)]
    return out
