import unittest

from toolbox.ranges import clamp, spread


class RangeTests(unittest.TestCase):
    def test_clamp(self):
        self.assertEqual(clamp(15, 0, 10), 10)
        self.assertEqual(clamp(-3, 0, 10), 0)
        self.assertEqual(clamp(4, 0, 10), 4)

    def test_spread(self):
        self.assertEqual(spread([3, 9, 1, 4]), 8)


if __name__ == "__main__":
    unittest.main()
