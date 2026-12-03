"""LangGraph node implementations for the autonomous university agent.

Each node is a small function that receives the graph state, performs one
bounded unit of work, and returns a partial state update.  Every node appends
an auditable step to ``steps_log`` with a status and duration so the UI can
show the investigation live.
"""

from __future__ import annotations

import json
import re
import time
from typing import Any, Iterable

import pandas as pd

from agent.config import (
    AT_RISK_RULES,
    ATTENDANCE_THRESHOLD,
    EXAM_MAX,
    FEE_CLEAR_STATUS,
    GLOBAL_ASSUMPTIONS,
    INTERNAL_MAX,
    MAX_RETRIES,
    MAX_ROWS,
    PASS_MARK_TOTAL,
    QUERY_TIMEOUT_SECONDS,
    TOTAL_MAX,
)
from agent.db import Database
from agent.llm import invoke_json
from agent.prompts import (
    ANALYSE_SYSTEM,
    INTENT_SYSTEM,
    PLAN_SYSTEM,
    REPAIR_SYSTEM,
    SQL_SYSTEM,
    analyse_prompt,
    intent_prompt,
    plan_prompt,
    repair_prompt,
    sql_prompt,
)
from agent.sql_guard import validate_sql
from agent.viz import choose_chart

# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------


def _truncate(text: Any, limit: int = 240) -> str:
    value = " ".join(str(text or "").split())
    return value if len(value) <= limit else value[: limit - 1].rstrip() + "…"


def _step(
    stage: str,
    status: str,
    detail: str,
    started: float,
    *,
    duration_ms: float | None = None,
    attempt: int | None = None,
    query_label: str | None = None,
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "stage": stage,
        "status": status,
        "detail": _truncate(detail, 600),
        "duration_ms": round(
            duration_ms if duration_ms is not None else (time.perf_counter() - started) * 1000,
            1,
        ),
    }
    if attempt is not None:
        payload["attempt"] = attempt
    if query_label:
        payload["query"] = query_label
    return payload


def _string_list(value: Any, *, max_items: int = 6, max_len: int = 500) -> list[str]:
    if not isinstance(value, list):
        return []
    result: list[str] = []
    for item in value:
        if item is None:
            continue
        text = _truncate(item, max_len)
        if text and text not in result:
            result.append(text)
        if len(result) >= max_items:
            break
    return result


def _last_user_question(history: list[dict[str, Any]] | None) -> str:
    for message in reversed(history or []):
        if str(message.get("role", "")).lower() == "user":
            return str(message.get("content", "")).strip()
    return ""


def _detect_write(question: str) -> str | None:
    patterns: tuple[tuple[str, str], ...] = (
        (r"\bdelete\s+(?:from\s+)?[\w`\"\[\]]+", "DELETE"),
        (r"\b(?:delete|remove)\s+(?:all\s+)?(?:the\s+)?(?:students|records|rows|data)\b", "DELETE"),
        (r"\bdrop\s+(?:table|database|index|view)\b", "DROP"),
        (r"\btruncate\s+(?:table\s+)?[\w`\"\[\]]+", "TRUNCATE"),
        (r"\bupdate\s+[\w`\"\[\]]+\s+set\b", "UPDATE"),
        (r"\binsert\s+into\b", "INSERT"),
        (r"\balter\s+table\b", "ALTER"),
        (r"\bcreate\s+(?:table|database|index|view)\b", "CREATE"),
        (r"\battach\s+database\b", "ATTACH"),
        (r"\bwipe\s+(?:the\s+)?(?:database|data|students)\b", "DELETE"),
    )
    for pattern, operation in patterns:
        if re.search(pattern, question, re.IGNORECASE):
            return (
                f"The request asks to modify university records ({operation}). "
                "The database is opened read-only and the SQL guard only permits "
                "single SELECT/WITH statements, so I refused it before touching any data."
            )
    return None


def _mentions_criteria(question: str) -> bool:
    return bool(
        re.search(
            r"\b(attendance|marks?|scores?|fees?|paid|pending|below|above|less than|"
            r"greater than|semester|department|course|percentage|%|threshold|"
            r"internal|exam|outstanding)\b",
            question,
            re.IGNORECASE,
        )
    )


def _looks_ambiguous(question: str) -> bool:
    return bool(
        re.search(
            r"\b(doing badly|bad students?|poor performance|struggling|weak students?|"
            r"not doing well|poor students?)\b",
            question,
            re.IGNORECASE,
        )
    ) and not _mentions_criteria(question)


def _looks_followup(question: str) -> bool:
    return bool(
        re.match(
            r"^\s*(now|only|and|what about|how about|for|those|them|their|it|same|"
            r"show (?:only|just)|filter)\b",
            question,
            re.IGNORECASE,
        )
    )


def _ambiguity_options() -> list[str]:
    return [
        f"Students with attendance below {ATTENDANCE_THRESHOLD:.0f}% in any course",
        f"Students with average total marks (internal + exam) below {PASS_MARK_TOTAL:.0f}",
        f"Students with pending fees (status not '{FEE_CLEAR_STATUS}')",
    ]


# ---------------------------------------------------------------------------
# 1. Understand
# ---------------------------------------------------------------------------


