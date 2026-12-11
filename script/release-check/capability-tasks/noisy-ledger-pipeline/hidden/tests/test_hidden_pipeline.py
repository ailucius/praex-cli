import unittest
from ledger.ingest import LedgerIngestor
from ledger.money import to_minor, format_minor
from ledger.split import split_weighted
from ledger.report import summarize


class TestHiddenPipeline(unittest.TestCase):
    def test_negative_refund_split_conserves_exact_cents(self):
        shares = split_weighted(-100, {"a": 1, "b": 1, "c": 1})
        self.assertEqual(sum(shares.values()), -100)
        # Largest magnitude remainder -> 'a' gets -34, 'b'/'c' get -33
        self.assertEqual(shares, {"a": -34, "b": -33, "c": -33})

    def test_seven_way_uneven_split_hamilton_method(self):
        # 100 across weights 1, 2, 3 (total 6): exact 16.666..., 33.333..., 50.0
        # Floors: 16, 33, 50 (sum 99); largest remainder is x (4/6) -> 17, 33, 50
        shares = split_weighted(100, {"x": 1, "y": 2, "z": 3})
        self.assertEqual(shares, {"x": 17, "y": 33, "z": 50})
        self.assertEqual(sum(shares.values()), 100)

    def test_large_exact_decimal_no_float_loss(self):
        # Exceeds IEEE-754 float64 53-bit integer precision (> 9e15 minor units)
        self.assertEqual(to_minor("90071992547409.93", "USD"), 9007199254740993)
        with self.assertRaises(ValueError):
            to_minor("12.5", "JPY")
        with self.assertRaises(ValueError):
            to_minor("NaN", "USD")

    def test_multi_currency_and_tie_break_sorting(self):
        ing = LedgerIngestor()
        ing.ingest({"event_id": "1", "currency": "USD", "amount": "50.00", "splits": {"zeta": 1, "alpha": 1}})
        ing.ingest({"event_id": "2", "currency": "USD", "amount": "-10.00", "splits": {"neg": 1}})
        ing.ingest({"event_id": "3", "currency": "JPY", "amount": "1000", "splits": {"jp": 1}})
        rep = summarize(ing.postings)
        self.assertEqual(rep["USD"], [("alpha", "25.00"), ("zeta", "25.00"), ("neg", "-10.00")])
        self.assertEqual(rep["JPY"], [("jp", "1000")])
