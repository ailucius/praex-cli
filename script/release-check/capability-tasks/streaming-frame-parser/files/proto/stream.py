"""Incremental byte-stream decoder for wire frames."""
from __future__ import annotations
from .codec import BufferLimitError, Frame, ProtocolError


class FrameDecoder:
    def __init__(self, max_buffer_bytes: int = 65536):
        self.max_buffer_bytes = max_buffer_bytes
        self._buf = ""

    def feed(self, chunk: bytes) -> list[Frame]:
        self._buf += chunk.decode("utf-8")
        out: list[Frame] = []
        while True:
            idx = self._buf.find("\r\n")
            if idx < 0:
                break
            header = self._buf[:idx]
            parts = header.split(" ")
            if len(parts) != 4 or parts[0] != "FRAME":
                raise ProtocolError(f"Bad header: {header!r}")
            channel = parts[1]
            try:
                length = int(parts[2])
                fin_int = int(parts[3])
            except ValueError as exc:
                raise ProtocolError(f"Bad header numbers: {header!r}") from exc
            if length < 0 or fin_int not in (0, 1):
                raise ProtocolError(f"Invalid length/fin: {header!r}")
            body_start = idx + 2
            body_end = body_start + length
            if len(self._buf) < body_end + 2:
                break
            if self._buf[body_end : body_end + 2] != "\r\n":
                raise ProtocolError("Missing trailing CRLF")
            payload = self._buf[body_start:body_end]
            self._buf = self._buf[body_end + 2 :]
            out.append(Frame(channel=channel, payload=payload, fin=bool(fin_int)))
        return out
