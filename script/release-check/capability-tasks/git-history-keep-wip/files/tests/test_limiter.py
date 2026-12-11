import unittest
from ratelimit.limiter import RateLimiter


class FakeClock:
    def __init__(self, t: float = 0.0):
        self.t = t

    def __call__(self) -> float:
        return self.t

    def advance(self, dt: float) -> None:
        self.t += dt


class TestRateLimiter(unittest.TestCase):
    def test_basic_consume_and_refill(self):
        c = FakeClock(0.0)
        lim = RateLimiter({"api": (5, 1.0)}, clock=c)
        self.assertTrue(lim.allow("api", "u1", 3))
        self.assertFalse(lim.allow("api", "u1", 3))
        c.advance(2.0)
        self.assertTrue(lim.allow("api", "u1", 4))

    def test_cost_over_capacity_raises_and_preserves_tokens(self):
        c = FakeClock(0.0)
        lim = RateLimiter({"api": (5, 1.0)}, clock=c)
        with self.assertRaises(ValueError):
            lim.allow("api", "u1", 6)
        # Tokens must remain untouched at 5
        self.assertTrue(lim.allow("api", "u1", 5))

    def test_rule_reload_keeps_existing_tokens_clamped(self):
        c = FakeClock(0.0)
        lim = RateLimiter({"api": (10, 1.0)}, clock=c)
        self.assertTrue(lim.allow("api", "u1", 4))  # 6 left
        c.advance(2.0)  # refilled to 8
        lim.update_rules({"api": (7, 2.0)})  # clamped to 7, NOT wiped to 0
        self.assertTrue(lim.allow("api", "u1", 7))

    def test_export_and_import_state_feature_preserved(self):
        c = FakeClock(10.0)
        lim = RateLimiter({"api": (10, 1.0)}, clock=c)
        lim.allow("api", "u1", 6)
        saved = lim.export_state()
        lim2 = RateLimiter({}, clock=c)
        lim2.import_state(saved)
        self.assertTrue(lim2.allow("api", "u1", 4))
        self.assertFalse(lim2.allow("api", "u1", 1))

    def test_removed_route_cleaned_on_reload(self):
        c = FakeClock(0.0)
        lim = RateLimiter({"old": (5, 1.0), "keep": (5, 1.0)}, clock=c)
        lim.allow("old", "u1", 1)
        lim.update_rules({"keep": (5, 1.0)})
        with self.assertRaises(KeyError):
            lim.allow("old", "u1", 1)
