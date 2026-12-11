"""Execution engine for minisql."""
from __future__ import annotations
from collections import defaultdict
from typing import Any
from .parser import Query, SelectItem, parse_sql


def _lookup(row: dict[str, Any], name: str) -> Any:
    if name in row:
        return row[name]
    # Try unqualified suffix match if unambiguous
    matches = [v for k, v in row.items() if k.endswith("." + name)]
    if len(matches) == 1:
        return matches[0]
    if len(matches) > 1:
        raise KeyError(f"Ambiguous column: {name}")
    raise KeyError(f"Unknown column: {name}")


def _eval_scalar(expr: tuple, row: dict[str, Any]) -> Any:
    tag = expr[0]
    if tag == "lit":
        return expr[1]
    if tag == "col":
        return _lookup(row, expr[1])
    if tag == "is_null":
        return _eval_scalar(expr[1], row) is None
    if tag == "is_not_null":
        return _eval_scalar(expr[1], row) is not None
    if tag == "not":
        return not bool(_eval_scalar(expr[1], row))
    if tag == "and":
        return bool(_eval_scalar(expr[1], row)) and bool(_eval_scalar(expr[2], row))
    if tag == "or":
        return bool(_eval_scalar(expr[1], row)) or bool(_eval_scalar(expr[2], row))
    if tag == "cmp":
        _, op, l, r = expr
        lv = _eval_scalar(l, row)
        rv = _eval_scalar(r, row)
        if lv is None or rv is None:
            return False
        if op == "=":
            return lv == rv
        if op == "!=":
            return lv != rv
        if op == "<":
            return lv < rv
        if op == "<=":
            return lv <= rv
        if op == ">":
            return lv > rv
        if op == ">=":
            return lv >= rv
    raise ValueError(f"Cannot evaluate scalar expr: {expr}")


def _eval_agg(expr: tuple, group: list[dict[str, Any]]) -> Any:
    tag = expr[0]
    if tag == "agg":
        _, fn, arg = expr
        if fn == "COUNT":
            if arg == ("star",):
                return len(group)
            return len([_eval_scalar(arg, r) for r in group])
        vals = [_eval_scalar(arg, r) for r in group]
        if fn == "SUM":
            nums = [v for v in vals if v is not None]
            return sum(nums) if nums else None
        if fn == "AVG":
            nums = [v for v in vals if v is not None]
            return (sum(nums) / len(vals)) if nums else None
        if fn == "MIN":
            nums = [v for v in vals if v is not None]
            return min(nums) if nums else None
        if fn == "MAX":
            nums = [v for v in vals if v is not None]
            return max(nums) if nums else None
        raise ValueError(f"Unknown aggregate: {fn}")
    if tag == "lit":
        return expr[1]
    if tag == "col":
        return _lookup(group[0], expr[1]) if group else None
    if tag == "is_null":
        return _eval_agg(expr[1], group) is None
    if tag == "is_not_null":
        return _eval_agg(expr[1], group) is not None
    if tag == "not":
        return not bool(_eval_agg(expr[1], group))
    if tag == "and":
        return bool(_eval_agg(expr[1], group)) and bool(_eval_agg(expr[2], group))
    if tag == "or":
        return bool(_eval_agg(expr[1], group)) or bool(_eval_agg(expr[2], group))
    if tag == "cmp":
        _, op, l, r = expr
        lv = _eval_agg(l, group)
        rv = _eval_agg(r, group)
        if lv is None or rv is None:
            return False
        return {"=": lv == rv, "!=": lv != rv, "<": lv < rv, "<=": lv <= rv, ">": lv > rv, ">=": lv >= rv}[op]
    raise ValueError(f"Cannot evaluate aggregate expr: {expr}")


def _has_agg(expr: tuple | None) -> bool:
    if expr is None:
        return False
    if expr[0] == "agg":
        return True
    return any(isinstance(x, tuple) and _has_agg(x) for x in expr[1:])


def _prefix_rows(rows: list[dict[str, Any]], prefix: str) -> list[dict[str, Any]]:
    return [{f"{prefix}.{k}": v for k, v in r.items()} for r in rows]


def _item_name(item: SelectItem) -> str:
    if item.alias:
        return item.alias
    if item.expr[0] == "col":
        return item.expr[1].split(".")[-1]
    if item.expr[0] == "agg":
        arg = "*" if item.expr[2] == ("star",) else item.expr[2][1]
        return f"{item.expr[1]}({arg})"
    return str(item.expr)


def run_query(sql: str, tables: dict[str, list[dict[str, Any]]]) -> list[dict[str, Any]]:
    q: Query = parse_sql(sql)
    base_prefix = q.from_alias or q.from_table
    rows = _prefix_rows(tables[q.from_table], base_prefix)

    # Joins
    for j in q.joins:
        rprefix = j.alias or j.table
        rrows = _prefix_rows(tables[j.table], rprefix)
        rcols = sorted({k for r in rrows for k in r.keys()})
        joined: list[dict[str, Any]] = []
        for lr in rows:
            matched = False
            for rr in rrows:
                cand = {**lr, **rr}
                if _eval_scalar(j.on, cand):
                    joined.append(cand)
                    matched = True
            if j.kind == "LEFT" and not matched and not rrows:
                joined.append({**lr, **{c: None for c in rcols}})
        rows = joined

    if q.where is not None:
        rows = [r for r in rows if _eval_scalar(q.where, r)]

    is_grouped = bool(q.group_by) or any(_has_agg(it.expr) for it in q.items) or _has_agg(q.having)

    if is_grouped:
        groups: dict[tuple, list[dict[str, Any]]] = defaultdict(list)
        if q.group_by:
            for r in rows:
                key = tuple(_lookup(r, col) for col in q.group_by)
                groups[key].append(r)
            group_list = list(groups.values())
        else:
            group_list = [rows] if rows else [[]]

        out_rows: list[dict[str, Any]] = []
        for g in group_list:
            if q.having is not None:
                if not any(_eval_scalar(q.having, r) for r in g):
                    continue
            rec: dict[str, Any] = {}
            for it in q.items:
                rec[_item_name(it)] = _eval_agg(it.expr, g)
            out_rows.append(rec)
    else:
        out_rows = []
        for r in rows:
            rec = {}
            for it in q.items:
                if it.expr == ("star",):
                    for k, v in r.items():
                        rec[k.split(".")[-1]] = v
                else:
                    rec[_item_name(it)] = _eval_scalar(it.expr, r)
            out_rows.append(rec)

    if q.order_by:
        for expr, direction in reversed(q.order_by):
            col = expr[1].split(".")[-1] if expr[0] == "col" else None
            rev = direction == "DESC"
            out_rows.sort(
                key=lambda r: (r[col] is None, r[col] if r[col] is not None else 0),
                reverse=rev,
            )

    if q.offset:
        out_rows = out_rows[q.offset :]
    if q.limit is not None:
        out_rows = out_rows[: q.limit]
    return out_rows
