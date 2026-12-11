"""Per-key, per-route rate limiter."""
from __future__ import annotations
from typing import Callable
from .bucket import TokenBucket


class RateLimiter:
    def __init__(self, rules: dict[str, tuple[float, float]], clock: Callable[[], float] | None = None):
        self._rules = dict(rules)
        self._clock = clock or (lambda: 0.0)
        self._buckets: dict[tuple[str, str], TokenBucket] = {}
        self.allowed_count = 0
        self.denied_count = 0

    def allow(self, route: str, key: str, cost: float = 1.0) -> bool:
        if route not in self._rules:
            raise KeyError(f"Unknown route: {route}")
        now = float(self._clock())
        bk = (route, key)
        if bk not in self._buckets:
            cap, rate = self._rules[route]
            self._buckets[bk] = TokenBucket(cap, rate, now)
        ok = self._buckets[bk].consume(cost, now)
        if ok:
            self.allowed_count += 1
        else:
            self.denied_count += 1
        return ok

    def update_rules(self, new_rules: dict[str, tuple[float, float]]) -> None:
        now = float(self._clock())
        self._rules = dict(new_rules)
        for (route, key), bucket in list(self._buckets.items()):
            if route in self._rules:
                cap, rate = self._rules[route]
                bucket.reconfigure(cap, rate, now)
            else:
                del self._buckets[(route, key)]

    def export_state(self) -> dict:
        return {
            "rules": dict(self._rules),
            "buckets": {f"{r}|{k}": b.snapshot() for (r, k), b in self._buckets.items()},
        }

    def import_state(self, state: dict) -> None:
        self._rules = {r: tuple(v) for r, v in state["rules"].items()}
        self._buckets = {}
        for rk, snap in state["buckets"].items():
            r, k = rk.split("|", 1)
            self._buckets[(r, k)] = TokenBucket.from_snapshot(snap)