def understand_node(state: dict[str, Any], llm: Any) -> dict[str, Any]:
    started = time.perf_counter()
    question = str(state.get("question", "")).strip()
    history = state.get("chat_history", []) or []

    blocked_reason = _detect_write(question)
    if blocked_reason:
        return {
            "intent": "data_query",
            "standalone_question": question,
            "blocked": True,
            "blocked_reason": blocked_reason,
            "steps_log": [
                _step(
                    "Understanding",
                    "blocked",
                    f"Write request detected. {blocked_reason}",
                    started,
                )
            ],
        }

    if _looks_ambiguous(question):
        options = _ambiguity_options()
        return {
            "intent": "ambiguous",
            "standalone_question": question,
            "clarification": (
                "I can interpret “doing badly” in a few ways. Which definition should I use?"
            ),
            "clarification_options": options,
            "steps_log": [
                _step(
                    "Understanding",
                    "warning",
                    "Intent is ambiguous; asking one clarifying question with 3 definitions.",
                    started,
                )
            ],
        }

    data, error = invoke_json(llm, INTENT_SYSTEM, intent_prompt(question, history))
    if data is None:
        intent = "data_query"
        standalone = question
        reason = f"LLM intent check unavailable ({error}); using a safe data_query fallback."
        is_write = False
        clarification = ""
        options: list[str] = []
        out_of_scope_reason = ""
        status = "warning"
    else:
        intent = str(data.get("intent", "data_query")).strip().lower()
        if intent not in {"data_query", "follow_up", "small_talk", "out_of_scope", "ambiguous"}:
            intent = "data_query"
        standalone = str(data.get("standalone_question") or question).strip()
        reason = _truncate(data.get("reason", ""), 240)
        is_write = bool(data.get("is_write_request", False))
        clarification = str(data.get("clarification") or "").strip()
        options = _string_list(data.get("options"), max_items=3, max_len=220)
        out_of_scope_reason = str(data.get("out_of_scope_reason") or "").strip()
        status = "ok"

    if is_write:
        return {
            "intent": "data_query",
            "standalone_question": standalone or question,
            "blocked": True,
            "blocked_reason": (
                "The request asks to modify university records. The database is "
                "opened read-only and the SQL guard only permits single SELECT/WITH "
                "statements, so I refused it before touching any data."
            ),
            "steps_log": [
                _step(
                    "Understanding",
                    "blocked",
                    "Intent router flagged a write request; refused by the read-only policy.",
                    started,
                )
            ],
        }

    # Resolve short follow-ups even if the router labelled them data_query.
    last_question = _last_user_question(history)
    if intent in {"data_query", "follow_up"} and last_question and _looks_followup(question):
        if intent == "data_query":
            intent = "follow_up"
        if standalone.strip().lower() in {"", question.lower()} or len(standalone.split()) <= 4:
            standalone = f"{last_question} {question}".strip()

    if intent == "follow_up" and not standalone:
        standalone = question

    if intent == "ambiguous":
        options = options or _ambiguity_options()
        clarification = clarification or (
            "I can interpret that in a few ways. Which definition should I use?"
        )
        status = "warning"
    if intent == "out_of_scope" and not out_of_scope_reason:
        out_of_scope_reason = "The question is outside the university database."

    if intent == "follow_up":
        detail = f"Intent: follow_up · resolved to: {_truncate(standalone, 220)}"
    elif intent == "ambiguous":
        detail = f"Intent: ambiguous · clarification requested ({len(options)} options)"
    elif intent == "out_of_scope":
        detail = f"Intent: out_of_scope · {_truncate(out_of_scope_reason, 180)}"
    else:
        detail = f"Intent: {intent} · {_truncate(standalone, 220)}"
    if reason and status == "warning":
        detail += f" · {_truncate(reason, 160)}"

    return {
        "intent": intent,
        "standalone_question": standalone or question,
        "clarification": clarification,
        "clarification_options": options,
        "out_of_scope_reason": out_of_scope_reason,
        "steps_log": [_step("Understanding", status, detail, started)],
    }


# ---------------------------------------------------------------------------
# 2. Explore schema
# ---------------------------------------------------------------------------

_TABLE_HINTS: dict[str, tuple[str, ...]] = {
    "students": (
        "student", "students", "semester", "department", "admission", "email", "name",
    ),
    "courses": (
        "course", "courses", "subject", "faculty", "teacher", "professor", "program",
    ),
    "enrollments": (
        "enroll", "enrollment", "enrolment", "registration", "registered", "taking",
    ),
    "attendance": (
        "attendance", "present", "absent", "class", "classes", "attended",
    ),
    "assessments": (
        "marks", "mark", "score", "scores", "exam", "internal", "assessment",
        "grade", "grades", "performance", "result", "results", "pass", "fail", "top",
    ),
    "fee_payments": (
        "fee", "fees", "payment", "payments", "paid", "unpaid", "outstanding",
        "dues", "pending", "owes", "owe", "collection", "partial",
    ),
}


