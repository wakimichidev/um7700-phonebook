"""Tests with synthetic (dummy) data only. Never put a real phonebook here."""
from __future__ import annotations

import csv
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from um7700pb import phonebook, protocol  # noqa: E402
from um7700pb.protocol import DataLine  # noqa: E402


# --- lines observed on the wire (no personal data) ---------------------------------
@pytest.mark.parametrize("line", [b"ST030300CD", b"ST0108", b"SP0205", b"SP0104", b"ST0209", b"AK04F0",
                                  b"AK05F1", b"AK06F2"])
def test_checksum_rule(line):
    assert protocol.verify_line(line)


def test_st0409_is_the_known_exception():
    assert not protocol.verify_line(b"ST0409")


def test_dt_header_line_roundtrip():
    raw = b"DT0401E0" + b"00" * 37 + b"FF3E"
    dl = DataLine.parse(raw)
    assert (dl.kind, dl.number, len(dl.payload)) == (4, 1, 39)
    assert dl.to_line() == raw + b"\r\n"


# --- digit codec --------------------------------------------------------------------
@pytest.mark.parametrize("text,raw", [
    ("0120*#", "a12abc"),
    ("09012345678", "a9a12345678" + "0"),
    ("1P2", "1d20"),
    ("2040", "2a4a"),
])
def test_number_codec(text, raw):
    enc = phonebook.encode_number(text)
    assert enc.hex().startswith(raw)
    assert phonebook.decode_number(enc) == text


# --- a synthetic phonebook ----------------------------------------------------------
def _entry(name: str, reading: str, refs: list[int], group: str) -> bytes:
    r = name.encode("cp932").ljust(12, b"\0") + reading.encode("cp932").ljust(12, b"\0")
    for k in range(3):
        r += (refs[k] if k < len(refs) else 0xFFFF).to_bytes(2, "little")
    return r + group.encode("ascii") + b"\0"


def _number(owner: int, text: str) -> bytes:
    return owner.to_bytes(2, "little") + phonebook.encode_number(text)


def _book_lines() -> list[DataLine]:
    names = bytearray(300 * 32)
    nums = bytearray()
    names[0:32] = _entry("ダミー太郎", "ﾀﾞﾐｰﾀﾛｳ", [0], "0")
    names[2 * 32:3 * 32] = _entry("試験", "ｼｹﾝ", [1, 2, 3], "1")
    names[3 * 32 + 24:3 * 32 + 30] = b"\xff" * 6  # a deleted record keeps FFFF references
    nums += _number(0, "1234")
    nums += _number(2, "0120*#") + _number(2, "09000000000") + _number(2, "1P2")
    for _ in range(300 - 4):
        nums += b"\xff\xff" + b"\0" * 14
    lines = [DataLine(4, 1, phonebook.used_bitmap([0, 2], b"\0" * 38 + b"\xff")),
             DataLine(4, 2, b"\xff" * 300), DataLine(4, 3, b"\xff" * 300)]
    lines += [DataLine(5, i + 1, bytes(names[i * 320:(i + 1) * 320])) for i in range(30)]
    lines += [DataLine(6, i + 1, bytes(nums[i * 320:(i + 1) * 320])) for i in range(15)]
    return lines


def test_decode_synthetic_book():
    book = phonebook.decode(_book_lines())
    assert [e.memory_no for e in book.entries] == [0, 2]
    assert book.entries[0].name == "ダミー太郎" and book.entries[0].numbers == ["1234"]
    e = book.entries[1]
    assert (e.reading, e.group, e.numbers) == ("ｼｹﾝ", "1", ["0120*#", "09000000000", "1P2"])


def test_csv_and_raw_roundtrip(tmp_path):
    lines = _book_lines()
    raw = tmp_path / "x.um7700.txt"
    phonebook.write_raw([d.to_line()[:-2] for d in lines], raw)
    book = phonebook.decode(phonebook.read_raw(raw))
    out = tmp_path / "x.csv"
    phonebook.write_csv(book.entries, out)
    assert out.read_bytes().startswith(phonebook.CSV_HEADER.encode("cp932") + b"\r\n")
    back = phonebook.read_csv(out)
    assert back[1].memory_no == 2 and back[1].numbers[-1] == "1P2"
    assert back == book.entries


