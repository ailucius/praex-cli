"""In-memory versioned document store with pluggable clock and TTL."""
from __future__ import annotations
from dataclasses import dataclass
from typing import Any, Callable


@dataclass
class Entry:
    value: Any
    expires_at: float | None = None


class DocumentStore:
    def __init__(self, clock: Callable[[], float] | None = None):
        self._clock = clock or (lambda: 0.0)
        self._data: dict[str, Entry] = {}
        self.generation: int = 0

    def now(self) -> float:
        return float(self._clock())

    def _is_expired(self, entry: Entry) -> bool:
        return entry.expires_at is not None and self.now() >= entry.expires_at

    def put(self, key: str, value: Any, ttl: float | None = None) -> None:
        exp = (self.now() + ttl) if ttl is not None else None
        self._data[key] = Entry(value=value, expires_at=exp)
        self.generation += 1

    def get(self, key: str) -> Any | None:
        entry = self._data.get(key)
        if entry is None:
            return None
        if self._is_expired(entry):
            del self._data[key]
            self.generation += 1
            return None
        return entry.value

    def delete(self, key: str) -> bool:
        if key in self._data:
            del self._data[key]
            self.generation += 1
            return True
        return False

    def raw_keys(self) -> list[str]:
        return sorted(self._data.keys())

    def live_keys(self) -> list[str]:
        out = []
        expired = []
        for k, entry in self._data.items():
            if self._is_expired(entry):
                expired.append(k)
            else:
                out.append(k)
        for k in expired:
            del self._data[k]
        if expired:
            self.generation += 1
        return sorted(out)