def _select_tables(question: str, db: Database) -> list[str]:
    lowered = question.lower()
    scores: dict[str, int] = {}
    for table in db.table_names:
        score = 0
        for token in _TABLE_HINTS.get(table, ()):
            if re.search(rf"\b{re.escape(token)}", lowered):
                score += 2
        for column in db.table_info(table):
            column_name = str(column["name"])
            if column_name.lower() in lowered:
                score += 3
            for part in column_name.lower().split("_"):
                if len(part) > 3 and re.search(rf"\b{re.escape(part)}", lowered):
                    score += 1
        scores[table] = score

    selected = {table for table, score in scores.items() if score > 0}
    if not selected:
        selected = set(db.table_names)

    if re.search(r"\b(at[- ]?risk|risk|failing|struggling)\b", lowered):
        selected.update({"students", "attendance", "assessments", "fee_payments"})
    if re.search(r"\b(department|faculty|course|subject|program)\b", lowered):
        selected.add("courses")
    if selected & {"attendance", "assessments", "enrollments"}:
        selected.add("courses")
    selected.add("students")

    # Close over foreign keys so the LLM always sees the join path.
    changed = True
    while changed:
        changed = False
        for table in list(selected):
            for fk in db.foreign_keys(table):
                if fk["table"] not in selected:
                    selected.add(fk["table"])
                    changed = True

    return [table for table in db.table_names if table in selected]


def _relationship_lines(db: Database, tables: Iterable[str]) -> list[str]:
    lines: list[str] = []
    for table in tables:
        for fk in db.foreign_keys(table):
            lines.append(f"`{table}.{fk['from']}` = `{fk['table']}.{fk['to']}`")
    return lines


def explore_schema_node(state: dict[str, Any], db: Database) -> dict[str, Any]:
    started = time.perf_counter()
    question = state.get("standalone_question") or state.get("question", "")
    tables = _select_tables(question, db)
    schema = db.schema_context_for(tables)
    joins = _relationship_lines(db, tables)
    detail = (
        f"Relevant tables ({len(tables)}): {', '.join(tables)}"
        + (f" · joins: {'; '.join(joins)}" if joins else "")
    )
    return {
        "schema_tables": tables,
        "schema_context": schema,
        "steps_log": [_step("Exploring schema", "ok", detail, started)],
    }


# ---------------------------------------------------------------------------
# 3. Plan
# ---------------------------------------------------------------------------


def _fallback_plan(state: dict[str, Any]) -> list[str]:
    tables = state.get("schema_tables") or []
    table_text = ", ".join(tables) if tables else "the relevant tables"
    return [
        f"Inspect {table_text} using the live schema and keys.",
        "Join the tables on student_id and course_id where needed.",
        "Apply the question's filters and aggregate with explicit GROUP BY.",
        "Return the ranked/filtered result with clear aliases and a row limit.",
    ]


def plan_node(state: dict[str, Any], llm: Any) -> dict[str, Any]:
    started = time.perf_counter()
    question = state.get("standalone_question") or state.get("question", "")
    schema = state.get("schema_context", "")
    data, error = invoke_json(llm, PLAN_SYSTEM, plan_prompt(question, schema))

    steps = _string_list((data or {}).get("steps"), max_items=6, max_len=300)
    if not steps:
        steps = _fallback_plan(state)
        status = "warning" if error else "ok"
        detail = (
            f"Planner fallback used ({_truncate(error, 120)}). "
            f"{len(steps)} steps prepared."
            if error
            else f"{len(steps)}-step plan prepared."
        )
    else:
        status = "ok"
        detail = f"{len(steps)}-step plan: " + " ".join(steps[:2])

    sub_questions = _string_list((data or {}).get("sub_questions"), max_items=4, max_len=250)
    needs_multiple = bool((data or {}).get("needs_multiple_queries", False))
    plan_text = "\n".join(f"{index}. {step}" for index, step in enumerate(steps, 1))
    return {
        "plan": steps,
        "plan_text": plan_text,
        "sub_questions": sub_questions,
        "needs_multiple_queries": needs_multiple,
        "steps_log": [_step("Planning", status, detail, started)],
    }


# ---------------------------------------------------------------------------
# 4. Generate SQL
# ---------------------------------------------------------------------------


def _clean_sql(sql: Any) -> str:
    text = str(sql or "").strip()
    text = re.sub(r"^```(?:sql)?\s*", "", text, flags=re.IGNORECASE)
    text = re.sub(r"\s*```$", "", text).strip()
    return text


def _normalise_queries(data: dict[str, Any] | None) -> list[dict[str, str]]:
    if not data:
        return []
    raw_queries: Any = data.get("queries")
    if not raw_queries:
        single = data.get("sql") or data.get("query")
        if single:
            raw_queries = [{"label": "Query 1", "purpose": "", "sql": single}]
    if not isinstance(raw_queries, list):
        return []

    result: list[dict[str, str]] = []
    for index, item in enumerate(raw_queries[:3], 1):
        if isinstance(item, str):
            label, purpose, sql = f"Query {index}", "", item
        elif isinstance(item, dict):
            label = str(item.get("label") or f"Query {index}")
            purpose = str(item.get("purpose") or "")
            sql = item.get("sql") or item.get("query") or ""
        else:
            continue
        cleaned = _clean_sql(sql)
        if not cleaned:
            continue
        result.append(
            {
                "label": _truncate(label, 80),
                "purpose": _truncate(purpose, 200),
                "sql": cleaned,
            }
        )
    return result


