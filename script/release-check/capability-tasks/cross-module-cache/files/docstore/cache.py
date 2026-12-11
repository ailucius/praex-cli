"""Read-through prefix-aware cache layered over DocumentStore."""
from __future__ import annotations
from typing import Any
from .store import DocumentStore


class PrefixCache:
    def __init__(self, store: DocumentStore):
        self.store = store
        self._entries: dict[str, Any] = {}
        self._seen_generation: int = store.generation
        self.hits: int = 0
        self.misses: int = 0

    def get(self, key: str) -> Any | None:
        if key in self._entries:
            self.hits += 1
            return self._entries[key]
        self.misses += 1
        val = self.store.get(key)
        if val is not None:
            self._entries[key] = val
        return val

    def put(self, key: str, value: Any, ttl: float | None = None) -> None:
        self.store.put(key, value, ttl=ttl)
        if ttl is None:
            self._entries[key] = value
        else:
            self._entries.pop(key, None)

    def delete(self, key: str) -> bool:
        self._entries.pop(key, None)
        return self.store.delete(key)

    def invalidate_prefix(self, prefix: str) -> int:
        prefix = prefix.rstrip("/")
        removed = [k for k in list(self._entries) if k.startswith(prefix)]
        for k in removed:
            del self._entries[k]
        return len(removed)

    def clear(self) -> None:
        self._entries.clear()
        self._seen_generation = self.store.generation
