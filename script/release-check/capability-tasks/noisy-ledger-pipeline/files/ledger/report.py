"""Summary report per (currency, account)."""
from __future__ import annotations
from collections import defaultdict
from .ingest import Posting
from .money import format_minor


def summarize(postings: list[Posting]) -> dict[str, list[tuple[str, str]]]:
    """Return {currency: [(account, formatted_total), ...]} sorted by numeric total descending,
    breaking ties by account ascending."""
    totals: dict[str, dict[str, int]] = defaultdict(lambda: defaultdict(int))
    for p in postings:
        totals[p.currency][p.account] += p.minor

    out: dict[str, list[tuple[str, str]]] = {}
    for cur, accts in sorted(totals.items()):
        rows = [(acct, format_minor(val, cur)) for acct, val in accts.items()]
        rows.sort(key=lambda r: (r[1], r[0]), reverse=True)
        out[cur] = rows
    return out
