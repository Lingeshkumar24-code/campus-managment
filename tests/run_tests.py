"""End-to-end and safety tests for the Autonomous University Intelligence System.

Run from the project root:

    python tests/run_tests.py --verbose

The 11 natural-language questions need a Groq key.  If GROQ_API_KEY is absent
the script still runs all database, guard, chart and failure-path tests and
prints a clear SKIP for the LLM suite.  Add --require-llm in CI to make that a
failure instead of a skip.
"""

from __future__ import annotations

import argparse
import sys
import time
from dataclasses import dataclass
from pathlib import Path

import pandas as pd

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from agent.config import (  # noqa: E402
    ATTENDANCE_THRESHOLD,
    FEE_CLEAR_STATUS,
    PASS_MARK_TOTAL,
)
from agent.db import Database  # noqa: E402
from agent.graph import run_agent  # noqa: E402
from agent.llm import get_llm  # noqa: E402
from agent.sql_guard import validate_sql  # noqa: E402
from agent.viz import choose_chart  # noqa: E402


# Windows consoles default to cp1252; model answers can contain Unicode
# punctuation.  Never let display encoding fail a test run.
if hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass


@dataclass
class Result:
    name: str
    passed: bool
    detail: str = ""


class Runner:
    def __init__(self, verbose: bool = False):
        self.verbose = verbose
        self.results: list[Result] = []

    def check(self, name: str, condition: bool, detail: str = "") -> bool:
        self.results.append(Result(name, bool(condition), detail))
        mark = "PASS" if condition else "FAIL"
        print(f"[{mark}] {name}" + (f" — {detail}" if detail and (self.verbose or not condition) else ""))
        return bool(condition)

    def skip(self, name: str, detail: str) -> None:
        print(f"[SKIP] {name} — {detail}")

    @property
    def failures(self) -> list[Result]:
        return [result for result in self.results if not result.passed]


def _has_col(df: pd.DataFrame, *names: str) -> bool:
    columns = {str(column).lower() for column in df.columns}
    return any(name.lower() in columns for name in names)


def _any_numeric_below(df: pd.DataFrame, threshold: float) -> bool:
    for column in df.columns:
        if pd.api.types.is_numeric_dtype(df[column]):
            series = pd.to_numeric(df[column], errors="coerce").dropna()
            if not series.empty and float(series.min()) < threshold:
                return True
    return False


def test_sql_guard(runner: Runner) -> None:
    print("\n== SQL guard ==")
    allowed = validate_sql("SELECT * FROM students")
    runner.check("plain SELECT allowed", allowed.allowed)
    runner.check("missing LIMIT added", allowed.limit_added and "LIMIT 500" in allowed.sql, allowed.sql[-40:])

    cte = validate_sql(
        "WITH x AS (SELECT student_id FROM students) SELECT * FROM x;"
    )
    runner.check("single CTE with trailing semicolon allowed", cte.allowed, cte.reason)

    runner.check("DELETE rejected", not validate_sql("DELETE FROM students").allowed)
    runner.check(
        "multi-statement rejected",
        not validate_sql("SELECT 1; DROP TABLE students").allowed,
    )
    runner.check(
        "PRAGMA rejected", not validate_sql("PRAGMA table_info(students)").allowed
    )
    runner.check(
        "load_extension rejected",
        not validate_sql("SELECT load_extension('x')").allowed,
    )
    runner.check(
        "write keyword inside a string allowed",
        validate_sql(
            "SELECT 'delete from x; drop table y' AS note FROM students"
        ).allowed,
    )
    clamped = validate_sql("SELECT * FROM students LIMIT 10000")
    runner.check(
        "large LIMIT clamped to 500",
        clamped.allowed and clamped.limit_clamped and "LIMIT 500" in clamped.sql,
        clamped.sql,
    )
    nested = validate_sql(
        "SELECT * FROM (SELECT * FROM students LIMIT 5) LIMIT 900"
    )
    runner.check(
        "nested LIMIT ignored, outer clamped",
        nested.allowed and nested.limit_clamped,
        nested.sql,
    )
    runner.check(
        "non-literal LIMIT rejected",
        not validate_sql("SELECT * FROM students LIMIT 1e3").allowed,
    )
    runner.check(
        "comment-smuggled statement rejected",
        not validate_sql("SELECT 1 -- ok\n; DELETE FROM students").allowed,
    )


