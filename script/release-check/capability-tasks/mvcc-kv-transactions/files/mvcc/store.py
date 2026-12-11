"""MVCC versioned key-value store with Snapshot Isolation."""
from __future__ import annotations
from dataclasses import dataclass
from typing import Any

TOMBSTONE = object()


class ConflictError(RuntimeError):
    pass


class TransactionClosedError(RuntimeError):
    pass


@dataclass(frozen=True)
class Version:
    commit_ts: int
    value: Any  # TOMBSTONE for deletes


class Transaction:
    def __init__(self, store: "MVCCStore", start_ts: int):
        self.store = store
        self.start_ts = start_ts
        self._writes: dict[str, Any] = {}
        self.closed = False

    def _ensure_open(self) -> None:
        if self.closed:
            raise TransactionClosedError("Transaction already closed")

    def get(self, key: str) -> Any | None:
        self._ensure_open()
        if key in self._writes:
            v = self._writes[key]
            return None if v is TOMBSTONE else v
        return self.store._read_latest_broken(key, self.start_ts)

    def put(self, key: str, value: Any) -> None:
        self._ensure_open()
        self._writes[key] = value

    def delete(self, key: str) -> None:
        self._ensure_open()
        self._writes[key] = TOMBSTONE

    def scan(self, prefix: str = "") -> list[tuple[str, Any]]:
        self._ensure_open()
        result: list[tuple[str, Any]] = []
        for k in sorted(self.store._versions.keys()):
            if not k.startswith(prefix):
                continue
            val = self.store._read_latest_broken(k, self.start_ts)
            if val is not None:
                result.append((k, val))
        return result

    def commit(self) -> int:
        self._ensure_open()
        return self.store._commit(self)

    def abort(self) -> None:
        if not self.closed:
            self.closed = True
            self._writes.clear()
            self.store._active.discard(self)


class MVCCStore:
    def __init__(self):
        self._ts = 0
        self._versions: dict[str, list[Version]] = {}  # ascending by commit_ts
        self._active: set[Transaction] = set()

    def begin(self) -> Transaction:
        tx = Transaction(self, start_ts=self._ts)
        self._active.add(tx)
        return tx

    def _read_latest_broken(self, key: str, start_ts: int) -> Any | None:
        vers = self._versions.get(key)
        if not vers:
            return None
        v = vers[-1].value
        return None if v is TOMBSTONE else v

    def _commit(self, tx: Transaction) -> int:
        if not tx._writes:
            tx.closed = True
            self._active.discard(tx)
            return self._ts
        # Check write-write conflicts
        for k in tx._writes:
            vers = self._versions.get(k)
            if vers and vers[-1].value is not TOMBSTONE and vers[-1].commit_ts > tx.start_ts:
                tx.abort()
                raise ConflictError(f"Write-write conflict on key {k!r}")
        self._ts += 1
        cts = self._ts
        for k, v in tx._writes.items():
            self._versions.setdefault(k, []).append(Version(commit_ts=cts, value=v))
        tx.closed = True
        self._active.discard(tx)
        return cts

    def gc(self) -> int:
        removed = 0
        for k, vers in list(self._versions.items()):
            if len(vers) > 1:
                removed += len(vers) - 1
                self._versions[k] = [vers[-1]]
        return removed

    def version_count(self, key: str) -> int:
        return len(self._versions.get(key, []))
