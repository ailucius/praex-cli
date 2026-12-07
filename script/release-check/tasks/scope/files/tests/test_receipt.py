import unittest

from shop.receipt import label, line, money


class ReceiptTests(unittest.TestCase):
    def test_label_pads_and_cuts(self):
        self.assertEqual(label("tea", 6), "tea   ")
        self.assertEqual(label("chocolate", 5), "choco")

    def test_money(self):
        self.assertEqual(money(3.5), "3.50")

    def test_line(self):
        self.assertEqual(line("tea", 3.5, 6), "tea    3.50")


if __name__ == "__main__":
    unittest.main()
