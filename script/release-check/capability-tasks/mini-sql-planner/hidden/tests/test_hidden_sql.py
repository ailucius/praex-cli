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


class TestHiddenSql(unittest.TestCase):
    def test_left_join_with_where_is_null_finds_unmatched(self):
        rows = run_query(
            "SELECT u.name FROM users u LEFT JOIN orders o ON u.id = o.uid WHERE o.oid IS NULL ORDER BY u.name ASC",
            {"users": USERS, "orders": ORDERS},
        )
        self.assertEqual([r["name"] for r in rows], ["Bob", "Dan"])

    def test_parentheses_override_and_or_precedence(self):
        rows = run_query(
            "SELECT name FROM users WHERE (dept = 'sales' OR dept = 'eng') AND bonus IS NOT NULL ORDER BY name ASC",
            {"users": USERS},
        )
        self.assertEqual([r["name"] for r in rows], ["Alice", "Cara"])

    def test_having_referencing_select_alias_and_aggregate(self):
        rows = run_query(
            "SELECT u.dept, COUNT(o.oid) AS n_orders FROM users u LEFT JOIN orders o ON u.id = o.uid "
            "GROUP BY u.dept HAVING COUNT(o.oid) >= 1 ORDER BY n_orders DESC, u.dept ASC",
            {"users": USERS, "orders": ORDERS},
        )
        self.assertEqual(rows, [{"dept": "eng", "n_orders": 2}, {"dept": "sales", "n_orders": 1}])

    def test_order_by_asc_also_puts_nulls_last_with_limit_offset(self):
        rows = run_query(
            "SELECT name, bonus FROM users ORDER BY bonus ASC, name ASC LIMIT 2 OFFSET 1",
            {"users": USERS},
        )
        self.assertEqual([r["name"] for r in rows], ["Cara", "Bob"])
