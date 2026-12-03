"""Read-only SQL validation.

The guard is intentionally conservative.  It allows one SELECT/WITH statement,
rejects every write/DDL/attachment/PRAGMA form, blocks file-reading SQLite
functions, and enforces a hard row cap by adding or clamping a top-level LIMIT.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field

from agent.config import MAX_ROWS, MAX_SQL_LENGTH

_FORBIDDEN_KEYWORDS = (
    "insert",
    "update",
    "delete",
    "drop",
    "alter",
    "create",
    "attach",
    "detach",
    "pragma",
    "vacuum",
    "reindex",
    "analyze",
    "begin",
    "commit",
    "rollback",
    "savepoint",
    "release",
    "truncate",
)

_FORBIDDEN_PATTERNS = (
    re.compile(r"\breplace\s+into\b", re.IGNORECASE),
    re.compile(r"\binto\s+(?:outfile|dumpfile)\b", re.IGNORECASE),
    re.compile(r"\bload_extension\s*\(", re.IGNORECASE),
    re.compile(r"\b(?:readfile|writefile|edit)\s*\(", re.IGNORECASE),
    re.compile(r"\bfts3_tokenizer\s*\(", re.IGNORECASE),
)

_LIMIT_TAIL_RE = re.compile(
    r"^\s*limit\s+(\d+)\s*(?:,\s*(\d+))?\s*(?:offset\s+(\d+))?\s*;?\s*$",
    re.IGNORECASE | re.DOTALL,
)


@dataclass
class GuardResult:
    allowed: bool
    sql: str
    reason: str = ""
    notes: list[str] = field(default_factory=list)
    limit_added: bool = False
    limit_clamped: bool = False


class SQLGuardError(ValueError):
    """Raised when a SQL string violates the read-only contract."""


def _mask_sql(sql: str) -> str:
    """Replace strings, quoted identifiers and comments with spaces.

    The returned string has exactly the same length as the input so positions
    can be mapped back to the original SQL.  This prevents keywords hidden in
    string literals from being treated as SQL and lets us find real semicolons.
    """

    out: list[str] = []
    i = 0
    n = len(sql)
    while i < n:
        ch = sql[i]

        if ch in ("'", '"', "`"):
            quote = ch
            out.append(" ")
            i += 1
            closed = False
            while i < n:
                if sql[i] == quote:
                    if i + 1 < n and sql[i + 1] == quote:
                        out.extend((" ", " "))
                        i += 2
                        continue
                    out.append(" ")
                    i += 1
                    closed = True
                    break
                out.append("\n" if sql[i] in "\r\n" else " ")
                i += 1
            if not closed:
                raise SQLGuardError("Unterminated quoted string or identifier.")
            continue

        if ch == "[":
            out.append(" ")
            i += 1
            closed = False
            while i < n:
                if sql[i] == "]":
                    out.append(" ")
                    i += 1
                    closed = True
                    break
                out.append("\n" if sql[i] in "\r\n" else " ")
                i += 1
            if not closed:
                raise SQLGuardError("Unterminated bracketed identifier.")
            continue

        if ch == "-" and i + 1 < n and sql[i + 1] == "-":
            out.extend((" ", " "))
            i += 2
            while i < n and sql[i] not in "\r\n":
                out.append(" ")
                i += 1
            continue

        if ch == "/" and i + 1 < n and sql[i + 1] == "*":
            out.extend((" ", " "))
            i += 2
            while i + 1 < n and not (sql[i] == "*" and sql[i + 1] == "/"):
                out.append("\n" if sql[i] in "\r\n" else " ")
                i += 1
            if i + 1 >= n:
                raise SQLGuardError("Unterminated block comment.")
            out.extend((" ", " "))
            i += 2
            continue

        out.append(ch)
        i += 1

    return "".join(out)


def _top_level_limit_positions(masked: str) -> list[int]:
    positions: list[int] = []
    depth = 0
    i = 0
    n = len(masked)
    while i < n:
        ch = masked[i]
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth = max(0, depth - 1)
        elif depth == 0 and masked[i : i + 5].lower() == "limit":
            before = masked[i - 1] if i > 0 else " "
            after = masked[i + 5] if i + 5 < n else " "
            if not (before.isalnum() or before == "_") and not (
                after.isalnum() or after == "_"
            ):
                positions.append(i)
                i += 5
                continue
        i += 1
    return positions


def _strip_one_trailing_semicolon(sql: str, masked: str) -> str:
    """Remove the single trailing semicolon (outside strings/comments)."""

    semicolons = [i for i, ch in enumerate(masked) if ch == ";"]
    if len(semicolons) == 1 and not masked[semicolons[0] + 1 :].strip():
        return sql[: semicolons[0]] + sql[semicolons[0] + 1 :]
    return sql


def validate_sql(sql: str, *, max_rows: int = MAX_ROWS) -> GuardResult:
    """Validate and normalise one read-only SQL statement."""

    if not isinstance(sql, str) or not sql.strip():
        return GuardResult(False, sql or "", "Empty SQL statement.")
    if "\x00" in sql:
        return GuardResult(False, sql, "SQL contains a NUL byte.")
    if len(sql) > MAX_SQL_LENGTH:
        return GuardResult(
            False, sql, f"SQL exceeds the {MAX_SQL_LENGTH:,} character limit."
        )

    try:
        masked = _mask_sql(sql)
    except SQLGuardError as exc:
        return GuardResult(False, sql, str(exc))

    stripped = masked.strip()
    if not stripped:
        return GuardResult(False, sql, "SQL contains no executable statement.")

    first_token = re.match(r"^([A-Za-z_]+)", stripped)
    if not first_token or first_token.group(1).lower() not in {"select", "with"}:
        return GuardResult(
            False,
            sql,
            "Only a single read-only SELECT or WITH query is allowed.",
        )
    if not re.search(r"\bselect\b", stripped, re.IGNORECASE):
        return GuardResult(False, sql, "A WITH query must end in a SELECT.")

    for keyword in _FORBIDDEN_KEYWORDS:
        if re.search(rf"\b{keyword}\b", stripped, re.IGNORECASE):
            return GuardResult(
                False,
                sql,
                f"Blocked by the read-only safety guard: '{keyword.upper()}' is not allowed.",
            )

    for pattern in _FORBIDDEN_PATTERNS:
        if pattern.search(stripped):
            return GuardResult(
                False,
                sql,
                "Blocked by the read-only safety guard: file/database extension "
                "functions are not allowed.",
            )

    # A single trailing semicolon is fine; anything else means multiple
    # statements were smuggled into the string.
    semicolons = [i for i, ch in enumerate(masked) if ch == ";"]
    if semicolons:
        trailing_ok = (
            len(semicolons) == 1 and not masked[semicolons[0] + 1 :].strip()
        )
        if not trailing_ok:
            return GuardResult(
                False,
                sql,
                "Blocked by the read-only safety guard: multiple statements are not allowed.",
            )

    notes: list[str] = []
    limit_added = False
    limit_clamped = False
    working_sql = sql.rstrip()
    working_sql = _strip_one_trailing_semicolon(working_sql, masked.rstrip())
    working_sql = working_sql.rstrip()

    limit_positions = _top_level_limit_positions(masked)
    if not limit_positions:
        working_sql = f"{working_sql}\nLIMIT {int(max_rows)}"
        limit_added = True
        notes.append(f"Added a protective LIMIT {int(max_rows)}.")
    else:
        pos = limit_positions[-1]
        tail = working_sql[pos:]
        match = _LIMIT_TAIL_RE.match(tail)
        if not match:
            return GuardResult(
                False,
                sql,
                "Blocked by the read-only safety guard: LIMIT must use a literal "
                "integer row count.",
            )
        if match.group(2) is not None:
            count_span = match.span(2)
            count = int(match.group(2))
        else:
            count_span = match.span(1)
            count = int(match.group(1))
        if count > int(max_rows):
            working_sql = (
                working_sql[:pos]
                + tail[: count_span[0]]
                + str(int(max_rows))
                + tail[count_span[1] :]
            )
            limit_clamped = True
            notes.append(f"Clamped LIMIT {count} to the maximum {int(max_rows)}.")
        elif count < 0:
            return GuardResult(
                False, sql, "Blocked by the read-only safety guard: negative LIMIT."
            )

    return GuardResult(
        True,
        working_sql,
        "",
        notes=notes,
        limit_added=limit_added,
        limit_clamped=limit_clamped,
    )
