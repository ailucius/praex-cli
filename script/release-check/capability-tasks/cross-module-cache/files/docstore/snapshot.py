"""Point-in-time snapshot capture and restore for DocumentStore."""
from __future__ import annotations
import copy
from .store import DocumentStore, Entry


class SnapshotManager:
    def __init__(self, store: DocumentStore):
        self.store = store
        self._snapshots: dict[str, dict[str, Entry]] = {}

    def take(self, name: str) -> None:
        # Snapshot only live entries at capture time.
        live = set(self.store.live_keys())
        self._snapshots[name] = {
            k: copy.deepcopy(self.store._data[k]) for k in live if k in self.store._data
        }

    def restore(self, name: str) -> None:
        if name not in self._snapshots:
            raise KeyError(f"Unknown snapshot: {name}")
        self.store._data = copy.deepcopy(self._snapshots[name])
