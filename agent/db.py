"""Read-only SQLite access and live schema introspection.

The database is always opened with SQLite's ``mode=ro`` URI flag and
``PRAGMA query_only=ON``.  The same module powers the agent and the dashboard;
the agent additionally runs every SQL string through :mod:`agent.sql_guard`.
"""

from __future__ import annotations

import sqlite3
import threading
import time
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path
from typing import Any, Iterable, Sequence

import pandas as pd

from agent.config import DB_PATH, QUERY_TIMEOUT_SECONDS

_LOW_CARDINALITY_LIMIT = 20
_MAX_PROFILE_COLUMNS = 8


@dataclass
class ExecutionResult:
    """Outcome of a single read-only SQL execution."""

    sql: str
    columns: list[str] = field(default_factory=list)
    rows: list[tuple[Any, ...]] = field(default_factory=list)
    df: pd.DataFrame = field(default_factory=pd.DataFrame)
    elapsed_ms: float = 0.0
    truncated: bool = False
    error: str | None = None

    @property
    def row_count(self) -> int:
        return len(self.rows)

    @property
    def ok(self) -> bool:
        return self.error is None

    def to_dict(self, include_df: bool = True) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "sql": self.sql,
            "columns": self.columns,
            "rows": self.rows,
            "elapsed_ms": self.elapsed_ms,
            "truncated": self.truncated,
            "error": self.error,
            "row_count": self.row_count,
        }
        if include_df:
            payload["df"] = self.df
        return payload


def _quote_identifier(name: str) -> str:
    """Quote an identifier discovered from sqlite_master."""

    return '"' + str(name).replace('"', '""') + '"'


def _dedupe_columns(columns: Sequence[str]) -> list[str]:
    seen: dict[str, int] = {}
    result: list[str] = []
    for raw in columns:
        name = str(raw)
        if name not in seen:
            seen[name] = 1
            result.append(name)
        else:
            seen[name] += 1
            result.append(f"{name}_{seen[name]}")
    return result