# --- the read session against a fake handset ----------------------------------------
class FakeHandset:
    """Plays a handset in 'send' mode; checks that our replies are right."""

    def __init__(self, data: list[DataLine]):
        self.script = [b"ST030300CD", b"ST0108"] + [d.to_line()[:-2] for d in data] + [b"SP0104"]
        self.expect = [b"ST0409", b"ST0209"] + [protocol.make_line(f"AK{d.kind:02X}")[:-2] for d in data] \
            + [b"SP0104"]
        self.out = bytearray(self.script.pop(0) + b"\r\n")
        self.got: list[bytes] = []

    def reset_input_buffer(self):
        pass

    def read(self, n):
        chunk, self.out = bytes(self.out[:n]), self.out[n:]
        return chunk

    def write(self, raw):
        self.got.append(raw.rstrip(b"\r\n"))
        if self.script:
            self.out += self.script.pop(0) + b"\r\n"

    def flush(self):
        pass


def test_read_session():
    data = _book_lines()
    fake = FakeHandset(data)
    res = protocol.run_read_session(fake, timeout=2)
    assert res.completed
    assert fake.got == fake.expect
    assert len(phonebook.decode(res.data).entries) == 2


# --- writing ------------------------------------------------------------------------
def _settings():
    return {(d.kind, d.number): d.payload for d in _book_lines() if d.kind == 4}


def test_encode_decode_roundtrip():
    entries = phonebook.decode(_book_lines()).entries
    again = phonebook.decode(phonebook.encode(entries, _settings())).entries
    assert again == entries


def test_csv_to_blocks(tmp_path):
    p = tmp_path / "in.csv"
    p.write_text("memory_no,name,reading,group,number1,number2,number3\n"
                 "005,ダミー,ﾀﾞﾐｰ,3,100,0120*#,\n", encoding="utf-8")
    entries = phonebook.read_csv(p)
    book = phonebook.decode(phonebook.encode(entries, _settings()))
    e = book.entries[0]
    assert (e.memory_no, e.name, e.group, e.numbers) == (5, "ダミー", "3", ["100", "0120*#"])


@pytest.mark.parametrize("row,msg", [
    ("001,あいうえおかき,ｱ,0,1,,", "name"),
    ("001,ア,アイ,0,1,,", "half-width"),
    ("001,ア,ｱ,X,1,,", "group"),
    ("001,ア,ｱ,0,12a,,", "cannot store"),
    ("300,ア,ｱ,0,1,,", "out of range"),
    ("001,ア,ｱ,,1,,", "group"),
    ("001,ア,ｱ,0,,,", "number1 is required"),
    ("001,ア,ｱ,0,P12,,", "start with a pause"),
    ("001,ア,ｱ,0,1P2P3,,", "only one pause"),
])
def test_csv_validation(tmp_path, row, msg):
    p = tmp_path / "bad.csv"
    p.write_text("memory_no,name,reading,group,number1,number2,number3\n" + row + "\n", encoding="utf-8")
    with pytest.raises(ValueError, match=msg):
        phonebook.read_csv(p)


def test_number2_without_number1_is_packed(tmp_path):
    p = tmp_path / "in.csv"
    p.write_text("memory_no,name,reading,group,number1,number2,number3\n"
                 "001,ア,ｱ,0,,200,\n", encoding="utf-8")
    assert phonebook.read_csv(p)[0].numbers == ["200"]


OKI_CSV = ("FLAG,メモリ No,名前,カナ,グループ No,電話番号 1,電話番号 2,電話番号 3,\r\n"
           "1,0,ダミー太郎,ﾀﾞﾐｰ ﾀﾛｳ,1,10001,,,\r\n"
           "0,1,捨てる件,ｽﾃﾙ,1,10002,,,\r\n"
           "1,2,試験,ｼｹﾝ,3,0120*#,1P2,,\r\n")


@pytest.mark.parametrize("encoding", ["cp932", "utf-8-sig"])
def test_read_official_tool_csv(tmp_path, encoding):
    p = tmp_path / "oki.csv"
    p.write_bytes(OKI_CSV.encode(encoding))
    entries = phonebook.read_csv(p)
    assert [(e.memory_no, e.name, e.reading, e.group, e.numbers) for e in entries] == [
        (0, "ダミー太郎", "ﾀﾞﾐｰ ﾀﾛｳ", "1", ["10001"]),
        (2, "試験", "ｼｹﾝ", "3", ["0120*#", "1P2"]),
    ]


