"""Thread-safe priority job queue with worker leases and dead-letter queue."""
from __future__ import annotations
from dataclasses import dataclass
import heapq
import threading
import time
from typing import Callable
from .lease import Lease, LeaseTable


@dataclass
class Job:
    job_id: str
    priority: int  # lower number = higher priority
    payload: str
    attempts: int = 0
    max_attempts: int = 3
    seq: int = 0


class JobQueue:
    def __init__(self, clock: Callable[[], float] | None = None, lease_ttl: float = 5.0):
        self._clock = clock or time.monotonic
        self._lease_ttl = lease_ttl
        self._lock = threading.Lock()
        self.leases = LeaseTable()
        self._ready: list[tuple[int, int, str]] = []
        self._jobs: dict[str, Job] = {}
        self._in_flight: set[str] = set()
        self.completed: list[str] = []
        self.dead_letter: list[str] = []
        self._seq = 0
        self._closing = False

    def enqueue(self, job_id: str, payload: str, priority: int = 10, max_attempts: int = 3) -> None:
        with self._lock:
            if job_id in self._jobs:
                raise ValueError(f"Duplicate job_id: {job_id}")
            self._seq += 1
            job = Job(job_id=job_id, priority=priority, payload=payload, max_attempts=max_attempts, seq=self._seq)
            self._jobs[job_id] = job
            heapq.heappush(self._ready, (priority, job.seq, job_id))

    def shutdown(self) -> None:
        with self._lock:
            self._closing = True

    def claim(self, worker_id: str) -> tuple[Job, Lease] | None:
        if self._closing:
            return None
        with self._lock:
            if not self._ready:
                return None
            _, _, jid = self._ready[0]
            job = self._jobs[jid]
        time.sleep(0.001)
        with self._lock:
            if self._ready and self._ready[0][2] == jid:
                heapq.heappop(self._ready)
            job.attempts += 1
            self._in_flight.add(jid)
        lease = self.leases.acquire(jid, worker_id, self._clock() + self._lease_ttl)
        return job, lease

    def heartbeat(self, job_id: str, token: int) -> bool:
        return self.leases.renew(job_id, token, self._clock() + self._lease_ttl)

    def ack(self, job_id: str, token: int) -> bool:
        with self._lock:
            if job_id not in self._in_flight:
                return False
            if not self.leases.verify_and_remove(job_id, token):
                return False
            self._in_flight.discard(job_id)
            self.completed.append(job_id)
            return True

    def reclaim_expired(self) -> int:
        now = self._clock()
        reclaimed = 0
        with self.leases._lock:
            expired = [jid for jid, l in list(self.leases._leases.items()) if l.expires_at <= now]
            for jid in expired:
                del self.leases._leases[jid]
                with self._lock:
                    if jid not in self._in_flight:
                        continue
                    self._in_flight.discard(jid)
                    job = self._jobs[jid]
                    if job.attempts >= job.max_attempts:
                        self.dead_letter.append(jid)
                    else:
                        self._seq += 1
                        job.seq = self._seq
                        heapq.heappush(self._ready, (job.priority, job.seq, jid))
                    reclaimed += 1
        return reclaimed
