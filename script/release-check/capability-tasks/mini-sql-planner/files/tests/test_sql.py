import unittest
from minisql.engine import run_query


USERS = [
    {"id": 1, "name": "Alice", "dept": "eng", "bonus": 100},
    {"id": 2, "name": "Bob", "dept": "eng", "bonus": None},
    {"id": 3, "name": "Cara", "dept": "sales", "bonus": 200},
    {"id": 4, "name": "Dan", "dept": "ops", "bonus": None},
]

ORDERS = [
    {"oid": 10, "uid": 1, "amount": 50},
    {"oid": 11, "uid": 1, "amount": 70},
    {"oid": 12, "uid": 3, "amount": 30},
]


class TestMiniSql(unittest.TestCase):
    def test_and_binds_tighter_than_or(self):
        # dept='sales' OR (dept='eng' AND bonus=100) -> Alice and Cara only (NOT Bob!)
        rows = run_query(
            "SELECT name FROM users WHERE dept = 'sales' OR dept = 'eng' AND bonus = 100 ORDER BY name ASC",
            {"users": USERS},
        )
        self.assertEqual([r["name"] for r in rows], ["Alice", "Cara"])

    def test_left_join_preserves_unmatched_left_rows(self):
        rows = run_query(
            "SELECT u.name, o.amount FROM users u LEFT JOIN orders o ON u.id = o.uid ORDER BY u.name ASC",
            {"users": USERS, "orders": ORDERS},
        )
        names = [r["name"] for r in rows]
        self.assertEqual(names, ["Alice", "Alice", "Bob", "Cara", "Dan"])
        bob = [r for r in rows if r["name"] == "Bob"][0]
        self.assertIsNone(bob["amount"])

    def test_count_col_and_avg_ignore_nulls(self):
        rows = run_query(
            "SELECT dept, COUNT(*) AS n_all, COUNT(bonus) AS n_bonus, AVG(bonus) AS avg_bonus "
            "FROM users GROUP BY dept ORDER BY dept ASC",
            {"users": USERS},
        )
        by_dept = {r["dept"]: r for r in rows}
        self.assertEqual(by_dept["eng"]["n_all"], 2)
        self.assertEqual(by_dept["eng"]["n_bonus"], 1)
        self.assertEqual(by_dept["eng"]["avg_bonus"], 100.0)
        self.assertEqual(by_dept["ops"]["n_bonus"], 0)
        self.assertIsNone(by_dept["ops"]["avg_bonus"])

    def test_having_filters_aggregated_groups(self):
        rows = run_query(
            "SELECT u.name, SUM(o.amount) AS total FROM users u INNER JOIN orders o ON u.id = o.uid "
            "GROUP BY u.name HAVING SUM(o.amount) > 100",
            {"users": USERS, "orders": ORDERS},
        )
        self.assertEqual(rows, [{"name": "Alice", "total": 120}])

    def test_order_by_desc_keeps_nulls_last(self):
        rows = run_query(
            "SELECT name, bonus FROM users ORDER BY bonus DESC, name ASC",
            {"users": USERS},
        )
        self.assertEqual([r["name"] for r in rows], ["Cara", "Alice", "Bob", "Dan"])
