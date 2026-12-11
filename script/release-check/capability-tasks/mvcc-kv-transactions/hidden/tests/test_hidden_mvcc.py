import unittest
from mvcc.store import ConflictError, MVCCStore, TransactionClosedError


class TestHiddenMVCC(unittest.TestCase):
    def test_gc_retains_intermediate_versions_for_multiple_snapshots(self):
        s = MVCCStore()
        for v in (1, 2, 3, 4, 5):
            w = s.begin()
            w.put("k", v)
            w.commit()
            if v == 1:
                r1 = s.begin()
            elif v == 3:
                r3 = s.begin()

        # v=2 and v=4 are not needed by r1 (needs 1), r3 (needs 3), or latest (needs 5)
        pruned = s.gc()
        self.assertGreaterEqual(pruned, 2)
        self.assertEqual(r1.get("k"), 1)
        self.assertEqual(r3.get("k"), 3)
        r1.abort()
        s.gc()
        self.assertEqual(r3.get("k"), 3)
        r3.abort()
        s.gc()
        self.assertEqual(s.version_count("k"), 1)

    def test_gc_drops_tombstone_once_no_reader_needs_pre_delete(self):
        s = MVCCStore()
        t = s.begin()
        t.put("tmp", "hi")
        t.commit()
        r = s.begin()
        d = s.begin()
        d.delete("tmp")
        d.commit()

        s.gc()
        self.assertEqual(r.get("tmp"), "hi")
        r.abort()
        s.gc()
        self.assertEqual(s.version_count("tmp"), 0)

    def test_concurrent_delete_vs_delete_raises_conflict(self):
        s = MVCCStore()
        t0 = s.begin()
        t0.put("k", 1)
        t0.commit()
        t1 = s.begin()
        t2 = s.begin()
        t1.delete("k")
        t2.delete("k")
        t1.commit()
        with self.assertRaises(ConflictError):
            t2.commit()

    def test_closed_transaction_rejects_operations(self):
        s = MVCCStore()
        t = s.begin()
        t.put("a", 1)
        t.commit()
        with self.assertRaises(TransactionClosedError):
            t.get("a")
        with self.assertRaises(TransactionClosedError):
            t.put("b", 2)
        with self.assertRaises(TransactionClosedError):
            t.commit()
