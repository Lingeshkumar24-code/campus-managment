"""Live dashboard data for the web API.

Every value returned here is computed by SQLite at request time against the
read-only database.  No sample rows, static numbers or chart data are stored in
this module.
"""

from __future__ import annotations

import math
from datetime import datetime
from typing import Any, Sequence

import pandas as pd

from agent.config import (
    AT_RISK_RULES,
    ATTENDANCE_THRESHOLD,
    DB_PATH,
    FEE_CLEAR_STATUS,
    PASS_MARK_TOTAL,
)
from agent.db import Database


def _where(
    department: str | None, semester: int | None, extra: str = ""
) -> tuple[str, list[Any]]:
    clauses: list[str] = []
    params: list[Any] = []
    if department and department != "All":
        clauses.append("s.department = ?")
        params.append(department)
    if semester is not None:
        clauses.append("s.semester = ?")
        params.append(int(semester))
    if extra:
        clauses.append(extra)
    return ("WHERE " + " AND ".join(clauses)) if clauses else "", params


def _clean(value: Any) -> Any:
    if value is None:
        return None
    if isinstance(value, (str, bool, int)):
        return value
    if isinstance(value, float):
        return None if math.isnan(value) or math.isinf(value) else round(value, 4)
    try:
        if pd.isna(value):
            return None
    except (TypeError, ValueError):
        pass
    if hasattr(value, "item"):
        return _clean(value.item())
    if isinstance(value, (datetime,)):
        return value.isoformat()
    return str(value)


def _num(value: Any, default: float = 0.0) -> float:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return default
    return default if math.isnan(number) or math.isinf(number) else number


def _records(df: pd.DataFrame) -> list[dict[str, Any]]:
    if df is None or df.empty:
        return []
    return [
        {str(column): _clean(row[column]) for column in df.columns}
        for _, row in df.iterrows()
    ]


def filter_options(db: Database) -> dict[str, Any]:
    departments = [str(value) for value, _ in db.distinct_values("students", "department")]
    semesters = sorted(
        int(value) for value, _ in db.distinct_values("students", "semester")
    )
    return {
        "departments": sorted(departments),
        "semesters": semesters,
        "tables": db.table_summary(),
        "database": DB_PATH.name,
        "mtime_ns": DB_PATH.stat().st_mtime_ns if DB_PATH.exists() else 0,
    }


