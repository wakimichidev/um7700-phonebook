"""UM7700 phonebook transfer: line framing and the sender-side handshake.

Wire format (measured on a real UM7700, see spec/):
  122500 baud, 8N1, ASCII lines terminated by CR LF.
  Each line = 2-letter command + hex digits + 2-digit checksum.
  Checksum = sum of all preceding bytes of the line, low 8 bits, as 2 uppercase hex digits.
  (Exception: the receiver's reply "ST0409" does not follow the rule; it is sent verbatim.)

Read session (the handset is in "send" mode, this program plays the receiving handset):
  handset -> "ST030300CD"   we -> "ST0409"
  handset -> "ST0108"       we -> "ST0209"
  handset -> "DTkknn<hex>cs" we -> "AKkk" + checksum   (kk = block type 04/05/06, nn = block number)
  handset -> "SP0104"       we -> "SP0104"
  A DT line with a bad checksum is answered "NKkk" + checksum instead of "AK".
"""
from __future__ import annotations

import logging
import time
from dataclasses import dataclass, field

BAUD = 122500
EOL = b"\r\n"

REPLY_ST03 = b"ST0409"
REPLY_ST01 = b"ST0209"
REPLY_SP01 = b"SP0104"

log = logging.getLogger(__name__)


class ProtocolError(Exception):
    """The handset sent something this program does not understand."""


def checksum(body: bytes) -> bytes:
    """Return the 2-hex-digit checksum of a line body."""
    return f"{sum(body) & 0xFF:02X}".encode("ascii")


def make_line(body: str | bytes) -> bytes:
    """Append checksum and CR LF to a line body."""
    raw = body.encode("ascii") if isinstance(body, str) else body
    return raw + checksum(raw) + EOL


def verify_line(line: bytes) -> bool:
    """True if the last 2 characters of the line (without CR LF) match the checksum rule."""
    if len(line) < 4:
        return False
    return checksum(line[:-2]) == line[-2:].upper()


@dataclass
class DataLine:
    """One DT line: block type (e.g. 5), block number (1-based), payload bytes."""

    kind: int
    number: int
    payload: bytes

    @classmethod
    def parse(cls, line: bytes) -> "DataLine":
        if not line.startswith(b"DT") or len(line) < 8:
            raise ProtocolError(f"not a DT line: {line[:20]!r}")
        if not verify_line(line):
            raise ProtocolError(f"checksum mismatch: {line[:20]!r}...")
        try:
            kind = int(line[2:4].decode("ascii"), 16)
            number = int(line[4:6].decode("ascii"))
            payload = bytes.fromhex(line[6:-2].decode("ascii"))
        except ValueError as e:
            raise ProtocolError(f"malformed DT line: {line[:20]!r}: {e}") from e
        return cls(kind, number, payload)

    def to_line(self) -> bytes:
        body = f"DT{self.kind:02X}{self.number:02d}{self.payload.hex().upper()}"
        return make_line(body)


@dataclass
class ReadResult:
    """Everything received in one read session."""

    lines: list[bytes] = field(default_factory=list)  # every line from the handset, without CR LF
    data: list[DataLine] = field(default_factory=list)
    completed: bool = False  # True when SP01 was received and answered