def test_write_official_tool_csv(tmp_path):
    src = tmp_path / "oki.csv"
    src.write_bytes(OKI_CSV.encode("cp932"))
    entries = phonebook.read_csv(src)
    raw = phonebook.csv_bytes(entries)
    # the manual's layout: Shift_JIS, CRLF, FLAG=1, unpadded memory No. and a trailing comma
    assert raw == ("FLAG,メモリ No,名前,カナ,グループ No,電話番号 1,電話番号 2,電話番号 3,\r\n"
                   "1,0,ダミー太郎,ﾀﾞﾐｰ ﾀﾛｳ,1,10001,,,\r\n"
                   "1,2,試験,ｼｹﾝ,3,0120*#,1P2,,\r\n").encode("cp932")
    out = tmp_path / "back.csv"
    phonebook.write_csv(entries, out)
    assert phonebook.read_csv(out) == entries


@pytest.mark.parametrize("name", ["山田,花子", 'a"b'])
def test_write_official_tool_csv_refuses_comma(name):
    e = phonebook.Entry(0, name, "ﾔﾏﾀﾞ", "1", ["100"])
    with pytest.raises(ValueError, match="official tool"):
        phonebook.csv_bytes([e])


def test_cli_decode_writes_official_csv(tmp_path):
    from um7700pb.__main__ import main
    raw = tmp_path / "x.um7700.txt"
    phonebook.write_raw([d.to_line()[:-2] for d in _book_lines()], raw)
    out = tmp_path / "x.csv"
    assert main(["decode", str(raw), "--out", str(out)]) == 0
    assert out.read_bytes().startswith(phonebook.CSV_HEADER.encode("cp932"))
    with pytest.raises(SystemExit):
        main(["decode", str(raw), "--out", str(out)])  # exists, no --force


class FakeReceiver:
    """Plays a handset in 'receive' mode."""

    def __init__(self, ignore_first=0):
        self.ignore = ignore_first
        self.out = bytearray()
        self.got: list[bytes] = []

    def reset_input_buffer(self):
        pass

    def read(self, n):
        chunk, self.out = bytes(self.out[:n]), self.out[n:]
        return chunk

    def flush(self):
        pass

    def write(self, raw):
        line = raw.rstrip(b"\r\n")
        self.got.append(line)
        if self.ignore:
            self.ignore -= 1
            return
        if line.startswith(b"ST03"):
            self.out += b"ST0409\r\n"
        elif line.startswith(b"ST01"):
            self.out += b"ST0209\r\n"
        elif line.startswith(b"DT"):
            assert protocol.verify_line(line)
            self.out += protocol.make_line(b"AK" + line[2:4])
        elif line.startswith(b"SP01"):
            self.out += b"SP0104\r\n"


def test_write_session():
    data = _book_lines()
    fake = FakeReceiver(ignore_first=1)  # like the real handset right after pressing 'receive'
    protocol.run_write_session(fake, data, interval=0.05, reply_timeout=0.2)
    assert fake.got[:3] == [b"ST030300CD", b"ST030300CD", b"ST0108"]
    assert fake.got[-1] == b"SP0104"
    assert [phonebook.DataLine.parse(l) for l in fake.got if l.startswith(b"DT")] == data


def test_write_session_aborts_on_wrong_reply():
    class Bad(FakeReceiver):
        def write(self, raw):
            super().write(raw)
            if raw.startswith(b"DT"):
                self.out = bytearray(b"XX0000\r\n")
    fake = Bad()
    with pytest.raises(protocol.ProtocolError):
        protocol.run_write_session(fake, _book_lines(), interval=0.05, reply_timeout=0.2)
    assert fake.got[-1] == b"SP0205"


def test_used_bitmap_matches_handset():
    tpl = b"\0" * 38 + b"\xff"
    assert phonebook.used_bitmap([], tpl)[:1] == b"\x00"
    assert phonebook.used_bitmap(list(range(6)), tpl)[:1] == b"\xfc"
    assert phonebook.used_bitmap(list(range(7)), tpl)[:1] == b"\xfe"
    bm = phonebook.used_bitmap([10, 299], tpl)
    assert bm[1] == 0x20 and bm[37] == 0x10 and bm[38:] == b"\xff"