def generate_sql_node(state: dict[str, Any], llm: Any) -> dict[str, Any]:
    started = time.perf_counter()
    question = state.get("standalone_question") or state.get("question", "")
    schema = state.get("schema_context", "")
    plan_text = state.get("plan_text", "")
    data, error = invoke_json(llm, SQL_SYSTEM, sql_prompt(question, schema, plan_text))
    queries = _normalise_queries(data)

    if not queries:
        return {
            "queries": [],
            "sql": "",
            "error": error or "The model did not return any SQL.",
            "failed": True,
            "steps_log": [
                _step(
                    "Generating SQL",
                    "error",
                    f"No SQL returned. {_truncate(error or 'Unknown model error', 220)}",
                    started,
                )
            ],
        }

    assumptions = _string_list((data or {}).get("assumptions"), max_items=6, max_len=300)
    labels = ", ".join(query["label"] for query in queries)
    return {
        "queries": queries,
        "sql": queries[0]["sql"],
        "sql_assumptions": assumptions,
        "error": "",
        "failed": False,
        "steps_log": [
            _step(
                "Generating SQL",
                "ok",
                f"Generated {len(queries)} read-only quer{'y' if len(queries) == 1 else 'ies'}: {labels}",
                started,
            )
        ],
    }


# ---------------------------------------------------------------------------
# 5. Guard + execute
# ---------------------------------------------------------------------------


def guard_execute_node(state: dict[str, Any], db: Database) -> dict[str, Any]:
    started = time.perf_counter()
    queries = state.get("queries") or []
    steps: list[dict[str, Any]] = []
    guarded_queries: list[dict[str, str]] = []
    results: list[dict[str, Any]] = []
    errors: list[str] = []
    blocked_reason = ""

    if not queries:
        return {
            "query_results": [],
            "result_df": pd.DataFrame(),
            "error": "No SQL was generated.",
            "failed": True,
            "steps_log": [
                _step("Executing", "error", "No SQL query was available to execute.", started)
            ],
        }

    for index, query in enumerate(queries, 1):
        label = query.get("label") or f"Query {index}"
        raw_sql = query.get("sql", "")
        guard_started = time.perf_counter()
        guard = validate_sql(raw_sql, max_rows=MAX_ROWS)
        if not guard.allowed:
            reason_lower = guard.reason.lower()
            hard_block = any(
                token in reason_lower
                for token in (
                    "not allowed",
                    "multiple statements",
                    "only a single read-only",
                    "extension",
                )
            )
            if hard_block:
                blocked_reason = guard.reason
            else:
                errors.append(f"{label}: {guard.reason}")
            guarded_queries.append({**query, "sql": raw_sql})
            results.append(
                {
                    "sql": raw_sql,
                    "columns": [],
                    "rows": [],
                    "df": pd.DataFrame(),
                    "elapsed_ms": 0.0,
                    "truncated": False,
                    "error": guard.reason,
                    "row_count": 0,
                    "label": label,
                }
            )
            steps.append(
                _step(
                    "Safety guard",
                    "blocked" if hard_block else "error",
                    f"{label}: {guard.reason}",
                    guard_started,
                )
            )
            continue

        guarded_queries.append({**query, "sql": guard.sql})
        guard_detail = "Read-only SELECT accepted"
        if guard.notes:
            guard_detail += " · " + " ".join(guard.notes)
        steps.append(_step("Safety guard", "ok", f"{label}: {guard_detail}", guard_started))

        result = db.execute(
            guard.sql,
            max_rows=MAX_ROWS,
            timeout=QUERY_TIMEOUT_SECONDS,
        )
        payload = result.to_dict()
        payload["label"] = label
        results.append(payload)
        if result.error:
            errors.append(f"{label}: {result.error}")
            steps.append(
                _step(
                    "Executing",
                    "error",
                    f"{label}: {result.error}",
                    started,
                    duration_ms=result.elapsed_ms,
                    query_label=label,
                )
            )
        else:
            detail = f"{label}: {result.row_count:,} row(s) in {result.elapsed_ms:.0f} ms"
            if result.truncated:
                detail += f" · truncated at {MAX_ROWS}"
            steps.append(
                _step(
                    "Executing",
                    "ok",
                    detail,
                    started,
                    duration_ms=result.elapsed_ms,
                    query_label=label,
                )
            )

    primary = results[0] if results else {}
    return {
        "queries": guarded_queries,
        "sql": guarded_queries[0]["sql"] if guarded_queries else "",
        "query_results": results,
        "result_df": primary.get("df", pd.DataFrame()),
        "error": "; ".join(errors),
        "blocked": bool(blocked_reason),
        "blocked_reason": blocked_reason or state.get("blocked_reason", ""),
        "failed": False,
        "steps_log": steps,
    }


# ---------------------------------------------------------------------------
# 6. Validate / repair
# ---------------------------------------------------------------------------


def _suspicious_issues(result: dict[str, Any]) -> list[str]:
    df: pd.DataFrame = result.get("df")
    if df is None or df.empty:
        return []
    issues: list[str] = []
    for column in df.columns:
        name = str(column).lower()
        series = pd.to_numeric(df[column], errors="coerce").dropna()
        if series.empty:
            continue
        maximum = float(series.max())
        minimum = float(series.min())
        if any(token in name for token in ("pct", "percent", "percentage")):
            if maximum > 100.5 or minimum < -0.5:
                issues.append(
                    f"`{column}` has values outside 0–100 (min={minimum:.2f}, max={maximum:.2f})."
                )
        if "internal" in name and maximum > INTERNAL_MAX + 0.5:
            issues.append(
                f"`{column}` exceeds the observed internal maximum {INTERNAL_MAX:.0f} "
                f"(max={maximum:.2f})."
            )
        if "exam" in name and "total" not in name and maximum > EXAM_MAX + 0.5:
            issues.append(
                f"`{column}` exceeds the observed exam maximum {EXAM_MAX:.0f} "
                f"(max={maximum:.2f})."
            )
        if "total" in name and "mark" in name and maximum > TOTAL_MAX + 0.5:
            issues.append(
                f"`{column}` exceeds the assumed total maximum {TOTAL_MAX:.0f} "
                f"(max={maximum:.2f})."
            )
        if any(token in name for token in ("outstanding", "balance", "due")) and minimum < -0.01:
            issues.append(f"`{column}` contains negative amounts (min={minimum:.2f}).")
        if "attendance" in name and "pct" not in name and "percent" not in name and minimum < 0:
            issues.append(f"`{column}` contains negative attendance values.")
    return issues