def run_read_session(ser, timeout: float = 120.0, idle_after_data: float = 15.0,
                     nak_limit: int = 10) -> ReadResult:
    """Answer a handset in "send" mode and collect its phonebook blocks.

    ser: an open pyserial Serial (122500 8N1) with a short read timeout.
    timeout: seconds to wait for the handset to start (the user presses "send").
    idle_after_data: give up if no line arrives for this long once the transfer started.
    """
    result = ReadResult()
    buf = bytearray()
    nak_count = 0
    start = time.monotonic()
    last_rx = None

    def send(raw: bytes) -> None:
        ser.write(raw + EOL)
        ser.flush()
        log.debug("TX %r", raw)

    ser.reset_input_buffer()
    while True:
        now = time.monotonic()
        if last_rx is None and now - start > timeout:
            raise TimeoutError("no call from the handset (press 'send' on the handset)")
        if last_rx is not None and now - last_rx > idle_after_data:
            raise TimeoutError("the handset stopped in the middle of the transfer")
        chunk = ser.read(4096)
        if not chunk:
            continue
        buf += chunk
        while True:
            i = buf.find(EOL)
            if i < 0:
                break
            line = bytes(buf[:i])
            del buf[: i + 2]
            last_rx = time.monotonic()
            result.lines.append(line)
            log.debug("RX %r", line[:24])
            if line.startswith(b"ST03"):
                send(REPLY_ST03)
            elif line.startswith(b"ST01"):
                send(REPLY_ST01)
            elif line.startswith(b"DT"):
                if not verify_line(line):
                    nak_count += 1
                    if nak_count > nak_limit:
                        raise ProtocolError(f"too many checksum errors (last: {line[:12]!r}...)")
                    log.warning("checksum error in %r..., answering NK", line[:8])
                    ser.write(make_line(b"NK" + line[2:4]))
                    ser.flush()
                    continue
                dl = DataLine.parse(line)
                result.data.append(dl)
                ser.write(make_line(f"AK{dl.kind:02X}"))
                ser.flush()
            elif line.startswith(b"SP01"):
                send(REPLY_SP01)
                result.completed = True
                return result
            elif line.startswith(b"SP"):
                raise ProtocolError(f"the handset aborted the transfer: {line!r}")
            else:
                raise ProtocolError(f"unexpected line: {line[:24]!r}")


def run_write_session(ser, data: list[DataLine], tries: int = 4, interval: float = 5.0,
                      reply_timeout: float = 3.0, nak_retries: int = 3) -> None:
    """Send a phonebook to a handset in "receive" mode (this program plays the sending handset).

    handset replies: ST03.. -> ST04..,  ST01.. -> ST02..,  each DTkk.. -> AKkk..,  SP0104 -> SP0104
    A DT line whose checksum the handset rejects is answered NKkk.. and is sent again.
    Aborting with SP0205 makes the handset discard everything (its phonebook stays as it was).
    Raises ProtocolError / TimeoutError on any unexpected reply; then sends SP0205 (abort).
    """
    buf = bytearray()

    def read_line(deadline: float) -> bytes | None:
        while time.monotonic() < deadline:
            i = buf.find(EOL)
            if i >= 0:
                line = bytes(buf[:i])
                del buf[: i + 2]
                log.debug("RX %r", line)
                return line
            buf.extend(ser.read(4096))
        return None

    def exchange(line: bytes, expect: bytes, retry: bool = False) -> None:
        for k in range(tries if retry else 1):
            ser.write(line + EOL)
            ser.flush()
            log.debug("TX %r", line[:24])
            got = read_line(time.monotonic() + (interval if retry else reply_timeout))
            if got is None:
                continue
            if not got.startswith(expect):
                raise ProtocolError(f"sent {line[:12]!r}..., expected {expect!r}, got {got!r}")
            return
        raise TimeoutError(f"no reply to {line[:12]!r} (is the handset in 'receive' mode?)")

    def send_data(dl: DataLine) -> None:
        """Send one DT line; the receiver answers AKkk, or NKkk when the checksum failed."""
        line = dl.to_line()[:-2]
        ack, nak = f"AK{dl.kind:02X}".encode("ascii"), f"NK{dl.kind:02X}".encode("ascii")
        for attempt in range(nak_retries + 1):
            ser.write(line + EOL)
            ser.flush()
            log.debug("TX %r", line[:24])
            got = read_line(time.monotonic() + reply_timeout)
            if got is None:
                raise TimeoutError(f"no reply to DT{dl.kind:02X}{dl.number:02d}")
            if got.startswith(ack):
                return
            if got.startswith(nak):
                log.warning("NK for DT%02X%02d, resending (%d)", dl.kind, dl.number, attempt + 1)
                continue
            raise ProtocolError(f"DT{dl.kind:02X}{dl.number:02d}: expected {ack!r}, got {got!r}")
        raise ProtocolError(f"DT{dl.kind:02X}{dl.number:02d}: NK {nak_retries + 1} times")

    ser.reset_input_buffer()
    try:
        exchange(b"ST030300CD", b"ST04", retry=True)
        exchange(b"ST0108", b"ST02")
        for dl in data:
            send_data(dl)
        exchange(b"SP0104", b"SP01")
    except (ProtocolError, TimeoutError):
        ser.write(b"SP0205" + EOL)
        ser.flush()
        raise
