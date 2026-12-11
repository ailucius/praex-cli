import unittest
from docstore.store import DocumentStore
from docstore.cache import PrefixCache
from docstore.snapshot import SnapshotManager
from docstore.query import list_page


class FakeClock:
    def __init__(self, t: float = 100.0):
        self.t = t

    def __call__(self) -> float:
        return self.t

    def advance(self, dt: float) -> None:
        self.t += dt


class TestDocStore(unittest.TestCase):
    def test_basic_cache_hit_and_miss(self):
        store = DocumentStore()
        cache = PrefixCache(store)
        store.put("app/config", {"v": 1})
        self.assertEqual(cache.get("app/config"), {"v": 1})
        self.assertEqual(cache.get("app/config"), {"v": 1})
        self.assertEqual(cache.misses, 1)
        self.assertEqual(cache.hits, 1)

    def test_invalidate_prefix_respects_segment_boundary(self):
        store = DocumentStore()
        cache = PrefixCache(store)
        cache.put("user/1", "alice")
        cache.put("user/2", "bob")
        cache.put("user_admin/1", "root")
        cache.put("users/9", "carol")

        removed = cache.invalidate_prefix("user")
        self.assertEqual(removed, 2)
        # user_admin/1 and users/9 must still be cached hits
        hits_before = cache.hits
        self.assertEqual(cache.get("user_admin/1"), "root")
        self.assertEqual(cache.get("users/9"), "carol")
        self.assertEqual(cache.hits, hits_before + 2)

    def test_snapshot_restore_invalidates_stale_cache(self):
        store = DocumentStore()
        cache = PrefixCache(store)
        snaps = SnapshotManager(store)

        cache.put("cfg/mode", "safe")
        self.assertEqual(cache.get("cfg/mode"), "safe")
        snaps.take("v1")

        cache.put("cfg/mode", "fast")
        cache.put("cfg/extra", True)
        self.assertEqual(cache.get("cfg/mode"), "fast")
        self.assertEqual(cache.get("cfg/extra"), True)

        snaps.restore("v1")
        self.assertEqual(cache.get("cfg/mode"), "safe")
        self.assertIsNone(cache.get("cfg/extra"))

    def test_list_page_skips_expired_before_pagination(self):
        clock = FakeClock(10.0)
        store = DocumentStore(clock=clock)
        store.put("jobs/01", "a", ttl=5.0)
        store.put("jobs/02", "b", ttl=5.0)
        store.put("jobs/03", "c", ttl=50.0)
        store.put("jobs/04", "d", ttl=50.0)
        store.put("jobs/05", "e", ttl=50.0)

        clock.advance(10.0)  # jobs/01 and jobs/02 are now expired
        page1, total1 = list_page(store, prefix="jobs", offset=0, limit=2)
        page2, total2 = list_page(store, prefix="jobs", offset=2, limit=2)
        self.assertEqual(total1, 3)
        self.assertEqual(total2, 3)
        self.assertEqual(page1, ["jobs/03", "jobs/04"])
        self.assertEqual(page2, ["jobs/05"])

    def test_delete_clears_cache(self):
        store = DocumentStore()
        cache = PrefixCache(store)
        cache.put("k/1", 42)
        self.assertTrue(cache.delete("k/1"))
        self.assertIsNone(cache.get("k/1"))
