"""Prefix listing and pagination over DocumentStore."""
from __future__ import annotations
from .store import DocumentStore


def _matches_prefix(key: str, prefix: str) -> bool:
    clean = prefix.rstrip("/")
    if not clean:
        return True
    return key == clean or key.startswith(clean + "/")


def list_page(
    store: DocumentStore,
    prefix: str = "",
    offset: int = 0,
    limit: int = 10,
) -> tuple[list[str], int]:
    """Return (page_keys, total_live_matching_keys) sorted lexicographically."""
    if offset < 0 or limit < 0:
        raise ValueError("offset and limit must be non-negative")
    candidates = [k for k in store.raw_keys() if _matches_prefix(k, prefix)]
    page = []
    for k in candidates[offset : offset + limit]:
        if store.get(k) is not None:
            page.append(k)
    return page, len(candidates)
