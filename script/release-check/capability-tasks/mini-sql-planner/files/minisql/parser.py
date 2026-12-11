"""Tokenizer and recursive-descent parser for a subset of SQL."""
from __future__ import annotations
from dataclasses import dataclass
import re

TOKEN_RE = re.compile(
    r"\s*(?:"
    r"(?P<NUMBER>-?\d+(?:\.\d+)?)"
    r"|(?P<STRING>'(?:[^']|'')*')"
    r"|(?P<OP><=|>=|!=|<>|=|<|>|\(|\)|,|\*)"
    r"|(?P<IDENT>[A-Za-z_][A-Za-z0-9_.]*)"
    r")"
)

KEYWORDS = {
    "SELECT", "FROM", "INNER", "LEFT", "JOIN", "ON", "WHERE", "GROUP", "BY",
    "HAVING", "ORDER", "ASC", "DESC", "LIMIT", "OFFSET", "AND", "OR", "NOT",
    "IS", "NULL", "AS",
}


@dataclass
class Token:
    kind: str
    value: str


def tokenize(sql: str) -> list[Token]:
    pos = 0
    tokens: list[Token] = []
    while pos < len(sql):
        if sql[pos].isspace():
            pos += 1
            continue
        m = TOKEN_RE.match(sql, pos)
        if not m:
            raise SyntaxError(f"Unexpected token at {pos}: {sql[pos:pos+20]!r}")
        pos = m.end()
        kind = m.lastgroup
        val = m.group(kind)
        if kind == "IDENT" and val.upper() in KEYWORDS:
            tokens.append(Token("KW", val.upper()))
        else:
            tokens.append(Token(kind, val))
    return tokens


@dataclass
class SelectItem:
    expr: tuple
    alias: str | None = None


@dataclass
class JoinClause:
    kind: str  # "INNER" or "LEFT"
    table: str
    alias: str | None
    on: tuple


@dataclass
class Query:
    items: list[SelectItem]
    from_table: str
    from_alias: str | None
    joins: list[JoinClause]
    where: tuple | None
    group_by: list[str]
    having: tuple | None
    order_by: list[tuple[tuple, str]]
    limit: int | None
    offset: int


