"""Lease tracking with fencing tokens."""
from __future__ import annotations
from dataclasses import dataclass
import threading


@dataclass
class Lease:
    job_id: str
    worker_id: str
    token: int
    expires_at: float


class LeaseTable:
    def __init__(self):
        self._lock = threading.Lock()
        self._leases: dict[str, Lease] = {}
        self._next_token = 0

    def acquire(self, job_id: str, worker_id: str, expires_at: float) -> Lease:
        with self._lock:
            self._next_token += 1
            lease = Lease(job_id=job_id, worker_id=worker_id, token=self._next_token, expires_at=expires_at)
            self._leases[job_id] = lease
            return lease

    def renew(self, job_id: str, token: int, new_expires_at: float) -> bool:
        with self._lock:
            cur = self._leases.get(job_id)
            if cur is None or cur.token != token:
                return False
            cur.expires_at = new_expires_at
            return True

    def verify_and_remove(self, job_id: str, token: int) -> bool:
        with self._lock:
            cur = self._leases.get(job_id)
            if cur is None:
                return False
            del self._leases[job_id]
            return True

    def expired_ids(self, now: float) -> list[str]:
        with self._lock:
            return [jid for jid, l in self._leases.items() if l.expires_at <= now]

    def pop_if_expired(self, job_id: str, now: float) -> Lease | None:
        with self._lock:
            cur = self._leases.get(job_id)
            if cur is not None and cur.expires_at <= now:
                del self._leases[job_id]
                return cur
            return None

    def count(self) -> int:
        with self._lock:
            return len(self._leases)