class Database:
    """A thread-safe, read-only handle to the university database."""

    def __init__(self, path: str | Path = DB_PATH, *, timeout: float = QUERY_TIMEOUT_SECONDS):
        self.path = Path(path).expanduser().resolve()
        if not self.path.exists():
            raise FileNotFoundError(f"Database not found: {self.path}")
        self.timeout = float(timeout)
        self._lock = threading.RLock()
        self._uri = self.path.as_uri() + "?mode=ro"
        self._conn = sqlite3.connect(
            self._uri,
            uri=True,
            check_same_thread=False,
            timeout=self.timeout,
        )
        self._conn.row_factory = sqlite3.Row
        # Defense in depth: mode=ro already prevents writes; query_only also
        # blocks accidental writes through any future connection path.
        self._conn.execute("PRAGMA query_only = ON")
        self._conn.execute("PRAGMA foreign_keys = ON")
        self._schema_cache: str | None = None

    # ------------------------------------------------------------------
    # Introspection
    # ------------------------------------------------------------------
    @property
    def table_names(self) -> list[str]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT name FROM sqlite_master "
                "WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
            ).fetchall()
        return [str(row[0]) for row in rows]

    def table_info(self, table: str) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                f"PRAGMA table_info({_quote_identifier(table)})"
            ).fetchall()
        return [
            {
                "cid": int(row["cid"]),
                "name": str(row["name"]),
                "type": str(row["type"] or ""),
                "notnull": bool(row["notnull"]),
                "default": row["dflt_value"],
                "pk": int(row["pk"]),
            }
            for row in rows
        ]

    def foreign_keys(self, table: str) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                f"PRAGMA foreign_key_list({_quote_identifier(table)})"
            ).fetchall()
        return [
            {
                "table": str(row["table"]),
                "from": str(row["from"]),
                "to": str(row["to"]),
                "on_update": str(row["on_update"]),
                "on_delete": str(row["on_delete"]),
            }
            for row in rows
        ]

    def row_count(self, table: str) -> int:
        with self._lock:
            row = self._conn.execute(
                f"SELECT COUNT(*) FROM {_quote_identifier(table)}"
            ).fetchone()
        return int(row[0]) if row else 0

    def distinct_values(
        self, table: str, column: str, *, limit: int = _LOW_CARDINALITY_LIMIT
    ) -> list[tuple[Any, int]]:
        sql = (
            f"SELECT {_quote_identifier(column)}, COUNT(*) AS n "
            f"FROM {_quote_identifier(table)} "
            f"GROUP BY {_quote_identifier(column)} "
            f"ORDER BY n DESC LIMIT {int(limit) + 1}"
        )
        with self._lock:
            rows = self._conn.execute(sql).fetchall()
        if len(rows) > limit:
            return []
        return [(row[0], int(row[1])) for row in rows]

    def _column_profile(self, table: str, column: str, type_name: str) -> dict[str, Any]:
        quoted_col = _quote_identifier(column)
        quoted_table = _quote_identifier(table)
        with self._lock:
            null_row = self._conn.execute(
                f"SELECT COUNT(*) - COUNT({quoted_col}) FROM {quoted_table}"
            ).fetchone()
            nulls = int(null_row[0]) if null_row else 0
            distinct_row = self._conn.execute(
                f"SELECT COUNT(DISTINCT {quoted_col}) FROM {quoted_table}"
            ).fetchone()
            distinct_count = int(distinct_row[0]) if distinct_row else 0

        profile: dict[str, Any] = {"nulls": nulls, "distinct_count": distinct_count}
        upper_type = type_name.upper()
        if any(token in upper_type for token in ("INT", "REAL", "FLOAT", "DOUBLE", "NUMERIC")):
            with self._lock:
                numeric_row = self._conn.execute(
                    f"SELECT MIN({quoted_col}), MAX({quoted_col}), AVG({quoted_col}) "
                    f"FROM {quoted_table}"
                ).fetchone()
            if numeric_row:
                profile["min"] = numeric_row[0]
                profile["max"] = numeric_row[1]
                profile["avg"] = numeric_row[2]
        return profile

    def schema_context_for(self, tables: Iterable[str] | None = None) -> str:
        """Build a compact, dynamically introspected schema description.

        The output is markdown injected into the agent's prompts.  It contains
        table definitions, keys, relationships, a few sample rows, low
        cardinality values and numeric ranges.  It is never hard-coded.
        """

        selected = list(tables) if tables else self.table_names
        selected = [t for t in selected if t in self.table_names]
        if not selected:
            selected = self.table_names

        lines: list[str] = [
            "# Live database schema (introspected at runtime)",
            f"Database file: {self.path.name} (opened read-only)",
            "",
            "## Tables",
        ]
        for table in selected:
            lines.append(f"- `{table}` ({self.row_count(table):,} rows)")

        relationships: list[str] = []
        for table in selected:
            for fk in self.foreign_keys(table):
                relationships.append(
                    f"- `{table}.{fk['from']}` -> `{fk['table']}.{fk['to']}`"
                )

        for table in selected:
            lines.extend(["", f"## `{table}` ({self.row_count(table):,} rows)"])
            info = self.table_info(table)
            lines.append("Columns:")
            for col in info:
                flags: list[str] = []
                if col["pk"]:
                    flags.append("PRIMARY KEY")
                if col["notnull"]:
                    flags.append("NOT NULL")
                if col["default"] is not None:
                    flags.append(f"default={col['default']}")
                suffix = f" [{', '.join(flags)}]" if flags else ""
                lines.append(f"- `{col['name']}` {col['type']}{suffix}")

            fks = self.foreign_keys(table)
            if fks:
                lines.append("Foreign keys:")
                for fk in fks:
                    lines.append(
                        f"- `{fk['from']}` -> `{fk['table']}.{fk['to']}`"
                    )

            sample = self.execute(
                f"SELECT * FROM {_quote_identifier(table)} LIMIT 2", timeout=5
            )
            if sample.ok and not sample.df.empty:
                headers = " | ".join(str(c) for c in sample.df.columns)
                lines.append("Sample rows:")
                lines.append(f"| {headers} |")
                lines.append("|" + "---|" * len(sample.df.columns))
                for _, row in sample.df.iterrows():
                    values = []
                    for value in row.tolist():
                        text = "NULL" if pd.isna(value) else str(value)
                        values.append(text.replace("|", "\\|")[:70])
                    lines.append("| " + " | ".join(values) + " |")

            profile_lines: list[str] = []
            for col in info[:_MAX_PROFILE_COLUMNS]:
                name = col["name"]
                if name.lower().endswith("_id") or col["pk"]:
                    continue
                profile = self._column_profile(table, name, col["type"])
                if profile["nulls"]:
                    profile_lines.append(
                        f"- `{name}`: {profile['nulls']} NULL(s)"
                    )
                if 1 < profile["distinct_count"] <= _LOW_CARDINALITY_LIMIT:
                    values = self.distinct_values(table, name)
                    if values:
                        rendered = ", ".join(
                            f"{value} ({count})" for value, count in values
                        )
                        profile_lines.append(
                            f"- `{name}` values ({profile['distinct_count']} distinct): "
                            f"{rendered}"
                        )
                elif "min" in profile:
                    profile_lines.append(
                        f"- `{name}` range: min={profile['min']}, "
                        f"max={profile['max']}, avg={profile['avg']}"
                    )
            if profile_lines:
                lines.append("Profile:")
                lines.extend(profile_lines)

        if relationships:
            lines.extend(["", "## Relationships"])
            lines.extend(relationships)

        return "\n".join(lines)

    @property
    def schema_context(self) -> str:
        if self._schema_cache is None:
            self._schema_cache = self.schema_context_for()
        return self._schema_cache

    def table_summary(self) -> list[dict[str, Any]]:
        return [
            {"table": table, "rows": self.row_count(table), "columns": len(self.table_info(table))}
            for table in self.table_names
        ]

    # ------------------------------------------------------------------
    # Query execution
    # ------------------------------------------------------------------
    def execute(
        self,
        sql: str,
        params: Sequence[Any] | None = None,
        *,
        max_rows: int = 500,
        timeout: float | None = None,
    ) -> ExecutionResult:
        """Execute a read-only statement with a progress-handler timeout."""

        started = time.perf_counter()
        effective_timeout = float(timeout or self.timeout)
        deadline = started + effective_timeout

        def _progress_handler() -> int:
            return 1 if time.perf_counter() > deadline else 0

        with self._lock:
            self._conn.set_progress_handler(_progress_handler, 1000)
            try:
                cursor = self._conn.execute(sql, tuple(params or ()))
                raw_rows = cursor.fetchmany(int(max_rows) + 1)
                truncated = len(raw_rows) > int(max_rows)
                raw_rows = raw_rows[: int(max_rows)]
                columns = (
                    _dedupe_columns([desc[0] for desc in cursor.description])
                    if cursor.description
                    else []
                )
                rows = [tuple(row) for row in raw_rows]
                df = pd.DataFrame(rows, columns=columns)
                return ExecutionResult(
                    sql=sql,
                    columns=columns,
                    rows=rows,
                    df=df,
                    elapsed_ms=(time.perf_counter() - started) * 1000,
                    truncated=truncated,
                )
            except sqlite3.Error as exc:
                message = str(exc)
                if "interrupted" in message.lower():
                    message = (
                        f"Query exceeded the {effective_timeout:.1f}s timeout and was cancelled."
                    )
                return ExecutionResult(
                    sql=sql,
                    elapsed_ms=(time.perf_counter() - started) * 1000,
                    error=message,
                )
            finally:
                self._conn.set_progress_handler(None, 1000)

    def query_df(
        self,
        sql: str,
        params: Sequence[Any] | None = None,
        *,
        max_rows: int = 5000,
        timeout: float = 15.0,
    ) -> pd.DataFrame:
        """Trusted helper for dashboard SQL; raises instead of returning an error."""

        result = self.execute(sql, params, max_rows=max_rows, timeout=timeout)
        if not result.ok:
            raise RuntimeError(result.error)
        return result.df

    def close(self) -> None:
        with self._lock:
            self._conn.close()


@lru_cache(maxsize=4)
def get_database(path: str | Path = str(DB_PATH)) -> Database:
    """Return a process-wide read-only database handle."""

    return Database(path)