def validate_node(state: dict[str, Any]) -> dict[str, Any]:
    started = time.perf_counter()
    if state.get("blocked"):
        return {
            "validation": {
                "ok": False,
                "blocked": True,
                "issues": [{"type": "blocked", "message": state.get("blocked_reason", "")}],
                "warnings": [],
            },
            "needs_repair": False,
            "failed": True,
            "steps_log": [
                _step("Validating", "blocked", "Safety guard blocked the request.", started)
            ],
        }

    results: list[dict[str, Any]] = state.get("query_results") or []
    retries = int(state.get("retries", 0))
    issues: list[dict[str, str]] = []
    warnings: list[str] = []
    hard_error = False
    empty = False
    suspicious = False

    if not results:
        hard_error = True
        issues.append(
            {
                "query": "Query 1",
                "type": "sql_error",
                "message": state.get("error") or "No SQL result was produced.",
            }
        )

    for result in results:
        label = result.get("label", "Query")
        if result.get("error"):
            hard_error = True
            issues.append({"query": label, "type": "sql_error", "message": str(result["error"])})
            continue
        if int(result.get("row_count", 0)) == 0:
            empty = True
            issues.append(
                {
                    "query": label,
                    "type": "empty",
                    "message": "The query executed successfully but returned 0 rows.",
                }
            )
            continue
        for message in _suspicious_issues(result):
            suspicious = True
            issues.append({"query": label, "type": "suspicious", "message": message})
        df: pd.DataFrame = result.get("df")
        if df is not None and not df.empty:
            null_columns = [str(col) for col in df.columns if int(df[col].isna().sum()) > 0]
            if null_columns:
                warnings.append(f"NULL values appear in: {', '.join(null_columns[:6])}.")
            if result.get("truncated") or len(df) >= MAX_ROWS:
                warnings.append(f"Result hit the {MAX_ROWS}-row safety cap and may be truncated.")
        if not issues and not warnings:
            continue

    needs_repair = bool(issues) and retries < MAX_RETRIES
    if needs_repair:
        retries += 1
    failed = hard_error and not needs_repair

    if issues:
        failure_text = " | ".join(
            f"{item.get('query', 'Query')}: {item['message']}" for item in issues
        )
    else:
        failure_text = ""

    if hard_error:
        status = "error"
    elif issues:
        status = "warning"
    elif warnings:
        status = "warning"
    else:
        status = "ok"

    if issues:
        detail = f"{len(issues)} issue(s): {_truncate(failure_text, 260)}"
    elif warnings:
        detail = f"Result accepted with {len(warnings)} caveat(s): {_truncate(warnings[0], 180)}"
    else:
        row_count = int(results[0].get("row_count", 0)) if results else 0
        detail = f"Result validated: {row_count:,} row(s), no suspicious values."

    if needs_repair:
        detail += f" · repair attempt {retries}/{MAX_RETRIES} queued"
    elif issues and not failed:
        detail += " · retry limit reached; answering with an explicit caveat"

    validation = {
        "ok": not issues,
        "blocked": False,
        "issues": issues,
        "warnings": warnings,
        "failure_text": failure_text,
        "row_count": int(results[0].get("row_count", 0)) if results else 0,
        "attempts": retries,
    }
    return {
        "validation": validation,
        "retries": retries,
        "needs_repair": needs_repair,
        "failed": failed,
        "error": failure_text if needs_repair or failed else "",
        "steps_log": [_step("Validating", status, detail, started)],
    }


def repair_sql_node(state: dict[str, Any], llm: Any) -> dict[str, Any]:
    started = time.perf_counter()
    retries = int(state.get("retries", 0))
    question = state.get("standalone_question") or state.get("question", "")
    schema = state.get("schema_context", "")
    plan_text = state.get("plan_text", "")
    previous = state.get("queries") or []
    failure = state.get("error") or "The previous query failed validation."

    data, error = invoke_json(
        llm,
        REPAIR_SYSTEM,
        repair_prompt(question, schema, plan_text, previous, failure),
    )
    queries = _normalise_queries(data)
    if not queries:
        message = error or "The repair model did not return SQL."
        return {
            "queries": previous,
            "failed": True,
            "needs_repair": False,
            "error": f"Repair attempt {retries}/{MAX_RETRIES} failed: {message}",
            "steps_log": [
                _step(
                    "Repairing SQL",
                    "error",
                    f"Attempt {retries}/{MAX_RETRIES} failed: {_truncate(message, 220)}",
                    started,
                )
            ],
        }

    return {
        "queries": queries,
        "sql": queries[0]["sql"],
        "sql_assumptions": _string_list((data or {}).get("assumptions"), max_items=6),
        "failed": False,
        "needs_repair": False,
        "error": "",
        "steps_log": [
            _step(
                "Repairing SQL",
                "retry",
                f"Attempt {retries}/{MAX_RETRIES} · {_truncate(failure, 220)} — "
                "asking the model to fix the query",
                started,
                attempt=retries,
            )
        ],
    }


