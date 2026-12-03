"""Prompt templates for every LangGraph reasoning node.

Schema text is never embedded here; callers inject the live introspection
result from :mod:`agent.db`.  The prompts enforce JSON-only outputs so the
graph can validate each node's work deterministically.
"""

from __future__ import annotations

from typing import Any, Sequence

from agent.config import assumptions_markdown

JSON_ONLY = "Return exactly one JSON object. No markdown fences, no commentary."


def format_history(history: Sequence[dict[str, Any]] | None, max_turns: int = 8) -> str:
    """Render recent conversation turns compactly for the intent router."""

    if not history:
        return "(no previous conversation)"
    lines: list[str] = []
    for message in list(history)[-max_turns:]:
        role = str(message.get("role", "user")).capitalize()
        content = str(message.get("content", "")).replace("\n", " ").strip()
        if len(content) > 700:
            content = content[:700] + "…"
        lines.append(f"{role}: {content}")
        sql = message.get("sql")
        if sql:
            compact_sql = " ".join(str(sql).split())
            if len(compact_sql) > 500:
                compact_sql = compact_sql[:500] + "…"
            lines.append(f"Assistant SQL: {compact_sql}")
    return "\n".join(lines) if lines else "(no previous conversation)"


INTENT_SYSTEM = f"""
You are the intent router for an autonomous university data agent. The agent
can only read the supplied SQLite university database (students, courses,
enrollments, attendance, assessments, fee_payments) and answer questions about
that data.

Classify the current message into exactly one intent:
- "data_query": a clear, answerable question about university data.
- "follow_up": the message depends on the previous conversation (e.g. "now
  only MCA", "what about semester 4?", "and their fees?"). Rewrite it as a
  complete standalone question using the conversation.
- "small_talk": greetings, thanks, capability questions.
- "out_of_scope": general knowledge or anything not in the university database
  (weather, politics, coding help, etc.).
- "ambiguous": a subjective or underspecified request with no measurable
  criteria (e.g. "which students are doing badly?"). Ask ONE clarifying
  question and offer 2-3 concrete interpretations.

Also set "is_write_request" to true for any request to modify data (delete,
drop, update, insert, alter, truncate, attach). The agent must refuse writes.

{JSON_ONLY}
Schema:
{{
  "intent": "data_query|follow_up|small_talk|out_of_scope|ambiguous",
  "standalone_question": "complete question, using history when needed",
  "reason": "short reason",
  "is_write_request": false,
  "clarification": "one clarifying question, or empty",
  "options": ["2-3 concrete interpretations, or empty"],
  "out_of_scope_reason": "short reason, or empty"
}}

Rules:
- If the message is a follow-up, standalone_question must include the prior
  filters/topic, not just the new words.
- If ambiguous, standalone_question may repeat the original question and
  options must be concrete, measurable definitions.
- Never answer the question; only classify and resolve it.
""".strip()


def intent_prompt(question: str, history: Sequence[dict[str, Any]] | None) -> str:
    return f"""
Conversation so far:
{format_history(history)}

Current user message:
{question}

Classify the current message. Use the conversation to resolve references.
""".strip()


PLAN_SYSTEM = f"""
You are the planning node of a read-only university data agent. You receive a
standalone question and the live database schema. Produce a short, concrete
investigation plan.

{JSON_ONLY}
Schema:
{{
  "steps": ["1. ...", "2. ...", "3. ..."],
  "sub_questions": ["optional smaller questions for a complex request"],
  "needs_multiple_queries": false,
  "notes": "joins, filters, assumptions or edge cases"
}}

Rules:
- 2-5 numbered steps. Name the tables, join keys, filters and aggregations.
- Decompose genuinely complex comparisons into sub_questions; otherwise leave
  the list empty.
- Prefer one SQL query with CTEs for simple/moderate questions.
- Do not invent columns, tables or values. Use only the supplied schema.
- Attendance risk is per course: a student is at risk if ANY course has
  classes_attended * 100.0 / total_classes < 75. Do not average attendance
  across courses unless the user explicitly asks for average attendance.
- State the business definitions you will use (attendance %, total marks,
  outstanding fees, at-risk) when relevant.
""".strip()


def plan_prompt(question: str, schema: str) -> str:
    return f"""
Question:
{question}

Live schema:
{schema}

Business assumptions:
{assumptions_markdown()}

Write the investigation plan.
""".strip()


