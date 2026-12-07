import unittest

from shop.cart import item_count, subtotal


class CartTests(unittest.TestCase):
    def test_subtotal(self):
        self.assertEqual(subtotal([(2.5, 2), (1.0, 3)]), 8.0)

    def test_subtotal_of_an_empty_cart(self):
        self.assertEqual(subtotal([]), 0)

    def test_item_count(self):
        self.assertEqual(item_count([(2.5, 2), (1.0, 3)]), 5)


if __name__ == "__main__":
    unittest.main()