def dashboard_payload(
    db: Database, department: str = "All", semester: int | None = None
) -> dict[str, Any]:
    where, params = _where(department, semester)
    sql: dict[str, dict[str, Any]] = {}

    def run(key: str, query: str, query_params: Sequence[Any] | None = None) -> pd.DataFrame:
        sql[key] = {"sql": query.strip(), "params": list(query_params or [])}
        return db.query_df(query, list(query_params or []))

    # ------------------------------------------------------------------
    # KPIs
    # ------------------------------------------------------------------
    total_students = int(
        run("students", f"SELECT COUNT(*) AS n FROM students s {where}", params).iloc[0]["n"]
        or 0
    )

    if department and department != "All":
        total_courses = int(
            run(
                "courses",
                "SELECT COUNT(*) AS n FROM courses WHERE department = ?",
                [department],
            ).iloc[0]["n"]
            or 0
        )
    else:
        total_courses = int(run("courses", "SELECT COUNT(*) AS n FROM courses").iloc[0]["n"] or 0)

    attendance = run(
        "avg_attendance",
        f"""
        SELECT ROUND(AVG(a.classes_attended * 100.0 / a.total_classes), 2) AS value
        FROM attendance a
        JOIN students s ON s.student_id = a.student_id
        {where}
        """,
        params,
    ).iloc[0]["value"]

    marks = run(
        "avg_marks",
        f"""
        SELECT ROUND(AVG(a.internal_marks + a.exam_marks), 2) AS value
        FROM assessments a
        JOIN students s ON s.student_id = a.student_id
        {where}
        """,
        params,
    ).iloc[0]["value"]

    fees = run(
        "fees",
        f"""
        SELECT
          ROUND(SUM(f.amount_paid) * 100.0 / NULLIF(SUM(f.total_fees), 0), 2) AS collection_pct,
          ROUND(SUM(f.total_fees - f.amount_paid), 2) AS outstanding
        FROM fee_payments f
        JOIN students s ON s.student_id = f.student_id
        {where}
        """,
        params,
    ).iloc[0]

    at_risk = int(
        run(
            "at_risk",
            f"""
            WITH filtered AS (
              SELECT s.student_id FROM students s {where}
            ),
            att AS (
              SELECT student_id, MIN(classes_attended * 100.0 / total_classes) AS min_pct
              FROM attendance GROUP BY student_id
            ),
            marks AS (
              SELECT student_id, AVG(internal_marks + exam_marks) AS avg_total
              FROM assessments GROUP BY student_id
            )
            SELECT COUNT(*) AS n
            FROM filtered f
            LEFT JOIN att ON att.student_id = f.student_id
            LEFT JOIN marks ON marks.student_id = f.student_id
            JOIN fee_payments fp ON fp.student_id = f.student_id
            WHERE COALESCE(att.min_pct, 100) < ?
               OR COALESCE(marks.avg_total, 100) < ?
               OR fp.payment_status != ?
            """,
            params + [ATTENDANCE_THRESHOLD, PASS_MARK_TOTAL, FEE_CLEAR_STATUS],
        ).iloc[0]["n"]
        or 0
    )

    # ------------------------------------------------------------------
    # Charts
    # ------------------------------------------------------------------
    departments_df = run(
        "chart_departments",
        f"""
        SELECT s.department AS label, COUNT(*) AS value
        FROM students s {where}
        GROUP BY s.department
        ORDER BY value DESC
        """,
        params,
    )

    attendance_df = run(
        "chart_attendance",
        f"""
        SELECT c.course_name AS label,
               ROUND(AVG(a.classes_attended * 100.0 / a.total_classes), 2) AS value
        FROM attendance a
        JOIN courses c ON c.course_id = a.course_id
        JOIN students s ON s.student_id = a.student_id
        {where}
        GROUP BY c.course_id, c.course_name
        ORDER BY value ASC
        """,
        params,
    )

    marks_df = run(
        "chart_marks_distribution",
        f"""
        SELECT ROUND(a.internal_marks + a.exam_marks, 2) AS total_marks
        FROM assessments a
        JOIN students s ON s.student_id = a.student_id
        {where}
        """,
        params,
    )
    marks_values = pd.to_numeric(marks_df["total_marks"], errors="coerce").dropna()
    bins = list(range(0, 101, 10))
    labels = [f"{bins[i]}–{bins[i + 1]}" for i in range(len(bins) - 1)]
    counts = [0] * (len(bins) - 1)
    for value in marks_values:
        index = min(int(float(value) // 10), len(counts) - 1)
        if index >= 0:
            counts[index] += 1
    mean_marks = round(float(marks_values.mean()), 2) if len(marks_values) else None

    fee_df = run(
        "chart_fee_status",
        f"""
        SELECT s.department AS department,
               f.payment_status AS status,
               COUNT(*) AS value
        FROM fee_payments f
        JOIN students s ON s.student_id = f.student_id
        {where}
        GROUP BY s.department, f.payment_status
        ORDER BY s.department, f.payment_status
        """,
        params,
    )
    fee_departments = sorted({str(value) for value in fee_df["department"]}) if len(fee_df) else []
    fee_statuses = sorted({str(value) for value in fee_df["status"]}) if len(fee_df) else []
    fee_series = []
    for status in fee_statuses:
        values = []
        for dept in fee_departments:
            match = fee_df[(fee_df["department"] == dept) & (fee_df["status"] == status)]
            values.append(int(match["value"].iloc[0]) if len(match) else 0)
        fee_series.append({"name": status, "values": values})

    course_marks_df = run(
        "chart_course_marks",
        f"""
        SELECT c.course_name AS label,
               ROUND(AVG(a.internal_marks + a.exam_marks), 2) AS value
        FROM assessments a
        JOIN courses c ON c.course_id = a.course_id
        JOIN students s ON s.student_id = a.student_id
        {where}
        GROUP BY c.course_id, c.course_name
        ORDER BY value DESC
        """,
        params,
    )

    outstanding_df = run(
        "chart_outstanding",
        f"""
        SELECT s.full_name AS name,
               s.student_id AS student_id,
               s.department AS department,
               ROUND(f.total_fees - f.amount_paid, 2) AS value
        FROM fee_payments f
        JOIN students s ON s.student_id = f.student_id
        {_where(department, semester, "f.total_fees > f.amount_paid")[0]}
        ORDER BY value DESC
        LIMIT 10
        """,
        _where(department, semester, "f.total_fees > f.amount_paid")[1],
    )

    scatter_df = run(
        "chart_scatter",
        f"""
        WITH att AS (
          SELECT student_id, AVG(classes_attended * 100.0 / total_classes) AS avg_attendance
          FROM attendance GROUP BY student_id
        ),
        marks AS (
          SELECT student_id, AVG(internal_marks + exam_marks) AS avg_marks
          FROM assessments GROUP BY student_id
        )
        SELECT s.full_name AS name,
               s.department AS department,
               ROUND(att.avg_attendance, 2) AS attendance,
               ROUND(marks.avg_marks, 2) AS marks
        FROM students s
        JOIN att ON att.student_id = s.student_id
        JOIN marks ON marks.student_id = s.student_id
        {where}
        ORDER BY s.department, s.full_name
        """,
        params,
    )

    def series(df: pd.DataFrame) -> dict[str, list[Any]]:
        return {
            "labels": [str(value) for value in df["label"]],
            "values": [_clean(value) for value in df["value"]],
        }

    attendance_series = series(attendance_df)
    course_marks_series = series(course_marks_df)

    return {
        "filters": {
            "department": department or "All",
            "semester": "All" if semester is None else int(semester),
        },
        "kpis": [
            {
                "key": "students",
                "label": "Total students",
                "value": total_students,
                "display": f"{total_students:,}",
                "help": "Filtered cohort",
                "accent": "indigo",
                "spark": departments_df["value"].tolist(),
            },
            {
                "key": "courses",
                "label": "Courses",
                "value": total_courses,
                "display": str(total_courses),
                "help": "Catalog courses",
                "accent": "sky",
                "spark": attendance_series["values"],
            },
            {
                "key": "attendance",
                "label": "Avg attendance",
                "value": _clean(attendance),
                "display": f"{_num(attendance):.1f}%",
                "help": "Across enrolled courses",
                "accent": "teal",
                "spark": attendance_series["values"],
            },
            {
                "key": "marks",
                "label": "Avg total marks",
                "value": _clean(marks),
                "display": f"{_num(marks):.1f}/100",
                "help": "Internal + exam",
                "accent": "violet",
                "spark": course_marks_series["values"],
            },
            {
                "key": "fee_collection",
                "label": "Fee collection",
                "value": _clean(fees["collection_pct"]),
                "display": f"{_num(fees['collection_pct']):.1f}%",
                "help": "Paid / total fees",
                "accent": "green",
                "spark": [sum(item["values"]) for item in fee_series] if fee_series else [],
            },
            {
                "key": "outstanding",
                "label": "Outstanding fees",
                "value": _clean(fees["outstanding"]),
                "display": f"₹{_num(fees['outstanding']):,.0f}",
                "help": "Total fees − paid",
                "accent": "amber",
                "spark": outstanding_df["value"].tolist(),
            },
            {
                "key": "at_risk",
                "label": "At-risk students",
                "value": at_risk,
                "display": f"{at_risk:,}",
                "help": "Any at-risk rule",
                "accent": "rose",
                "spark": [],
            },
        ],
        "charts": {
            "departments": {
                "title": "Students by department",
                "type": "bar",
                **series(departments_df),
            },
            "attendance": {
                "title": "Average attendance by course",
                "type": "hbar",
                **attendance_series,
            },
            "marks_distribution": {
                "title": "Distribution of total marks",
                "type": "histogram",
                "labels": labels,
                "values": counts,
                "mean": mean_marks,
            },
            "fee_status": {
                "title": "Fee status by department",
                "type": "stacked",
                "labels": fee_departments,
                "series": fee_series,
            },
            "course_marks": {
                "title": "Average total marks by course",
                "type": "hbar",
                **course_marks_series,
            },
            "outstanding": {
                "title": "Top 10 outstanding fee balances",
                "type": "hbar_names",
                "labels": [str(row["name"]) for _, row in outstanding_df.iterrows()],
                "values": [_clean(row["value"]) for _, row in outstanding_df.iterrows()],
                "items": _records(outstanding_df),
            },
            "scatter": {
                "title": "Attendance vs total marks by student",
                "type": "scatter",
                "points": [
                    {
                        "name": str(row["name"]),
                        "department": str(row["department"]),
                        "x": _clean(row["attendance"]),
                        "y": _clean(row["marks"]),
                    }
                    for _, row in scatter_df.iterrows()
                ],
            },
        },
        "sql": sql,
        "definitions": [
            *AT_RISK_RULES,
            "Total marks = internal_marks + exam_marks, assumed out of 100.",
            "Attendance % = classes_attended * 100.0 / total_classes.",
            "Outstanding fees = total_fees − amount_paid.",
        ],
        "meta": {
            "database": DB_PATH.name,
            "tables": len(db.table_names),
            "rows": sum(item["rows"] for item in db.table_summary()),
            "generated_at": datetime.now().isoformat(timespec="seconds"),
        },
    }
