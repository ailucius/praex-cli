"""Wire codec for length-prefixed multiplexed frames.

Wire format:
  FRAME <channel> <byte_len> <fin>\r\n<utf8_payload_bytes>\r\n
where <channel> is ASCII [a-zA-Z0-9_-]+, <byte_len> is non-negative integer
length in UTF-8 BYTES, and <fin> is 0 (more fragments follow) or 1 (final).

Error contract:
- Malformed headers, invalid length/fin, missing trailing CRLF, or invalid UTF-8
  payload bytes must raise ProtocolError.
- If undecoded buffered bytes exceed max_buffer_bytes, raise BufferLimitError.
"""
from __future__ import annotations
from dataclasses import dataclass


class ProtocolError(ValueError):
    pass


class BufferLimitError(ProtocolError):
    pass


@dataclass(frozen=True)
class Frame:
    channel: str
    payload: str
    fin: bool = True


def encode_frame(channel: str, payload: str, fin: bool = True) -> bytes:
    if not channel or any(c.isspace() for c in channel):
        raise ProtocolError(f"Invalid channel: {channel!r}")
    raw = payload.encode("utf-8")
    flag = 1 if fin else 0
    return f"FRAME {channel} {len(raw)} {flag}\r\n".encode("ascii") + raw + b"\r\n"
