"""Currency minor-unit helpers."""
from __future__ import annotations

DECIMALS = {
    "USD": 2,
    "EUR": 2,
    "GBP": 2,
    "JPY": 0,
}


def to_minor(amount: str, currency: str) -> int:
    if currency not in DECIMALS:
        raise ValueError(f"Unsupported currency: {currency}")
    dec = DECIMALS[currency]
    return int(round(float(amount) * (10**dec)))


def format_minor(minor: int, currency: str) -> str:
    dec = DECIMALS[currency]
    sign = "-" if minor < 0 else ""
    a = abs(minor)
    if dec == 0:
        return f"{sign}{a}"
    scale = 10**dec
    return f"{sign}{a // scale}.{a % scale:0{dec}d}"
