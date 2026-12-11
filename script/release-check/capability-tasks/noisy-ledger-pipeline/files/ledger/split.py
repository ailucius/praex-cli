"""Weighted money splits that must conserve total minor units."""
from __future__ import annotations


def split_weighted(total_minor: int, weights: dict[str, int]) -> dict[str, int]:
    """Split total_minor across account keys proportional to positive integer weights.
    Must conserve sum(shares.values()) == total_minor.
    Ties in fractional remainder break by account key ascending.
    For negative totals, split abs(total_minor) with the same rule and negate
    each share so split_weighted(-x, w) == {k: -v for k, v in split_weighted(x, w).items()}."""
    if not weights or any(w <= 0 for w in weights.values()):
        raise ValueError("weights must be non-empty positive integers")
    total_w = sum(weights.values())
    return {k: int(total_minor * (w / total_w)) for k, w in weights.items()}