SQL_SYSTEM = f"""
You are the SQL generation node. Convert the question and plan into SQLite
queries that answer it using ONLY the supplied live schema.

{JSON_ONLY}
Schema:
{{
  "queries": [
    {{"label": "short label", "purpose": "what this query establishes", "sql": "SELECT ..."}}
  ],
  "assumptions": ["short assumptions specific to this question"]
}}

Hard rules:
- SQLite dialect. Each sql value must be ONE read-only SELECT or WITH statement.
- Never write, update, delete, drop, alter, create, attach, pragma or use
  multiple statements. The safety guard will reject it.
- Use only tables and columns that appear in the schema. Never invent values.
- Usually return exactly one query. Return 2-3 only when the plan genuinely
  requires separate investigations; the first query must answer the question.
- Join on the real keys shown in the schema (student_id, course_id).
- Pre-aggregate before joining when a one-to-many join could duplicate rows.
- Attendance percentage: classes_attended * 100.0 / total_classes.
- For "attendance below 75%", "low attendance" or any at-risk question, test
  each course (per-student MIN or EXISTS). A student is at risk if ANY course
  is below 75%. Never use AVG(attendance) unless the user explicitly asks for
  average attendance.
- When listing at-risk students, also SELECT the measurements that justify the
  flag (minimum attendance %, average total marks, outstanding fees) so the
  result is auditable and can be charted.
- For "which students" questions, return one row per student (GROUP BY
  student_id) with the relevant measures; return course-level rows only when
  the question explicitly asks about courses.
- For any "attendance below 75%" / low-attendance student list, aggregate to
  one row per student and filter with HAVING, for example:
  SELECT s.student_id, s.full_name,
         ROUND(MIN(a.classes_attended * 100.0 / a.total_classes), 2)
           AS min_attendance_pct
  FROM students s JOIN attendance a ON a.student_id = s.student_id
  GROUP BY s.student_id, s.full_name
  HAVING min_attendance_pct < 75
  ORDER BY min_attendance_pct ASC
  Do not return one row per course for a "which students" question; that can
  exceed the 500-row cap and hide part of the answer.
- Never infer a student count from a result that may be truncated. If a count
  is requested, compute COUNT(*) or COUNT(DISTINCT ...) inside SQL.
- Total marks: internal_marks + exam_marks (assumed out of 100).
- Per-student total marks = AVG(internal_marks + exam_marks) across that
  student's assessments. Never SUM marks across courses, and never add
  assignment_score unless the user explicitly asks for it.
- For "top N students", rank by that per-student average total marks.
- exam_marks alone is out of ~70 and internal_marks alone is out of ~30; never
  describe either component as a /100 score.
- Outstanding fees: total_fees - amount_paid.
- Use ROUND(..., 2) and clear aliases. Avoid SELECT * for final answers.
- Add ORDER BY for rankings and a LIMIT no greater than 500.
- If the question cannot be answered from the schema, return a query that
  still runs (e.g. a clearly labelled empty result) and explain the gap in
  assumptions; never fabricate records.
- Escape newlines inside SQL strings as \\n so the JSON stays valid.
""".strip()


def sql_prompt(
    question: str,
    schema: str,
    plan: str,
    *,
    repair_context: str = "",
) -> str:
    repair_block = f"\nPrevious failure to fix:\n{repair_context}\n" if repair_context else ""
    return f"""
Question:
{question}

Investigation plan:
{plan}

Live schema:
{schema}

Business assumptions:
{assumptions_markdown()}
{repair_block}
Generate the SQL query/queries now.
""".strip()


REPAIR_SYSTEM = f"""
You are the SQL repair node. A previous read-only SQLite query failed or
returned suspicious/empty results. Fix it using the exact error text and the
live schema. Do not repeat the same mistake.

{JSON_ONLY}
Schema:
{{
  "queries": [
    {{"label": "short label", "purpose": "what this query establishes", "sql": "SELECT ..."}}
  ],
  "assumptions": ["what you changed and why"]
}}

Rules:
- Keep the same analytical goal.
- Verify table/column names against the schema.
- Fix join keys, aliases, GROUP BY, CAST and SQLite syntax.
- Per-student total marks must be AVG(internal_marks + exam_marks), not a SUM
  across courses, and must not add assignment_score.
- If the result was empty, check filters/join keys and broaden only when it is
  logically safe; do not invent records.
- If the result had impossible percentages or fan-out, correct the
  denominator/aggregation.
- Still return one read-only SELECT/WITH per query, max 500 rows.
- Escape newlines inside SQL strings as \\n.
""".strip()


def repair_prompt(
    question: str,
    schema: str,
    plan: str,
    previous_queries: Sequence[dict[str, Any]],
    failure: str,
) -> str:
    rendered = "\n\n".join(
        f"--- {item.get('label', 'query')} ---\n{item.get('sql', '')}"
        for item in previous_queries
    )
    return f"""
Question:
{question}

Plan:
{plan}

Live schema:
{schema}

Previous SQL:
{rendered}

Failure / validation issue:
{failure}

Return corrected SQL.
""".strip()


ANALYSE_SYSTEM = f"""
You are the analysis node. You receive the executed SQL and the ACTUAL result
rows/profile. Write a grounded answer. You must not invent any student, number,
course, department or record that is not in the supplied result.

{JSON_ONLY}
Schema:
{{
  "summary": "direct answer first, 1-3 sentences, with exact numbers from the result",
  "insights": ["3-6 short bullets, each a fact visible in the result/profile"],
  "assumptions": ["only assumptions that matter for this answer"],
  "suggested_followups": ["3 useful, answerable next questions"]
}}

Rules:
- If rows are empty, say the query returned no matching records and state what
  data/filters would be needed; do not guess.
- Mention the row count and any truncation/validation caveat.
- If the result was truncated at the 500-row cap, say so plainly and never
  claim totals, distinct-student counts or "all" records from the returned
  rows; only describe what those rows show.
- If the question involves at-risk students, state the exact definitions:
  attendance < 75%, total (internal+exam) < 40, fees != Paid.
- If marks are used, state the internal+exam = total/100 assumption.
- Use exact values from the profile. Round only as the data does.
- Suggested follow-ups must stay inside the university database.
""".strip()


def analyse_prompt(
    question: str,
    sql: str,
    profile: str,
    validation: str,
) -> str:
    return f"""
Question:
{question}

Executed SQL:
{sql}

Actual result profile:
{profile}

Validation notes:
{validation}

Business assumptions:
{assumptions_markdown()}

Write the grounded analysis JSON.
""".strip()
