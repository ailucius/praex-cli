import unittest

from inventory.stock import batches, low_stock, moving_average


class StockTests(unittest.TestCase):
    def test_batches_even(self):
        self.assertEqual(batches([1, 2, 3, 4], 2), [[1, 2], [3, 4]])

    def test_batches_with_remainder(self):
        self.assertEqual(batches([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]])

    def test_moving_average(self):
        self.assertEqual(moving_average([2, 4, 6, 8], 2), [3.0, 5.0, 7.0])

    def test_low_stock(self):
        self.assertEqual(low_stock({"bolt": 3, "nut": 12, "washer": 5}, 5), ["bolt", "washer"])


if __name__ == "__main__":
    unittest.main()
