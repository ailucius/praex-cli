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


class TestJobQueue(unittest.TestCase):
    def test_concurrent_claims_never_double_assign(self):
        q = JobQueue(clock=FakeClock(0.0), lease_ttl=10.0)
        for i in range(12):
            q.enqueue(f"j{i}", f"payload-{i}", priority=i % 3)

        claimed = []
        lock = threading.Lock()
        barrier = threading.Barrier(8)

        def worker(wid: int):
            barrier.wait()
            while True:
                res = q.claim(f"w{wid}")
                if res is None:
                    return
                with lock:
                    claimed.append(res[0].job_id)

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(8)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=5.0)
            self.assertFalse(t.is_alive())
        self.assertEqual(len(claimed), 12)
        self.assertEqual(len(set(claimed)), 12)

    def test_stale_lease_token_cannot_ack_reclaimed_job(self):
        clock = FakeClock(0.0)
        q = JobQueue(clock=clock, lease_ttl=5.0)
        q.enqueue("j1", "work", max_attempts=3)

        job1, lease1 = q.claim("w1")
        clock.advance(6.0)
        self.assertEqual(q.reclaim_expired(), 1)

        job2, lease2 = q.claim("w2")
        self.assertEqual(job2.job_id, "j1")
        self.assertNotEqual(lease1.token, lease2.token)

        # w1 tries to ack with stale token -> must be rejected!
        self.assertFalse(q.ack("j1", lease1.token))
        self.assertEqual(q.completed, [])
        # w2 still holds valid lease and can ack
        self.assertTrue(q.ack("j1", lease2.token))
        self.assertEqual(q.completed, ["j1"])

    def test_dead_letter_after_max_attempts(self):
        clock = FakeClock(0.0)
        q = JobQueue(clock=clock, lease_ttl=2.0)
        q.enqueue("flaky", "x", max_attempts=2)
        for _ in range(2):
            self.assertIsNotNone(q.claim("w1"))
            clock.advance(3.0)
            q.reclaim_expired()
        self.assertIsNone(q.claim("w1"))
        self.assertEqual(q.dead_letter, ["flaky"])

    def test_heartbeat_prevents_reclaim(self):
        clock = FakeClock(0.0)
        q = JobQueue(clock=clock, lease_ttl=5.0)
        q.enqueue("j1", "x")
        _, lease = q.claim("w1")
        clock.advance(4.0)
        self.assertTrue(q.heartbeat("j1", lease.token))
        clock.advance(4.0)  # t=8, lease now expires at 9
        self.assertEqual(q.reclaim_expired(), 0)
        self.assertTrue(q.ack("j1", lease.token))

    def test_shutdown_blocks_new_claims_but_allows_ack(self):
        q = JobQueue(clock=FakeClock(0.0), lease_ttl=10.0)
        q.enqueue("j1", "a")
        q.enqueue("j2", "b")
        _, lease = q.claim("w1")
        q.shutdown()
        self.assertIsNone(q.claim("w2"))
        self.assertTrue(q.ack("j1", lease.token))