class Parser:
    def __init__(self, tokens: list[Token]):
        self.tokens = tokens
        self.i = 0

    def peek(self) -> Token | None:
        return self.tokens[self.i] if self.i < len(self.tokens) else None

    def match_kw(self, *kws: str) -> str | None:
        t = self.peek()
        if t and t.kind == "KW" and t.value in kws:
            self.i += 1
            return t.value
        return None

    def expect_kw(self, kw: str) -> None:
        if not self.match_kw(kw):
            raise SyntaxError(f"Expected {kw}, got {self.peek()}")

    def match_op(self, *ops: str) -> str | None:
        t = self.peek()
        if t and t.kind == "OP" and t.value in ops:
            self.i += 1
            return t.value
        return None

    def expect_ident(self) -> str:
        t = self.peek()
        if t and t.kind == "IDENT":
            self.i += 1
            return t.value
        raise SyntaxError(f"Expected identifier, got {t}")

    def parse_query(self) -> Query:
        self.expect_kw("SELECT")
        items = self._parse_select_items()
        self.expect_kw("FROM")
        from_table = self.expect_ident()
        from_alias = self._parse_opt_alias()

        joins: list[JoinClause] = []
        while True:
            kind = self.match_kw("INNER", "LEFT")
            if kind:
                self.expect_kw("JOIN")
            elif self.match_kw("JOIN"):
                kind = "INNER"
            else:
                break
            jtable = self.expect_ident()
            jalias = self._parse_opt_alias()
            self.expect_kw("ON")
            on_expr = self._parse_expr()
            joins.append(JoinClause(kind=kind, table=jtable, alias=jalias, on=on_expr))

        where = self._parse_expr() if self.match_kw("WHERE") else None

        group_by: list[str] = []
        if self.match_kw("GROUP"):
            self.expect_kw("BY")
            group_by.append(self.expect_ident())
            while self.match_op(","):
                group_by.append(self.expect_ident())

        having = self._parse_expr() if self.match_kw("HAVING") else None

        order_by: list[tuple[tuple, str]] = []
        if self.match_kw("ORDER"):
            self.expect_kw("BY")
            while True:
                expr = self._parse_atom()
                direction = self.match_kw("ASC", "DESC") or "ASC"
                order_by.append((expr, direction))
                if not self.match_op(","):
                    break

        limit = None
        if self.match_kw("LIMIT"):
            t = self.peek()
            if not t or t.kind != "NUMBER":
                raise SyntaxError("Expected number after LIMIT")
            self.i += 1
            limit = int(t.value)

        offset = 0
        if self.match_kw("OFFSET"):
            t = self.peek()
            if not t or t.kind != "NUMBER":
                raise SyntaxError("Expected number after OFFSET")
            self.i += 1
            offset = int(t.value)

        if self.peek() is not None:
            raise SyntaxError(f"Trailing token: {self.peek()}")

        return Query(items, from_table, from_alias, joins, where, group_by, having, order_by, limit, offset)

    def _parse_opt_alias(self) -> str | None:
        if self.match_kw("AS"):
            return self.expect_ident()
        t = self.peek()
        if t and t.kind == "IDENT":
            self.i += 1
            return t.value
        return None

    def _parse_select_items(self) -> list[SelectItem]:
        items: list[SelectItem] = []
        while True:
            if self.match_op("*"):
                items.append(SelectItem(("star",), None))
            else:
                expr = self._parse_atom()
                alias = self._parse_opt_alias()
                items.append(SelectItem(expr, alias))
            if not self.match_op(","):
                break
        return items

    def _parse_expr(self) -> tuple:
        return self._parse_and()

    def _parse_and(self) -> tuple:
        left = self._parse_or()
        while self.match_kw("AND"):
            right = self._parse_or()
            left = ("and", left, right)
        return left

    def _parse_or(self) -> tuple:
        left = self._parse_not()
        while self.match_kw("OR"):
            right = self._parse_not()
            left = ("or", left, right)
        return left

    def _parse_not(self) -> tuple:
        if self.match_kw("NOT"):
            return ("not", self._parse_not())
        return self._parse_cmp()

    def _parse_cmp(self) -> tuple:
        if self.match_op("("):
            inner = self._parse_expr()
            if not self.match_op(")"):
                raise SyntaxError("Missing closing ')'")
            return inner
        left = self._parse_atom()
        if self.match_kw("IS"):
            neg = bool(self.match_kw("NOT"))
            self.expect_kw("NULL")
            return ("is_not_null" if neg else "is_null", left)
        op = self.match_op("=", "!=", "<>", "<=", ">=", "<", ">")
        if op:
            right = self._parse_atom()
            return ("cmp", "!=" if op == "<>" else op, left, right)
        return left

    def _parse_atom(self) -> tuple:
        t = self.peek()
        if not t:
            raise SyntaxError("Unexpected end of query")
        if t.kind == "NUMBER":
            self.i += 1
            return ("lit", float(t.value) if "." in t.value else int(t.value))
        if t.kind == "STRING":
            self.i += 1
            return ("lit", t.value[1:-1].replace("''", "'"))
        if t.kind == "KW" and t.value == "NULL":
            self.i += 1
            return ("lit", None)
        if t.kind == "IDENT":
            self.i += 1
            name = t.value
            if self.match_op("("):
                if self.match_op("*"):
                    arg = ("star",)
                else:
                    arg = self._parse_atom()
                if not self.match_op(")"):
                    raise SyntaxError("Missing ')' in function call")
                return ("agg", name.upper(), arg)
            return ("col", name)
        raise SyntaxError(f"Unexpected atom: {t}")


def parse_sql(sql: str) -> Query:
    return Parser(tokenize(sql)).parse_query()