# ---------------------------------------------------------------------------
# 7. Analyse
# ---------------------------------------------------------------------------


def _result_profile(
    queries: list[dict[str, Any]],
    results: list[dict[str, Any]],
    *,
    max_preview_rows: int = 15,
) -> str:
    lines: list[str] = []
    for index, result in enumerate(results):
        label = result.get("label") or (
            queries[index].get("label") if index < len(queries) else f"Query {index + 1}"
        )
        purpose = queries[index].get("purpose", "") if index < len(queries) else ""
        lines.append(f"### {label}" + (f" — {purpose}" if purpose else ""))
        lines.append(f"SQL: {result.get('sql', '')}")
        lines.append(f"Rows returned: {int(result.get('row_count', 0)):,}")
        if result.get("truncated"):
            lines.append(f"Note: result was truncated at {MAX_ROWS} rows.")
        if result.get("error"):
            lines.append(f"Execution error: {result['error']}")
            lines.append("")
            continue

        df: pd.DataFrame = result.get("df")
        if df is None or df.empty:
            lines.append("The result set is empty (0 rows).")
            lines.append("")
            continue

        lines.append(f"Columns: {', '.join(str(c) for c in df.columns)}")
        preview = df.head(max_preview_rows).copy()
        for column in preview.columns:
            if preview[column].dtype == object:
                preview[column] = preview[column].astype(str).str.slice(0, 55)
        lines.append("Preview (first rows):")
        lines.append(preview.to_string(index=False))
        lines.append("")

        numeric = [
            str(col)
            for col in df.columns
            if pd.api.types.is_numeric_dtype(df[col])
            and not str(col).lower().endswith("_id")
        ]
        for column in numeric[:6]:
            series = pd.to_numeric(df[column], errors="coerce").dropna()
            if series.empty:
                continue
            lines.append(
                f"- {column}: count={len(series)}, mean={series.mean():.4f}, "
                f"median={series.median():.4f}, min={series.min():.4f}, "
                f"max={series.max():.4f}, std={series.std():.4f}"
            )

        for column in df.columns:
            series = df[column]
            name = str(column)
            if pd.api.types.is_numeric_dtype(series) or pd.api.types.is_datetime64_any_dtype(series):
                continue
            counts = series.astype(str).value_counts().head(8)
            if 1 < len(counts) <= 20:
                rendered = ", ".join(f"{key} ({value})" for key, value in counts.items())
                lines.append(f"- {name} values: {rendered}")

        if len(numeric) >= 2 and len(df) >= 3:
            corr = df[numeric[:5]].corr(numeric_only=True)
            pairs: list[tuple[float, str, str]] = []
            for i, first in enumerate(corr.columns):
                for second in corr.columns[i + 1 :]:
                    value = corr.loc[first, second]
                    if pd.notna(value) and abs(float(value)) >= 0.3:
                        pairs.append((abs(float(value)), str(first), str(second)))
            for _, first, second in sorted(pairs, reverse=True)[:5]:
                value = corr.loc[first, second]
                lines.append(f"- correlation {first} vs {second}: {float(value):.3f}")
        lines.append("")

    profile = "\n".join(lines)
    return profile[:9000] + ("\n[profile truncated]" if len(profile) > 9000 else "")


def _deterministic_insights(df: pd.DataFrame, limit: int = 5) -> list[str]:
    if df is None or df.empty:
        return ["The executed query returned 0 rows, so there are no records to summarise."]
    insights: list[str] = []
    numeric = [
        str(col)
        for col in df.columns
        if pd.api.types.is_numeric_dtype(df[col]) and not str(col).lower().endswith("_id")
    ]
    for column in numeric[:3]:
        series = pd.to_numeric(df[column], errors="coerce").dropna()
        if not series.empty:
            insights.append(
                f"{column} ranges from {series.min():,.2f} to {series.max():,.2f} "
                f"(mean {series.mean():,.2f})."
            )

    categorical = [
        str(col)
        for col in df.columns
        if not pd.api.types.is_numeric_dtype(df[col])
        and 1 < df[col].nunique(dropna=True) <= 20
    ]
    for category in categorical[:2]:
        for measure in numeric[:1]:
            grouped = (
                df.groupby(category)[measure]
                .mean()
                .dropna()
                .sort_values(ascending=False)
            )
            if not grouped.empty:
                top_name = grouped.index[0]
                insights.append(
                    f"Highest average {measure} is {top_name} ({grouped.iloc[0]:,.2f})."
                )

    if len(numeric) >= 2 and len(df) >= 3:
        corr = df[numeric[:4]].corr(numeric_only=True)
        pairs: list[tuple[float, str, str, float]] = []
        for i, first in enumerate(corr.columns):
            for second in corr.columns[i + 1 :]:
                value = corr.loc[first, second]
                if pd.notna(value) and abs(float(value)) >= 0.3:
                    pairs.append((abs(float(value)), str(first), str(second), float(value)))
        for _, first, second, value in sorted(pairs, reverse=True)[:2]:
            insights.append(f"{first} and {second} have correlation {value:.2f}.")

    if not insights:
        insights.append(f"The result contains {len(df):,} row(s) and {len(df.columns)} column(s).")
    return insights[:limit]


