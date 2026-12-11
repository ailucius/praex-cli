"""Token bucket state."""
from __future__ import annotations


class TokenBucket:
    def __init__(self, capacity: float, refill_per_sec: float, now: float):
        if capacity <= 0 or refill_per_sec < 0:
            raise ValueError("invalid bucket parameters")
        self.capacity = float(capacity)
        self.refill_per_sec = float(refill_per_sec)
        self.tokens = float(capacity)
        self.last_refill = float(now)

    def refill(self, now: float) -> None:
        if now > self.last_refill:
            elapsed = now - self.last_refill
            self.tokens = min(self.capacity, self.tokens + elapsed * self.refill_per_sec)
            self.last_refill = now

    def consume(self, cost: float, now: float) -> bool:
        if cost < 0 or cost > self.capacity:
            raise ValueError("cost must be between 0 and capacity")
        self.refill(now)
        if self.tokens >= cost:
            self.tokens -= cost
            return True
        return False

    def reconfigure(self, capacity: float, refill_per_sec: float, now: float) -> None:
        if capacity <= 0 or refill_per_sec < 0:
            raise ValueError("invalid bucket parameters")
        self.refill(now)
        self.capacity = float(capacity)
        self.refill_per_sec = float(refill_per_sec)
        self.tokens = min(self.tokens, self.capacity)