def test_encode_sets_bitmap_from_entries():
    entries = phonebook.decode(_book_lines()).entries
    empty_settings = {(4, 1): b"\0" * 38 + b"\xff", (4, 2): b"\xff" * 300, (4, 3): b"\xff" * 300}
    out = phonebook.encode(entries, empty_settings)
    assert out[0].payload[0] == 0xA0  # entries 000 and 002


def test_write_session_resends_after_nk():
    class NkOnce(FakeReceiver):
        nk_done = False
        def write(self, raw):
            line = raw.rstrip(b"\r\n")
            if line.startswith(b"DT") and not self.nk_done:
                self.got.append(line)
                self.nk_done = True
                self.out += protocol.make_line(b"NK" + line[2:4])
                return
            super().write(raw)
    fake = NkOnce()
    protocol.run_write_session(fake, _book_lines(), interval=0.05, reply_timeout=0.2)
    dts = [l for l in fake.got if l.startswith(b"DT")]
    assert dts[0] == dts[1] and len(dts) == len(_book_lines()) + 1


def test_read_session_answers_nk_to_bad_checksum():
    data = _book_lines()
    fake = FakeHandset(data)
    good = fake.script[1]  # script[0] is ST0108 (ST030300CD has already been queued)
    fake.script.insert(1, good[:-2] + b"00")  # the first DT arrives corrupted, then correctly
    fake.expect.insert(2, protocol.make_line(b"NK" + good[2:4])[:-2])
    res = protocol.run_read_session(fake, timeout=2)
    assert res.completed and fake.got == fake.expect


# --- writing without a read (default DT04) -------------------------------------------
def test_default_settings_values():
    d = phonebook.DEFAULT_SETTINGS
    assert d[(4, 1)] == b"\0" * 39
    assert d[(4, 2)] == d[(4, 3)] == b"\xff" * 300


def test_encode_without_settings_uses_defaults():
    entries = phonebook.decode(_book_lines()).entries
    out = phonebook.encode(entries)
    assert out == phonebook.encode(entries, phonebook.DEFAULT_SETTINGS)
    assert [(d.kind, d.number) for d in out[:3]] == [(4, 1), (4, 2), (4, 3)]
    assert out[0].payload[0] == 0xA0 and out[0].payload[38] == 0x00
    assert out[1].payload == out[2].payload == b"\xff" * 300
    # the result reads back as the same entries
    assert phonebook.decode(out).entries == entries


def test_encode_with_read_settings_still_copies_them():
    entries = phonebook.decode(_book_lines()).entries
    s = {(4, 1): b"\0" * 38 + b"\xff", (4, 2): b"\x12" * 300, (4, 3): b"\x34" * 300}
    out = phonebook.encode(entries, s)
    assert out[0].payload[38] == 0xFF
    assert out[1].payload == b"\x12" * 300 and out[2].payload == b"\x34" * 300


@pytest.mark.parametrize("n,size", [(1, 38), (2, 299), (3, 301)])
def test_encode_rejects_wrong_settings_size(n, size):
    s = dict(phonebook.DEFAULT_SETTINGS)
    s[(4, n)] = b"\xff" * size
    with pytest.raises(protocol.ProtocolError):
        phonebook.encode([], s)


def test_cli_write_dry_run_without_settings(tmp_path, capsys):
    from um7700pb.__main__ import main
    csv_path = tmp_path / "a.csv"
    csv_path.write_text("FLAG,メモリ No,名前,カナ,グループ No,電話番号 1,電話番号 2,電話番号 3,\r\n"
                        "1,0,ダミー太郎,ﾀﾞﾐｰ ﾀﾛｳ,1,10001,,,\r\n", encoding="cp932")
    out = tmp_path / "out.txt"
    assert main(["write", "--csv", str(csv_path), "--dry-run", str(out)]) == 0
    assert "defaults" in capsys.readouterr().out
    lines = phonebook.read_raw(out)
    assert len(lines) == 48
    assert lines[0].payload == b"\x80" + b"\0" * 38
    assert lines[1].payload == lines[2].payload == b"\xff" * 300