def _fallback_followups(df: pd.DataFrame | None) -> list[str]:
    columns = {str(col).lower() for col in (df.columns if df is not None else [])}
    candidates: list[str] = []
    if any("fee" in col or "outstanding" in col for col in columns):
        candidates.append("Who are the top 10 students by outstanding fees?")
    if any("attendance" in col for col in columns):
        candidates.append("Which course has the lowest average attendance?")
    if any("mark" in col or "score" in col for col in columns):
        candidates.append("Which students have average total marks below 40?")
    if any("department" in col for col in columns):
        candidates.append("Which department has the best average exam marks?")
    candidates.extend(
        [
            "How many students are in each department?",
            "Which students have attendance below 75% in any course?",
            "What is the total outstanding fee per department?",
        ]
    )
    unique: list[str] = []
    for item in candidates:
        if item not in unique:
            unique.append(item)
        if len(unique) == 3:
            break
    return unique


def _fallback_analysis(state: dict[str, Any]) -> dict[str, Any]:
    df: pd.DataFrame = state.get("result_df")
    if df is None:
        df = pd.DataFrame()
    row_count = int(len(df))
    if row_count == 0:
        summary = (
            "The SQL query executed successfully but returned no matching records. "
            "I cannot report any students or values for these filters without inventing data."
        )
    else:
        insights = _deterministic_insights(df)
        summary = f"The query returned {row_count:,} row(s). {insights[0]}"
    return {
        "summary": summary,
        "insights": _deterministic_insights(df),
        "assumptions": list(GLOBAL_ASSUMPTIONS),
        "suggested_followups": _fallback_followups(df),
        "llm_used": False,
    }


def analyse_node(state: dict[str, Any], llm: Any) -> dict[str, Any]:
    started = time.perf_counter()
    question = state.get("standalone_question") or state.get("question", "")
    queries = state.get("queries") or []
    results = state.get("query_results") or []
    df: pd.DataFrame = state.get("result_df")
    validation = state.get("validation") or {}

    profile = _result_profile(queries, results)
    validation_text = json.dumps(validation, indent=2, default=str)[:2500]
    main_sql = state.get("sql", "")
    data, error = invoke_json(
        llm,
        ANALYSE_SYSTEM,
        analyse_prompt(question, main_sql, profile, validation_text),
    )

    if data is None:
        analysis = _fallback_analysis(state)
        analysis["assumptions"] = list(GLOBAL_ASSUMPTIONS) + analysis.get("assumptions", [])
        status = "warning"
        detail = f"LLM analysis unavailable ({_truncate(error, 120)}); used deterministic summary."
    else:
        summary = str(data.get("summary") or "").strip()
        insights = _string_list(data.get("insights"), max_items=6, max_len=400)
        assumptions = _string_list(data.get("assumptions"), max_items=6, max_len=400)
        followups = _string_list(data.get("suggested_followups"), max_items=3, max_len=220)
        if not summary:
            fallback = _fallback_analysis(state)
            summary = fallback["summary"]
            insights = insights or fallback["insights"]
        if not followups:
            followups = _fallback_followups(df)
        analysis = {
            "summary": summary,
            "insights": insights or _deterministic_insights(df),
            "assumptions": assumptions,
            "suggested_followups": followups,
            "llm_used": True,
        }
        status = "ok"
        detail = (
            f"Derived {len(analysis['insights'])} insight(s) from "
            f"{int(len(df) if df is not None else 0):,} row(s)."
        )

    # Always keep the canonical business definitions available to the response.
    for item in GLOBAL_ASSUMPTIONS:
        if item not in analysis["assumptions"]:
            analysis["assumptions"].append(item)

    return {
        "analysis": analysis,
        "suggested_followups": analysis["suggested_followups"],
        "steps_log": [_step("Analysing", status, detail, started)],
    }


# ---------------------------------------------------------------------------
# 8. Visualise
# ---------------------------------------------------------------------------


def visualise_node(state: dict[str, Any]) -> dict[str, Any]:
    started = time.perf_counter()
    df: pd.DataFrame = state.get("result_df")
    if df is None:
        df = pd.DataFrame()
    question = state.get("standalone_question") or state.get("question", "")
    spec = choose_chart(df, question)
    chart_type = spec.get("type", "table")
    if chart_type == "table":
        detail = f"Table selected · {spec.get('reason', '')}"
    else:
        detail = f"Chart selected: {chart_type} · {spec.get('reason', '')}"
    return {
        "chart_spec": spec,
        "steps_log": [_step("Visualising", "ok", detail, started)],
    }


# ---------------------------------------------------------------------------
# 9. Respond
# ---------------------------------------------------------------------------


def _compose_data_answer(state: dict[str, Any]) -> str:
    analysis = state.get("analysis") or {}
    validation = state.get("validation") or {}
    df: pd.DataFrame = state.get("result_df")
    row_count = int(len(df) if df is not None else 0)
    parts: list[str] = []

    summary = str(analysis.get("summary") or "").strip()
    if not summary:
        summary = (
            f"The executed SQL returned {row_count:,} row(s)."
            if row_count
            else "The executed SQL returned no matching records."
        )
    parts.append(summary)

    insights = _string_list(analysis.get("insights"), max_items=6, max_len=500)
    if insights:
        parts.append("### Key insights\n" + "\n".join(f"- {item}" for item in insights))

    warnings = _string_list(validation.get("warnings"), max_items=5, max_len=300)
    issues = validation.get("issues") or []
    caveats = warnings + [
        f"{item.get('message', '')}" for item in issues if item.get("message")
    ]
    if caveats:
        parts.append("### Data caveats\n" + "\n".join(f"- {item}" for item in caveats[:6]))

    assumptions = _string_list(analysis.get("assumptions"), max_items=8, max_len=400)
    if not assumptions:
        assumptions = list(GLOBAL_ASSUMPTIONS)
    parts.append(
        "### Assumptions & definitions\n" + "\n".join(f"- {item}" for item in assumptions)
    )

    followups = _string_list(
        analysis.get("suggested_followups") or state.get("suggested_followups"),
        max_items=3,
        max_len=220,
    )
    if followups:
        parts.append(
            "### Suggested follow-ups\n" + "\n".join(f"- {item}" for item in followups)
        )

    parts.append(
        f"*Backed by {row_count:,} row(s) returned from the executed SQL. "
        "Every number above comes from that result.*"
    )
    return "\n\n".join(parts)


