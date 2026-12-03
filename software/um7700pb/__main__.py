"""Command line: python -m um7700pb read --port /dev/cu.usbserial-XXXX --out phonebook.csv

  read    wait for the handset's "send", answer it, save the raw lines and a CSV
  decode  convert a saved raw file to CSV again (no handset needed)
"""
from __future__ import annotations

import argparse
import logging
import sys
from datetime import datetime
from pathlib import Path

from . import phonebook, protocol


def _open_serial(port: str):
    try:
        import serial  # pyserial
    except ImportError:
        sys.exit("pyserial is required: pip install pyserial")
    try:
        return serial.Serial(port, protocol.BAUD, bytesize=8, parity="N", stopbits=1, timeout=0.01)
    except serial.SerialException as e:
        sys.exit(f"cannot open {port}: {e}")


def cmd_read(a: argparse.Namespace) -> int:
    out = Path(a.out)
    raw_path = Path(a.raw) if a.raw else out.with_suffix(".um7700.txt")
    for p in (out, raw_path):
        if p.exists() and not a.force:
            sys.exit(f"{p} already exists (use --force to overwrite)")
    print(f"Waiting up to {a.timeout:.0f} s. Press 'send' (phonebook transfer) on the handset now.")
    with _open_serial(a.port) as ser:
        try:
            res = protocol.run_read_session(ser, timeout=a.timeout)
        except (TimeoutError, protocol.ProtocolError) as e:
            print(f"error: {e}", file=sys.stderr)
            return 1
    phonebook.write_raw(res.lines, raw_path)
    book = phonebook.decode(res.data)
    phonebook.write_entries_csv(book.entries, out, a.format, bom=not a.no_bom)
    print(f"{len(book.entries)} entries -> {out} (raw lines -> {raw_path})")
    return 0


def cmd_decode(a: argparse.Namespace) -> int:
    out = Path(a.out)
    if out.exists() and not a.force:
        sys.exit(f"{out} already exists (use --force to overwrite)")
    book = phonebook.decode(phonebook.read_raw(Path(a.raw)))
    phonebook.write_entries_csv(book.entries, out, a.format, bom=not a.no_bom)
    print(f"{len(book.entries)} entries -> {out}")
    return 0


def cmd_convert(a: argparse.Namespace) -> int:
    out = Path(a.out)
    if out.exists() and not a.force:
        sys.exit(f"{out} already exists (use --force to overwrite)")
    entries = phonebook.read_csv(Path(a.csv))
    phonebook.write_entries_csv(entries, out, a.format, bom=not a.no_bom)
    print(f"{len(entries)} entries -> {out} ({a.format} format)")
    return 0


def _do_write(a: argparse.Namespace, data: list) -> int:
    if a.dry_run:
        phonebook.write_raw([d.to_line()[:-2] for d in data], Path(a.dry_run))
        print(f"dry run: {len(data)} lines -> {a.dry_run} (nothing sent)")
        return 0
    if not a.yes:
        sys.exit("This OVERWRITES the handset's phonebook. Read a backup first, then add --yes.")
    print("Put the handset in 'receive' (phonebook transfer) mode now. Sending...")
    with _open_serial(a.port) as ser:
        try:
            protocol.run_write_session(ser, data)
        except (TimeoutError, protocol.ProtocolError) as e:
            print(f"error: {e} (sent SP0205 to abort)", file=sys.stderr)
            return 1
    print(f"done: {len(data)} blocks sent and acknowledged")
    return 0


def cmd_write(a: argparse.Namespace) -> int:
    entries = phonebook.read_csv(Path(a.csv))
    settings = {(d.kind, d.number): d.payload for d in phonebook.read_raw(Path(a.settings))}
    data = phonebook.encode(entries, settings)
    print(f"{len(entries)} entries from {a.csv}")
    return _do_write(a, data)


def cmd_write_raw(a: argparse.Namespace) -> int:
    data = phonebook.read_raw(Path(a.raw))
    phonebook.decode(data)  # validate before sending
    return _do_write(a, data)


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="um7700pb", description=__doc__.splitlines()[0])
    p.add_argument("-v", "--verbose", action="store_true")
    sub = p.add_subparsers(dest="cmd", required=True)

    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    r = sub.add_parser("read", help="read the phonebook from the handset")
    r.add_argument("--port", required=True, help="e.g. /dev/cu.usbserial-XXXX")
    r.add_argument("--out", default=f"phonebook-{stamp}.csv")
    r.add_argument("--raw", help="where to save the raw lines (default: <out>.um7700.txt)")
    r.add_argument("--timeout", type=float, default=120.0)
    r.add_argument("--no-bom", action="store_true", help="write CSV without the UTF-8 BOM")
    r.add_argument("--format", choices=phonebook.CSV_FORMATS, default="tool",
                   help="tool: this tool's CSV (UTF-8); oki: the official tool's CSV (Shift_JIS)")
    r.add_argument("--force", action="store_true")
    r.set_defaults(func=cmd_read)

    d = sub.add_parser("decode", help="convert a saved raw file to CSV")
    d.add_argument("raw")
    d.add_argument("--out", required=True)
    d.add_argument("--no-bom", action="store_true")
    d.add_argument("--format", choices=phonebook.CSV_FORMATS, default="tool")
    d.add_argument("--force", action="store_true")
    d.set_defaults(func=cmd_decode)

    c = sub.add_parser("convert", help="convert a CSV between this tool's format and the official tool's")
    c.add_argument("csv", help="either format (read_csv detects it)")
    c.add_argument("--out", required=True)
    c.add_argument("--format", choices=phonebook.CSV_FORMATS, required=True, help="format of --out")
    c.add_argument("--no-bom", action="store_true")
    c.add_argument("--force", action="store_true")
    c.set_defaults(func=cmd_convert)

    w = sub.add_parser("write", help="write a CSV to the handset (overwrites its phonebook)")
    w.add_argument("--port")
    w.add_argument("--csv", required=True)
    w.add_argument("--settings", required=True,
                   help="a raw file from 'read' of the same model; its DT04 blocks are reused")
    w.add_argument("--yes", action="store_true")
    w.add_argument("--dry-run", metavar="RAW_OUT", help="only build the lines and save them")
    w.set_defaults(func=cmd_write)

    wr = sub.add_parser("write-raw", help="send a raw file from 'read' back as it is")
    wr.add_argument("raw")
    wr.add_argument("--port")
    wr.add_argument("--yes", action="store_true")
    wr.add_argument("--dry-run", metavar="RAW_OUT")
    wr.set_defaults(func=cmd_write_raw)

    a = p.parse_args(argv)
    if getattr(a, "port", None) is None and not getattr(a, "dry_run", None) and a.cmd not in ("decode", "convert"):
        p.error("--port is required")
    logging.basicConfig(level=logging.DEBUG if a.verbose else logging.WARNING,
                        format="%(asctime)s %(levelname)s %(message)s")
    return a.func(a)


if __name__ == "__main__":
    sys.exit(main())
