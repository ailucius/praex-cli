# minisql

Small in-memory SQL query engine over Python tables (lists of dicts).

Supported SQL semantics (standard SQL):
- `SELECT <cols|aggregates> FROM <table [alias]> [INNER|LEFT JOIN <table [alias]> ON <expr>] [WHERE <expr>] [GROUP BY <col,...>] [HAVING <expr>] [ORDER BY <expr [ASC|DESC],...>] [LIMIT <n>] [OFFSET <n>]`
- Operator precedence in boolean expressions: `NOT` > `AND` > `OR`; parentheses override precedence.
- `NULL` semantics:
  - `col = NULL` and `col != NULL` evaluate to `False` in filters; use `IS NULL` / `IS NOT NULL`.
  - `LEFT JOIN` keeps every row from the left table; if no right row matches the `ON` condition, right columns are `None`. `WHERE` runs AFTER the join.
  - `COUNT(*)` counts all rows in a group; `COUNT(col)` counts only rows where `col is not None`.
  - `SUM(col)` ignores `None` (returns `None` if all values are `None`); `AVG(col)` averages only non-`None` values (returns `None` if none).
  - `HAVING` filters aggregated groups (after `GROUP BY`), not raw input rows.
  - `ORDER BY` places `None` (`NULL`) values LAST for both `ASC` and `DESC`.
