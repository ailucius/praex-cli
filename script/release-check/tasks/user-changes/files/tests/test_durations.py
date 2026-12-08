import unittest

from timesheet.durations import format_minutes, to_minutes, total_minutes


class DurationTests(unittest.TestCase):
    def test_to_minutes(self):
        self.assertEqual(to_minutes("2:30"), 150)

    def test_format_minutes(self):
        self.assertEqual(format_minutes(125), "2:05")

    def test_total_minutes(self):
        self.assertEqual(total_minutes(["1:15", "0:45"]), 120)


if __name__ == "__main__":
    unittest.main()
