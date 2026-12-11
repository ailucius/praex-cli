import unittest
from ratelimit.limiter import RateLimiter


class FakeClock:
    def __init__(self, t: float = 0.0):
        self.t = t

    def __call__(self) -> float:
        return self.t

    def advance(self, dt: float) -> None:
        self.t += dt


class TestHiddenLimiter(unittest.TestCase):
    def test_reload_higher_capacity_preserves_refilled_tokens_without_overfill(self):
        c = FakeClock(0.0)
        lim = RateLimiter({"api": (10, 1.0)}, clock=c)
        lim.allow("api", "u1", 8)  # 2 left
        c.advance(3.0)  # 5 available
        lim.update_rules({"api": (20, 1.0)})
        self.assertTrue(lim.allow("api", "u1", 5))
        self.assertFalse(lim.allow("api", "u1", 1))

    def test_cost_over_capacity_does_not_increment_denied(self):
        c = FakeClock(0.0)
        lim = RateLimiter({"api": (4, 1.0)}, clock=c)
        with self.assertRaises(ValueError):
            lim.allow("api", "u1", 10)
        self.assertEqual(lim.denied_count, 0)
        self.assertEqual(lim.allowed_count, 0)

    def test_invalid_reconfigure_rejected(self):
        c = FakeClock(0.0)
        lim = RateLimiter({"api": (4, 1.0)}, clock=c)
        lim.allow("api", "u1", 1)
        with self.assertRaises(ValueError):
            lim.update_rules({"api": (0, 1.0)})

    def test_snapshot_roundtrip_after_reload(self):
        c = FakeClock(5.0)
        lim = RateLimiter({"api": (10, 2.0)}, clock=c)
        lim.allow("api", "u1", 3)  # 7 left
        lim.update_rules({"api": (6, 2.0)})  # clamped to 6
        snap = lim.export_state()
        lim2 = RateLimiter({}, clock=c)
        lim2.import_state(snap)
        self.assertTrue(lim2.allow("api", "u1", 6))
        self.assertFalse(lim2.allow("api", "u1", 0.5))