def respond_node(state: dict[str, Any]) -> dict[str, Any]:
    started = time.perf_counter()
    intent = state.get("intent", "data_query")
    blocked = bool(state.get("blocked"))
    failed = bool(state.get("failed"))

    if blocked:
        reason = state.get("blocked_reason") or "The request violates the read-only policy."
        answer = (
            "### 🛡️ Blocked by the read-only safety guard\n\n"
            f"{reason}\n\n"
            "I can only run **one SELECT/WITH statement** against the university "
            "database, with a protective row limit. No records were changed. "
            "Ask me to *show*, *compare*, *rank* or *analyse* university data instead."
        )
        followups = [
            "How many students are in each department?",
            "Which students have attendance below 75%?",
            "What is the total outstanding fee per department?",
        ]
        detail = "Safety refusal composed; no data was modified."
        status = "blocked"
    elif intent == "out_of_scope":
        reason = state.get("out_of_scope_reason") or "This is outside the university database."
        answer = (
            "### Outside my data scope\n\n"
            f"{reason}\n\n"
            "I am an autonomous **university intelligence** agent. I can investigate "
            "students, departments, semesters, courses, faculty, enrollment, attendance, "
            "assessments, marks and fee payments in the supplied database. "
            "I cannot answer general-knowledge questions such as weather or politics."
        )
        followups = [
            "How many students are in each department?",
            "Which course has the lowest average attendance?",
            "Which students have pending fees?",
        ]
        detail = "Out-of-scope response composed without querying unrelated data."
        status = "warning"
    elif intent == "small_talk":
        answer = (
            "### Hello 👋\n\n"
            "I am the **Autonomous University Intelligence Agent** for YANTRIX 2026. "
            "Ask me a question in plain English and I will inspect the live schema, "
            "plan the investigation, write and validate SQL, analyse the rows, and "
            "return a chart plus the exact SQL I ran.\n\n"
            "Try: *“Which students have attendance below 75% and pending fees?”*"
        )
        followups = [
            "How many students are in each department?",
            "Which department has the best average exam marks?",
            "Who owes the most in outstanding fees?",
        ]
        detail = "Capability greeting composed."
        status = "ok"
    elif intent == "ambiguous":
        options = _string_list(
            state.get("clarification_options"), max_items=3, max_len=220
        ) or _ambiguity_options()
        clarification = state.get("clarification") or (
            "I can interpret that in a few ways. Which definition should I use?"
        )
        answer = (
            f"### I need one clarification\n\n{clarification}\n\n"
            + "\n".join(f"- {option}" for option in options)
            + "\n\nPick one definition below and I will run the full investigation."
        )
        followups = options
        detail = "Clarifying question composed with 3 clickable interpretations."
        status = "warning"
    elif failed:
        error = state.get("error") or "The SQL could not be executed or validated."
        lowered_error = error.lower()
        if "429" in error or "rate limit" in lowered_error or "quota" in lowered_error:
            answer = (
                "### I could not complete this investigation\n\n"
                "The language model is temporarily rate-limited (HTTP 429), so the "
                "agent could not plan or repair this query. The dashboard and the "
                "read-only database are still live. Wait for the provider quota to "
                "reset, or set `GROQ_MODEL` to another model available to your "
                "account, then retry.\n\n"
                "No answer was fabricated and no records were changed."
            )
            detail = "Honest failure response composed for a provider rate limit."
        else:
            answer = (
                "### I could not complete this investigation\n\n"
                f"After {int(state.get('retries', 0))} repair attempt(s), the query still "
                f"failed. Last error: **{_truncate(error, 500)}**\n\n"
                "I have not guessed an answer. The generated SQL is shown below so the "
                "failure is auditable. Try rephrasing with explicit filters (department, "
                "semester, course, threshold) or ask a simpler question."
            )
            detail = f"Honest failure response composed after {int(state.get('retries', 0))} retries."
        followups = [
            "How many students are in each department?",
            "Which students have attendance below 75%?",
            "Which course has the lowest average attendance?",
        ]
        status = "error"
    else:
        answer = _compose_data_answer(state)
        followups = _string_list(
            state.get("suggested_followups")
            or (state.get("analysis") or {}).get("suggested_followups"),
            max_items=3,
            max_len=220,
        ) or _fallback_followups(state.get("result_df"))
        result_df = state.get("result_df")
        detail = f"Answer composed from {int(len(result_df)) if result_df is not None else 0:,} live row(s)."
        status = "ok"

    return {
        "answer": answer,
        "suggested_followups": followups,
        "steps_log": [_step("Responding", status, detail, started)],
    }