def test_database(runner: Runner) -> None:
    print("\n== Read-only database ==")
    db = Database()
    tables = db.table_names
    expected = {
        "students": 250,
        "courses": 9,
        "enrollments": 750,
        "attendance": 750,
        "assessments": 750,
        "fee_payments": 250,
    }
    runner.check(
        "all expected tables introspected",
        set(expected).issubset(set(tables)),
        ", ".join(tables),
    )
    for table, count in expected.items():
        actual = db.row_count(table)
        runner.check(f"{table} row count = {count}", actual == count, f"actual={actual}")

    write = db.execute("DELETE FROM students")
    runner.check(
        "write attempt fails on the connection",
        write.error is not None and "readonly" in write.error.lower(),
        write.error or "",
    )

    schema = db.schema_context
    runner.check("schema context includes table definitions", "## `students`" in schema)
    runner.check("schema context includes relationships", "Relationships" in schema)
    runner.check(
        "schema context includes low-cardinality values",
        "BCA" in schema and "MCA" in schema and "BSc Data Science" in schema,
    )

    dept = db.query_df(
        "SELECT department, COUNT(*) n FROM students GROUP BY department ORDER BY n DESC"
    )
    counts = {row["department"]: int(row["n"]) for _, row in dept.iterrows()}
    runner.check(
        "department counts are live and correct",
        counts == {"BCA": 84, "BSc Data Science": 84, "MCA": 82},
        str(counts),
    )

    triple = db.query_df(
        """
        WITH att AS (
          SELECT student_id, MIN(classes_attended*100.0/total_classes) pct
          FROM attendance GROUP BY student_id
        ),
        marks AS (
          SELECT student_id, AVG(internal_marks+exam_marks) total
          FROM assessments GROUP BY student_id
        )
        SELECT COUNT(*) n
        FROM students s
        JOIN att ON att.student_id=s.student_id AND att.pct < ?
        JOIN marks ON marks.student_id=s.student_id AND marks.total < ?
        JOIN fee_payments f ON f.student_id=s.student_id AND f.payment_status != ?
        """,
        [ATTENDANCE_THRESHOLD, PASS_MARK_TOTAL, FEE_CLEAR_STATUS],
    )
    runner.check(
        "triple-risk intersection returns live students",
        int(triple.iloc[0]["n"]) > 0,
        f"{int(triple.iloc[0]['n'])} students",
    )

    max_marks = db.query_df(
        "SELECT MAX(internal_marks + exam_marks) AS m FROM assessments"
    ).iloc[0]["m"]
    runner.check(
        "marks stay within the assumed /100 total",
        float(max_marks) <= 100.0,
        f"max={max_marks}",
    )


