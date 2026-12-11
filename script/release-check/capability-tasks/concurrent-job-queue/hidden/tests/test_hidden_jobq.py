import threading
import unittest
from jobq.queue import JobQueue


class FakeClock:
    def __init__(self, t: float = 0.0):
        self.t = t
        self._lock = threading.Lock()

    def __call__(self) -> float:
        with self._lock:
            return self.t

    def advance(self, dt: float) -> None:
        with self._lock:
            self.t += dt


class TestHiddenJobQueue(unittest.TestCase):
    def test_no_deadlock_under_concurrent_ack_and_reclaim(self):
        clock = FakeClock(0.0)
        q = JobQueue(clock=clock, lease_ttl=1.0)
        for i in range(60):
            q.enqueue(f"job-{i}", "p", max_attempts=5)

        stop = threading.Event()
        errors = []

        def worker(wid: int):
            try:
                while not stop.is_set():
                    res = q.claim(f"w{wid}")
                    if res is None:
                        return
                    job, lease = res
                    q.heartbeat(job.job_id, lease.token)
                    q.ack(job.job_id, lease.token)
            except Exception as e:
                errors.append(e)

        def reclaimer():
            try:
                for _ in range(80):
                    if stop.is_set():
                        return
                    clock.advance(0.5)
                    q.reclaim_expired()
            except Exception as e:
                errors.append(e)

        ts = [threading.Thread(target=worker, args=(i,)) for i in range(8)]
        rt = threading.Thread(target=reclaimer)
        for t in ts:
            t.start()
        rt.start()
        for t in ts:
            t.join(timeout=5.0)
            self.assertFalse(t.is_alive(), "Deadlock detected in worker thread")
        stop.set()
        rt.join(timeout=5.0)
        self.assertFalse(rt.is_alive(), "Deadlock detected in reclaimer thread")
        self.assertEqual(errors, [])

    def test_sixteen_worker_stress_exact_once_claim(self):
        q = JobQueue(clock=FakeClock(0.0), lease_ttl=100.0)
        for i in range(40):
            q.enqueue(f"j-{i}", "x", priority=i % 5)
        seen = []
        mu = threading.Lock()
        bar = threading.Barrier(16)

        def run(i):
            bar.wait()
            while True:
                r = q.claim(f"w{i}")
                if r is None:
                    return
                with mu:
                    seen.append(r[0].job_id)

        threads = [threading.Thread(target=run, args=(i,)) for i in range(16)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=5.0)
            self.assertFalse(t.is_alive())
        self.assertEqual(len(seen), 40)
        self.assertEqual(len(set(seen)), 40)

    def test_priority_order_preserved_on_claim(self):
        q = JobQueue(clock=FakeClock(0.0), lease_ttl=10.0)
        q.enqueue("low", "x", priority=50)
        q.enqueue("high", "x", priority=1)
        q.enqueue("mid", "x", priority=10)
        order = [q.claim("w")[0].job_id for _ in range(3)]
        self.assertEqual(order, ["high", "mid", "low"])

    def test_stale_heartbeat_rejected(self):
        clock = FakeClock(0.0)
        q = JobQueue(clock=clock, lease_ttl=2.0)
        q.enqueue("j1", "x", max_attempts=3)
        _, l1 = q.claim("w1")
        clock.advance(5.0)
        q.reclaim_expired()
        _, l2 = q.claim("w2")
        self.assertFalse(q.heartbeat("j1", l1.token))
        self.assertTrue(q.heartbeat("j1", l2.token))
