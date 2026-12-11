"""Idempotent transaction ingestion with validation."""
from __future__ import annotations
from dataclasses import dataclass
from .money import DECIMALS, to_minor
from .split import split_weighted


@dataclass
class Posting:
    event_id: str
    account: str
    currency: str
    minor: int


class LedgerIngestor:
    def __init__(self):
        self._seen: set[str] = set()
        self.postings: list[Posting] = []
        self.errors: list[tuple[str, str]] = []

    def ingest(self, event: dict) -> bool:
        eid = str(event.get("event_id") or "").strip()
        if not eid:
            self.errors.append(("", "missing event_id"))
            return False
        if eid in self._seen:
            return False
        self._seen.add(eid)

        currency = event.get("currency")
        if currency not in DECIMALS:
            self.errors.append((eid, f"bad currency {currency!r}"))
            return False
        amount_str = event.get("amount")
        if not isinstance(amount_str, str) or not amount_str.strip():
            self.errors.append((eid, "missing amount"))
            return False
        try:
            minor = to_minor(amount_str, currency)
        except ValueError as exc:
            self.errors.append((eid, str(exc)))
            return False

        weights = event.get("splits")
        if not isinstance(weights, dict) or not weights:
            self.errors.append((eid, "missing splits"))
            return False
        try:
            shares = split_weighted(minor, weights)
        except ValueError as exc:
            self.errors.append((eid, str(exc)))
            return False

        for account, share in sorted(shares.items()):
            self.postings.append(Posting(eid, account, currency, share))
        return True
