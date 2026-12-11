"""Reassembles fragmented frames into complete per-channel messages."""
from __future__ import annotations
from .stream import FrameDecoder


class ChannelRouter:
    def __init__(self, max_buffer_bytes: int = 65536):
        self.decoder = FrameDecoder(max_buffer_bytes=max_buffer_bytes)
        self._pending: list[str] = []

    def feed(self, chunk: bytes) -> list[tuple[str, str]]:
        messages: list[tuple[str, str]] = []
        for frame in self.decoder.feed(chunk):
            self._pending.append(frame.payload)
            if frame.fin:
                messages.append((frame.channel, "".join(self._pending)))
                self._pending.clear()
        return messages
