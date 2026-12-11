import unittest
from mvcc.store import ConflictError, MVCCStore


class TestMVCC(unittest.TestCase):
    def test_snapshot_isolation_hides_later_commits(self):
        s = MVCCStore()
        t0 = s.begin()
        t0.put("x", 1)
        t0.commit()

        t1 = s.begin()
        t2 = s.begin()
        t2.put("x", 2)
        t2.commit()

        # t1 must still see its snapshot (x == 1)
        self.assertEqual(t1.get("x"), 1)
        t1.abort()

        t3 = s.begin()
        self.assertEqual(t3.get("x"), 2)
        t3.abort()

    def test_scan_reflects_own_puts_and_deletes(self):
        s = MVCCStore()
        t0 = s.begin()
        t0.put("u/1", "alice")
        t0.put("u/2", "bob")
        t0.commit()

        t1 = s.begin()
        t1.delete("u/1")
        t1.put("u/2", "bobby")
        t1.put("u/3", "carol")
        self.assertEqual(t1.scan("u/"), [("u/2", "bobby"), ("u/3", "carol")])
        t1.abort()

    def test_write_write_conflict_including_concurrent_delete(self):
        s = MVCCStore()
        t0 = s.begin()
        t0.put("k", "v0")
        t0.commit()

        t1 = s.begin()
        t2 = s.begin()
        t2.delete("k")
        t2.commit()

        t1.put("other", "should_not_commit")
        t1.put("k", "v1")
        with self.assertRaises(ConflictError):
            t1.commit()

        t3 = s.begin()
        self.assertIsNone(t3.get("k"))
        self.assertIsNone(t3.get("other"))
        t3.abort()

    def test_gc_preserves_versions_needed_by_open_snapshot(self):
        s = MVCCStore()
        t0 = s.begin()
        t0.put("a", 1)
        t0.commit()

        reader = s.begin()  # needs a=1
        for val in (2, 3, 4):
            w = s.begin()
            w.put("a", val)
            w.commit()

        s.gc()
        self.assertEqual(reader.get("a"), 1)
        reader.abort()

        s.gc()
        self.assertEqual(s.version_count("a"), 1)

    def test_disjoint_concurrent_writes_both_commit(self):
        s = MVCCStore()
        t1 = s.begin()
        t2 = s.begin()
        t1.put("a", 1)
        t2.put("b", 2)
        t1.commit()
        t2.commit()
        t3 = s.begin()
        self.assertEqual(t3.scan(""), [("a", 1), ("b", 2)])
        t3.abort()