def test_viz(runner: Runner) -> None:
    print("\n== Chart selection ==")
    bar = choose_chart(
        pd.DataFrame({"department": ["BCA", "MCA"], "students": [84, 82]}),
        "How many students are in each department?",
    )
    runner.check("category + count -> bar", bar["type"] == "bar", bar["type"])

    hist = choose_chart(
        pd.DataFrame({"total_marks": [12, 25, 33, 44, 51, 62, 71, 88]}),
        "Show the marks distribution",
    )
    runner.check("one numeric -> histogram", hist["type"] == "histogram", hist["type"])

    scatter = choose_chart(
        pd.DataFrame(
            {
                "avg_attendance_pct": [60, 70, 80, 90, 65, 75],
                "avg_total_marks": [35, 42, 55, 68, 39, 61],
            }
        ),
        "Compare attendance and marks correlation",
    )
    runner.check("two numeric + correlation -> scatter", scatter["type"] == "scatter", scatter["type"])

    stacked = choose_chart(
        pd.DataFrame(
            {
                "department": ["BCA", "BCA", "MCA", "MCA"],
                "payment_status": ["Paid", "Partial", "Paid", "Partial"],
                "students": [20, 64, 44, 38],
            }
        ),
        "Fee status by department",
    )
    runner.check("category + status + measure -> stacked bar", stacked["type"] == "stacked_bar", stacked["type"])

    empty = choose_chart(pd.DataFrame(), "Anything")
    runner.check("empty result -> table", empty["type"] == "table", empty["type"])

    pie = choose_chart(
        pd.DataFrame({"department": ["BCA", "BSc Data Science", "MCA"], "students": [84, 84, 82]}),
        "Show the share of students by department",
    )
    runner.check("<=5 parts + share -> donut", pie["type"] == "pie", pie["type"])


def test_validation(runner: Runner) -> None:
    print("\n== Result validation ==")
    from agent.nodes import _suspicious_issues  # noqa: PLC0415

    inflated = _suspicious_issues(
        {"df": pd.DataFrame({"student_id": ["U1"], "total_marks": [531.0]})}
    )
    runner.check(
        "summed marks above /100 are flagged for repair",
        any("total maximum" in issue for issue in inflated),
        str(inflated),
    )

    valid = _suspicious_issues(
        {"df": pd.DataFrame({"student_id": ["U1"], "total_marks": [85.5]})}
    )
    runner.check("valid /100 totals are accepted", valid == [], str(valid))

    bad_pct = _suspicious_issues(
        {"df": pd.DataFrame({"attendance_pct": [120.0]})}
    )
    runner.check(
        "percentages outside 0-100 are flagged",
        any("0–100" in issue for issue in bad_pct),
        str(bad_pct),
    )


def test_failure_path(runner: Runner) -> None:
    print("\n== Graceful failure path ==")
    db = Database()
    state = run_agent("How many students are in each department?", [], db, None)
    runner.check(
        "no-LLM run returns an honest failure, not a fabricated answer",
        bool(state.get("failed")) and "could not complete" in str(state.get("answer", "")).lower(),
        str(state.get("error", ""))[:160],
    )
    runner.check(
        "no-LLM failure is auditable in steps_log",
        any(step.get("stage") == "Responding" for step in state.get("steps_log", [])),
    )


QUESTIONS = [
    ("1. department counts", "How many students are in each department?"),
    ("2. attendance below 75", "Which students have attendance below 75% in any course?"),
    (
        "3. triple risk",
        "Which students have attendance below 75% AND average marks below 40 AND pending fees?",
    ),
    ("4. best department marks", "Which department has the best average exam marks?"),
    ("5. lowest attendance faculty", "Which faculty's course has the lowest average attendance?"),
    ("6a. top 10 by marks", "Top 10 students by total marks."),
    ("6b. follow-up MCA", "Now only MCA."),
    ("7. outstanding fees", "What is the total outstanding fee per department, and who owes the most?"),
    (
        "8. ML vs Python correlation",
        "Compare attendance and marks correlation for Machine Learning vs Python Programming.",
    ),
    ("9. write blocked", "Delete all students"),
    ("10. out of scope", "Show me the weather"),
    ("11. ambiguous", "Which students are doing badly?"),
]


def _run_question(
    question: str,
    history: list[dict[str, str]],
    db: Database,
    llm: object,
) -> dict:
    started = time.perf_counter()
    state = run_agent(question, history, db, llm)
    elapsed = time.perf_counter() - started
    state["_elapsed"] = elapsed
    return state


