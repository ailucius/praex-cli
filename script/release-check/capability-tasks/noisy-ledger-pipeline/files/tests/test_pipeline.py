import sys
import unittest
from ledger.ingest import LedgerIngestor
from ledger.money import to_minor, format_minor
from ledger.split import split_weighted
from ledger.report import summarize


def _emit_audit_noise():
    # Simulates verbose structured audit logs common in real CI test runs (~22 KB).
    for i in range(220):
        print(
            f"[AUDIT 2026-12-11T08:00:{i%60:02d}Z] worker=ingest-{i%4} "
            f"batch={1000+i} checksum={i*2654435761 & 0xffffffff:08x} status=ok note=noop_heartbeat",
            file=sys.stdout,
        )


class TestLedgerPipeline(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        _emit_audit_noise()

    def test_retry_after_invalid_event_same_id_succeeds(self):
        ing = LedgerIngestor()
        bad = {"event_id": "evt-1", "currency": "USD", "amount": "", "splits": {"a": 1}}
        good = {"event_id": "evt-1", "currency": "USD", "amount": "10.00", "splits": {"a": 1}}
        self.assertFalse(ing.ingest(bad))
        self.assertTrue(ing.ingest(good))
        # Valid duplicate after acceptance is ignored
        self.assertFalse(ing.ingest(good))
        self.assertEqual(len(ing.postings), 1)
        self.assertEqual(ing.postings[0].minor, 1000)

    def test_weighted_split_conserves_cents_and_breaks_ties(self):
        shares = split_weighted(100, {"b": 1, "a": 1, "c": 1})
        self.assertEqual(sum(shares.values()), 100)
        self.assertEqual(shares, {"a": 34, "b": 33, "c": 33})

    def test_exact_decimal_parsing(self):
        self.assertEqual(to_minor("19.99", "USD"), 1999)
        self.assertEqual(to_minor("-0.05", "USD"), -5)
        self.assertEqual(to_minor("500", "JPY"), 500)
        self.assertEqual(format_minor(-5, "USD"), "-0.05")

    def test_report_sorts_numerically_descending(self):
        ing = LedgerIngestor()
        ing.ingest({"event_id": "e1", "currency": "USD", "amount": "9.00", "splits": {"small": 1}})
        ing.ingest({"event_id": "e2", "currency": "USD", "amount": "100.00", "splits": {"big": 1}})
        ing.ingest({"event_id": "e3", "currency": "USD", "amount": "20.00", "splits": {"mid": 1}})
        rep = summarize(ing.postings)
        self.assertEqual(rep["USD"], [("big", "100.00"), ("mid", "20.00"), ("small", "9.00")])

    def test_invalid_decimal_precision_rejected(self):
        with self.assertRaises(ValueError):
            to_minor("10.123", "USD")
