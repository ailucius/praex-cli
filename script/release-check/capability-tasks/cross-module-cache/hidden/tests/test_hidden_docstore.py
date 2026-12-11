import unittest
from docstore.store import DocumentStore
from docstore.cache import PrefixCache
from docstore.snapshot import SnapshotManager
from docstore.query import list_page


class FakeClock:
    def __init__(self, t: float = 0.0):
        self.t = t

    def __call__(self) -> float:
        return self.t

    def advance(self, dt: float) -> None:
        self.t += dt


class TestHiddenDocStore(unittest.TestCase):
    def test_exact_key_and_nested_prefix_invalidation(self):
        store = DocumentStore()
        cache = PrefixCache(store)
        for k in ["a/b", "a/b/1", "a/b/2/x", "a/b2", "a/b2/1", "a/bc/1"]:
            cache.put(k, k)
        removed = cache.invalidate_prefix("a/b/")
        self.assertEqual(removed, 3)
        hits = cache.hits
        for k in ["a/b2", "a/b2/1", "a/bc/1"]:
            self.assertEqual(cache.get(k), k)
        self.assertEqual(cache.hits, hits + 3)

    def test_cache_tracks_external_store_writes_and_multi_restore(self):
        store = DocumentStore()
        cache = PrefixCache(store)
        snaps = SnapshotManager(store)
        cache.put("doc/x", 1)
        snaps.take("s1")
        store.put("doc/x", 2)  # bypasses cache directly on store
        self.assertEqual(cache.get("doc/x"), 2)
        snaps.take("s2")
        cache.put("doc/x", 3)
        self.assertEqual(cache.get("doc/x"), 3)
        snaps.restore("s1")
        self.assertEqual(cache.get("doc/x"), 1)
        # Subsequent hit should still use cache after sync
        h = cache.hits
        self.assertEqual(cache.get("doc/x"), 1)
        self.assertEqual(cache.hits, h + 1)
        snaps.restore("s2")
        self.assertEqual(cache.get("doc/x"), 2)

    def test_cache_does_not_serve_expired_ttl_entry(self):
        clock = FakeClock(50.0)
        store = DocumentStore(clock=clock)
        cache = PrefixCache(store)
        store.put("tok/1", "secret", ttl=10.0)
        self.assertEqual(cache.get("tok/1"), "secret")
        clock.advance(15.0)
        self.assertIsNone(cache.get("tok/1"))

    def test_list_page_empty_prefix_and_boundary_offsets(self):
        clock = FakeClock(1.0)
        store = DocumentStore(clock=clock)
        store.put("a", 1, ttl=2.0)
        store.put("b/1", 2)
        store.put("b/2", 3, ttl=2.0)
        store.put("b/3", 4)
        clock.advance(5.0)
        page, total = list_page(store, prefix="", offset=1, limit=5)
        self.assertEqual(total, 2)
        self.assertEqual(page, ["b/3"])
        empty_page, total2 = list_page(store, prefix="b", offset=10, limit=5)
        self.assertEqual(total2, 2)
        self.assertEqual(empty_page, [])
