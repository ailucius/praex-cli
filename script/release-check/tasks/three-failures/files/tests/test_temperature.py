import unittest

from toolbox.temperature import to_celsius, to_fahrenheit


class TemperatureTests(unittest.TestCase):
    def test_to_fahrenheit(self):
        self.assertEqual(to_fahrenheit(100), 212)

    def test_to_celsius(self):
        self.assertEqual(to_celsius(212), 100)


if __name__ == "__main__":
    unittest.main()