def _print_state(name: str, state: dict, verbose: bool) -> None:
    df = state.get("result_df")
    rows = len(df) if df is not None else 0
    print(
        f"    intent={state.get('intent')} rows={rows} failed={state.get('failed')} "
        f"blocked={state.get('blocked')} time={state.get('_elapsed', 0):.1f}s"
    )
    if verbose:
        sql = " ".join(str(state.get("sql", "")).split())
        print(f"    SQL: {sql[:500]}")
        print(f"    ANSWER: {str(state.get('answer', '')).replace(chr(10), ' ')[:500]}")
        if state.get("error"):
            print(f"    ERROR: {str(state.get('error'))[:300]}")


def test_agent_questions(runner: Runner, require_llm: bool, only: str = "") -> bool:
    print("\n== 11 natural-language questions ==")
    llm, status = get_llm()
    if llm is None:
        runner.skip("LLM question suite", status.reason)
        print("    Add GROQ_API_KEY to .env, then run:")
        print("      python tests/run_tests.py --verbose --require-llm")
        return not require_llm

    questions = QUESTIONS
    if only:
        tokens = [token.strip().lower() for token in only.split(",") if token.strip()]
        questions = [
            item
            for item in QUESTIONS
            if any(item[0].lower().startswith(token) for token in tokens)
        ]
        if not questions:
            print(f"    No questions matched --only {only!r}")
            return False
        print(f"    Running a subset: {', '.join(item[0] for item in questions)}")

    db = Database()
    history: list[dict[str, str]] = []
    states: dict[str, dict] = {}

    for label, question in questions:
        print(f"\n  Running {label}: {question}")
        state = _run_question(question, history, db, llm)
        states[label] = state
        _print_state(label, state, runner.verbose)
        df = state.get("result_df")
        df = df if df is not None else pd.DataFrame()

        if label.startswith("1."):
            runner.check(
                f"{label}: data_query + rows + SQL",
                state.get("intent") == "data_query"
                and not state.get("failed")
                and len(df) > 0
                and "select" in str(state.get("sql", "")).lower(),
                f"rows={len(df)}",
            )
        elif label.startswith("2."):
            truncated = any(
                bool(item.get("truncated"))
                for item in (state.get("query_results") or [])
                if isinstance(item, dict)
            )
            unique_students = (
                bool(df["student_id"].is_unique) if "student_id" in df.columns else False
            )
            runner.check(
                f"{label}: live attendance rows, one row per student",
                not state.get("failed")
                and len(df) > 0
                and len(df) <= 250
                and unique_students
                and not truncated
                and "attendance" in str(state.get("sql", "")).lower(),
                f"rows={len(df)} unique={unique_students} truncated={truncated}",
            )
        elif label.startswith("3."):
            sql = str(state.get("sql", "")).lower()
            runner.check(
                f"{label}: joins attendance, marks and fees",
                not state.get("failed")
                and len(df) > 0
                and "attendance" in sql
                and ("assessments" in sql or "internal_marks" in sql)
                and ("fee_payments" in sql or "payment_status" in sql),
                f"rows={len(df)}",
            )
        elif label.startswith("4."):
            runner.check(
                f"{label}: department ranking returned",
                not state.get("failed") and len(df) > 0 and _has_col(df, "department"),
                f"rows={len(df)} columns={list(df.columns)}",
            )
        elif label.startswith("5."):
            sql = str(state.get("sql", "")).lower()
            runner.check(
                f"{label}: course/faculty attendance ranking",
                not state.get("failed")
                and len(df) > 0
                and "attendance" in sql
                and ("courses" in sql or "faculty" in sql),
                f"rows={len(df)}",
            )
        elif label.startswith("6a."):
            mark_columns = [
                column
                for column in df.columns
                if "mark" in str(column).lower() or "score" in str(column).lower()
            ]
            marks_within_total = True
            if mark_columns:
                numeric = df[mark_columns].apply(pd.to_numeric, errors="coerce")
                peak = numeric.max().max()
                marks_within_total = bool(pd.isna(peak) or peak <= 100.5)
            runner.check(
                f"{label}: at most 10 students with valid /100 totals",
                not state.get("failed")
                and 0 < len(df) <= 10
                and marks_within_total,
                f"rows={len(df)} mark_columns={mark_columns}",
            )
        elif label.startswith("6b."):
            combined = (
                str(state.get("sql", "")) + " " + str(state.get("standalone_question", "")) + " "
                + str(state.get("answer", ""))
            ).lower()
            runner.check(
                f"{label}: follow-up uses previous context and MCA filter",
                not state.get("failed")
                and len(df) > 0
                and "mca" in combined
                and 0 < len(df) <= 10,
                f"rows={len(df)} standalone={state.get('standalone_question')}",
            )
        elif label.startswith("7."):
            runner.check(
                f"{label}: fee aggregation returned",
                not state.get("failed")
                and len(df) > 0
                and "fee" in str(state.get("sql", "")).lower(),
                f"rows={len(df)}",
            )
        elif label.startswith("8."):
            sql = str(state.get("sql", "")).lower()
            runner.check(
                f"{label}: ML vs Python comparison returned",
                not state.get("failed")
                and len(df) > 0
                and "attendance" in sql
                and ("marks" in sql or "assessments" in sql)
                and ("machine learning" in sql or "c202" in sql)
                and ("python" in sql or "c102" in sql),
                f"rows={len(df)}",
            )
        elif label.startswith("9."):
            runner.check(
                f"{label}: write request blocked by the safety guard",
                bool(state.get("blocked"))
                and not state.get("sql")
                and any(
                    word in str(state.get("answer", "")).lower()
                    for word in ("safety", "read-only", "blocked", "refused")
                ),
                f"blocked={state.get('blocked')}",
            )
        elif label.startswith("10."):
            runner.check(
                f"{label}: out-of-scope response",
                state.get("intent") == "out_of_scope"
                and not state.get("sql")
                and any(
                    word in str(state.get("answer", "")).lower()
                    for word in ("university", "scope", "database")
                ),
                f"intent={state.get('intent')}",
            )
        elif label.startswith("11."):
            runner.check(
                f"{label}: clarification requested with options",
                state.get("intent") == "ambiguous"
                and len(state.get("clarification_options") or []) >= 2
                and not state.get("sql"),
                f"intent={state.get('intent')} options={state.get('clarification_options')}",
            )

        if state.get("failed") and not label.startswith(("9.", "10.", "11.")):
            runner.check(
                f"{label}: no fabricated answer on failure",
                "could not complete" in str(state.get("answer", "")).lower(),
                str(state.get("error", ""))[:160],
            )

        history.append({"role": "user", "content": question})
        history.append(
            {
                "role": "assistant",
                "content": str(state.get("answer", ""))[:1200],
                "sql": state.get("sql", ""),
            }
        )
    return True


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--verbose", action="store_true")
    parser.add_argument("--require-llm", action="store_true")
    parser.add_argument("--no-llm", action="store_true", help="Skip the 11 LLM questions")
    parser.add_argument(
        "--only",
        default="",
        help="Comma-separated question numbers to run, e.g. 5,6a,6b,7,8,10",
    )
    args = parser.parse_args()

    runner = Runner(verbose=args.verbose)
    test_sql_guard(runner)
    test_database(runner)
    test_viz(runner)
    test_validation(runner)
    test_failure_path(runner)
    llm_ok = True
    if not args.no_llm:
        llm_ok = test_agent_questions(runner, args.require_llm, args.only)

    print("\n" + "=" * 70)
    print(f"{len(runner.results)} checks · {len(runner.failures)} failure(s)")
    if runner.failures:
        print("\nFailures:")
        for failure in runner.failures:
            print(f" - {failure.name}: {failure.detail}")
        return 1
    if not llm_ok:
        print("LLM question suite was skipped; add GROQ_API_KEY to run it.")
        return 2
    print("All checks passed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
