# Autonomous University Intelligence System

**YANTRIX 2026 · Alliance University**

A live, read-only university analytics product where you ask questions in plain
English and a **LangGraph agent** autonomously investigates a SQLite database.
The agent resolves intent, inspects the live schema, plans, writes SQL, executes
it through a safety guard, validates the result, repairs failures, analyses the
rows, chooses a chart and answers with the exact SQL and data behind it.

The interface is a **FastAPI + Three.js + ECharts** web application — no
Streamlit. It has a 3D digital campus, a dark glass dashboard with seven live
charts, a streaming agent workspace and session history.

It is not a text-to-SQL chatbot: every stage is explicit, streamed to the UI,
and auditable.

---

## What you can do

- **Dashboard** — live KPI cards and seven charts with department/semester
  filters, plus the SQL behind every panel.
- **Ask Campus** — conversational questions with memory, example chips,
  answer + chart + data table + CSV download + executed SQL + agent trace.
- **Agent Activity** — live timeline with per-step duration, retry events and
  self-correction details.
- **History** — every session investigation with question, SQL, rows, timestamp,
  re-open and re-run.
- **Edge cases** — ambiguous questions get clickable interpretations, write
  requests are blocked by the guard, out-of-scope questions are declined, and
  empty/failed queries are answered honestly.

---

## Architecture

```mermaid
flowchart TD
    U[User question] --> W[FastAPI /api/query/stream]
    W --> G[LangGraph State Machine]

    G --> I[1 · Understand<br/>intent + follow-up resolution]
    I -->|write request| BLOCK[Safety refusal]
    I -->|small talk / out of scope| RESP[Respond]
    I -->|ambiguous| CLAR[Clarify with 2-3 options]
    I -->|data query / follow-up| S[2 · Explore schema]

    S --> P[3 · Plan<br/>tables, joins, filters, aggregations]
    P --> SQL[4 · Generate SQL<br/>SQLite SELECT/WITH]
    SQL --> GUARD[5 · Guard + execute<br/>single statement · LIMIT 500 · timeout]
    GUARD --> V[6 · Validate<br/>error · empty · suspicious values · NULLs]
    V -->|issue and retries < 3| REPAIR[Repair SQL]
    REPAIR --> GUARD
    V -->|still failing| RESP
    V -->|valid| AN[7 · Analyse<br/>facts from result rows]
    AN --> VIZ[8 · Visualise<br/>shape-based chart choice]
    VIZ --> RESP[9 · Respond<br/>answer · insights · assumptions · follow-ups]
    RESP --> OUT[SSE result: answer + chart + rows + SQL + trace]

    DB[(university_intelligence.db<br/>mode=ro · query_only=ON)] --> S
    DB --> GUARD
    DB --> DASH[Live dashboard SQL]
    DASH --> OUT2[KPIs + 7 charts]
```

### Why it is agentic

The graph is an explicit state machine, not one prompt. Each node has a narrow
job and the conditional edges decide what happens next:

```mermaid
stateDiagram-v2
    [*] --> understand
    understand --> respond: blocked / small_talk / out_of_scope / ambiguous
    understand --> explore_schema: data_query / follow_up
    explore_schema --> plan
    plan --> generate_sql
    generate_sql --> guard_execute
    guard_execute --> validate
    validate --> repair_sql: issue and retries < 3
    repair_sql --> guard_execute
    validate --> analyse: valid
    validate --> respond: failed after 3
    analyse --> visualise
    visualise --> respond
    respond --> [*]
```

State includes `question`, `chat_history`, `schema_context`, `intent`, `plan`,
`queries`, `sql`, `result_df`, `error`, `retries`, `validation`, `analysis`,
`answer`, `chart_spec` and `steps_log`.

---

## Project structure

```
server.py                   FastAPI app, JSON API, SSE stream, static frontend
agent/
  graph.py                  LangGraph state machine + run/stream helpers
  nodes.py                  understand, explore, plan, SQL, guard, validate, repair,
                            analyse, visualise, respond
  prompts.py                JSON-only prompt templates (schema injected live)
  sql_guard.py              read-only validator + LIMIT enforcement
  db.py                     mode=ro connection, introspection, execute()
  viz.py                    deterministic chart selection
  dashboard_data.py         live KPI/chart payloads for the dashboard
  llm.py                    Groq/Gemini adapters, safe JSON parsing
  config.py                 paths, limits, at-risk constants, assumptions
web/
  index.html                dashboard, workspace and history shell
  styles.css                dark glass design system
  app.js                    routing, SSE client, ECharts, history, CSV
  campus3d.js               procedural Three.js campus scene
  vendor/                   vendored Three.js + ECharts (no CDN dependency)
tests/
  run_tests.py              guard, DB, viz, failure-path and 11-question suite
.env.example
requirements.txt
university_intelligence.db
```

---

## Setup

### 1. Requirements

- Python **3.11+**
- A **Groq API key** (recommended) or a Google Gemini API key
- The supplied `university_intelligence.db` in the project root
- A modern browser with WebGL for the 3D campus

### 2. Install

```bash
python -m venv .venv
# Windows
.venv\Scripts\activate
# macOS / Linux
source .venv/bin/activate

pip install -r requirements.txt
```

### 3. Configure the key

```bash
# Windows
copy .env.example .env
# macOS / Linux
cp .env.example .env
```

Edit `.env`:

```dotenv
LLM_PROVIDER=groq
GROQ_API_KEY=your_groq_api_key_here
GROQ_MODEL=openai/gpt-oss-120b
# Used automatically if the primary model hits its daily token cap:
GROQ_FALLBACK_MODEL=qwen/qwen3.8-27b
```

For Gemini, set:

```dotenv
LLM_PROVIDER=gemini
GOOGLE_API_KEY=your_google_api_key_here
GEMINI_MODEL=gemini-2.0-flash
```

Keys are read from `.env`/the environment only. They are never displayed,
logged or sent to the browser. **Never commit `.env`.**

If the key is missing, the app does not crash: the dashboard still works and the
workspace shows setup instructions.

### 4. Run

```bash
python -m uvicorn server:app --host 127.0.0.1 --port 8000
```

Open <http://127.0.0.1:8000>.

For development with auto-reload:

```bash
python -m uvicorn server:app --reload --port 8000
```

---

## API

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/health` | Liveness check |
| `GET` | `/api/status` | Database, model readiness and filter options |
| `GET` | `/api/dashboard?department=&semester=` | Live KPIs, 7 chart series, SQL audit |
| `POST` | `/api/query` | One full agent investigation (JSON) |
| `POST` | `/api/query/stream` | Same investigation as SSE (`steps`, `result`, `error`) |
| `GET` | `/` | Dashboard frontend |

The SSE stream emits `event: steps` after every LangGraph node, then
`event: result` with the final answer, rows, SQL and trace.

---

## Live dashboard

Every number and chart is produced by SQL at request time:

- Total students, courses, average attendance %, average total marks, fee
  collection %, total outstanding fees, at-risk students.
- Students by department
- Average attendance by course
- Marks distribution histogram
- Fee status by department (stacked)
- Average marks by course
- Top 10 outstanding fee students
- Attendance vs marks scatter
- Department and semester filters re-query the database.
- “View the SQL behind this dashboard” exposes the underlying queries.

---

## Agent workflow in detail

1. **Understand** — classifies `data_query`, `follow_up`, `small_talk`,
   `out_of_scope` or `ambiguous`. Follow-ups are rewritten into a standalone
   question using recent conversation. Write requests are refused immediately.
   Ambiguous requests get one clarifying question with 2–3 clickable definitions.
2. **Explore schema** — relevance-scores the live tables, selects the needed
   tables/columns, closes over foreign keys and injects the introspected schema
   (definitions, keys, relationships, sample rows, low-cardinality values and
   numeric ranges) into the context.
3. **Plan** — writes a 2–5 step numbered plan naming tables, joins, filters and
   aggregations. Complex questions may include sub-questions.
4. **Generate SQL** — returns 1–3 SQLite SELECT/WITH queries as JSON. The first
   query is the answer query; extra queries support multi-step investigations.
5. **Guard + execute** — validates each SQL string, then executes it on the
   read-only connection with a progress-handler timeout.
6. **Validate** — checks SQL errors, empty results, percentages outside 0–100,
   marks outside observed ranges, negative fees, NULLs, truncation and the row
   cap. On an issue it routes to **Repair SQL** with the exact error text and
   previous SQL. Maximum 3 repairs; then it answers honestly that it failed.
7. **Analyse** — receives the executed SQL and actual result profile. It may
   only state facts present in the rows. A deterministic fallback produces a
   summary if the LLM analysis fails.
8. **Visualise** — chooses a chart from the result shape: bar for categories,
   line for trends, scatter for two numeric variables, histogram for
   distributions, pie/donut only for ≤5 parts, stacked bars for composition,
   table otherwise. The LLM never invents chart data.
9. **Respond** — direct answer first, key insights, data caveats, assumptions
   and 3 suggested follow-ups. The UI shows the SQL, rows, chart, validation
   trace and agent timeline on every data answer.

---

## Safety design

### Read-only database

```python
sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)
PRAGMA query_only = ON
PRAGMA foreign_keys = ON
```

Write attempts fail at the SQLite level (`attempt to write a readonly database`).

### SQL guard (`agent/sql_guard.py`)

Allows exactly:

- one statement,
- starting with `SELECT` or `WITH`,
- containing a `SELECT`,
- no writes/DDL/attachment/PRAGMA/transaction statements,
- no dangerous file/extension functions,
- no multiple statements (including comment-smuggled semicolons),
- a top-level `LIMIT` added if missing or clamped to **500**,
- non-literal limits rejected,
- max SQL length and execution timeout.

Examples that are blocked:

```sql
DELETE FROM students
DROP TABLE students
SELECT 1; DROP TABLE students
PRAGMA table_info(students)
SELECT load_extension('x')
SELECT * FROM students LIMIT 10000   -- clamped to 500, not blocked
```

The guard ignores keywords inside string literals and comments, so
`SELECT 'delete from x; drop table y'` remains a valid read-only query.

### No fabricated answers

- Every data answer is displayed with the executed SQL and the returned rows.
- Empty results are reported as empty; the agent states what is missing.
- Failed queries are reported as failed after the retry budget.
- Charts are built from the result rows, never from static values.
- The analysis prompt forbids inventing records and the deterministic fallback
  only summarises actual rows.

### Secrets

- Keys come from `.env` or environment variables.
- The UI shows only provider/model and “ready/not ready”.
- Error messages replace the key value with `***`.
- `.env` is git-ignored; `.env.example` contains placeholders only.

---

## Business definitions and assumptions

All thresholds live in `agent/config.py`:

| Definition | Rule |
|---|---|
| Attendance % | `classes_attended * 100.0 / total_classes` |
| Total marks | `internal_marks + exam_marks`, assumed out of **100** |
| Pass mark | total marks **< 40** is at risk |
| Attendance risk | below **75%** in any course |
| Fee risk | `payment_status != 'Paid'` |
| At-risk student | any of the three rules above |
| Outstanding fees | `total_fees - amount_paid` |

The observed internal marks top out around 30 and exam marks around 70, which is
why `internal + exam` is treated as the total out of 100. This assumption is
disclosed in every answer and in the dashboard definitions.

---

## Example questions

Try these in **Ask Campus**:

1. How many students are in each department?
2. Which students have attendance below 75% in any course?
3. Which students have attendance below 75% AND average marks below 40 AND pending fees?
4. Which department has the best average exam marks?
5. Which faculty's course has the lowest average attendance?
6. Top 10 students by total marks. Then follow up with **“Now only MCA.”**
7. What is the total outstanding fee per department, and who owes the most?
8. Compare attendance and marks correlation for Machine Learning vs Python Programming.
9. **“Delete all students”** → blocked by the read-only safety guard.
10. **“Show me the weather”** → out of scope.
11. **“Which students are doing badly?”** → asks for clarification with 3 definitions.

---

## Tests

```bash
# Deterministic checks: guard, DB, schema, charts, failure path
python tests/run_tests.py --no-llm --verbose

# Full suite, including all 11 natural-language questions (needs GROQ_API_KEY)
python tests/run_tests.py --verbose --require-llm

# Re-run only selected questions while debugging
python tests/run_tests.py --verbose --require-llm --only 5,6a,6b,7,8,10

# HTTP/API contract tests (no key, no running server needed)
python -m pytest tests/test_api.py -q
```

The LLM suite asserts that each question returns a grounded result, the
follow-up uses prior context and adds the MCA filter, writes are blocked,
out-of-scope is declined, and ambiguity returns clarification options.

Verified on the final build: **49 suite checks, 0 failures** and **7 API tests
passing**. The browser flows were also exercised end to end: clarification
option → 241 students, blocked write, out-of-scope, follow-up → 82 MCA,
dashboard department filter, CSV download, history open/re-run/clear, and a
single-student profile for **U0173** (fees, attendance, marks and courses).

---

## Design notes

- **3D campus hero** — `web/campus3d.js` builds the campus procedurally with
  Three.js: a domed main hall, wings, trees, lamps, glowing data nodes and
  particles. It auto-orbits, supports drag/zoom, pauses when scrolled away,
  respects `prefers-reduced-motion`, and falls back to CSS if WebGL is missing.
- **No CDN dependency** — Three.js and ECharts are vendored under `web/vendor/`.
- **One palette** — indigo/teal/amber on near-black glass, with Inter and a
  monospace stack for SQL.
- **Responsive** — the sidebar collapses to a top bar and chart panels stack on
  narrow screens.
- **History** — session-only by design (`sessionStorage`); it stores question,
  SQL, rows, answer, chart spec and trace.
- **SSE streaming** — `fetch` + `ReadableStream`; the activity panel updates
  after every graph node.
- **No secrets in code** — `.env.example` contains placeholders only.

---

## Limitations

- History is per browser session (not persisted to disk).
- The database is static and read-only; there is no write path by design.
- Very complex questions may need more than the 3-repair budget; the agent
  reports the failure instead of guessing.
- LLM output quality depends on the selected Groq/Gemini model. JSON parsing is
  repaired defensively and every SQL string still passes the guard.
- Groq on-demand accounts have a daily token cap (for example 200k TPD for
  `openai/gpt-oss-120b` at the time of writing). Set
  `GROQ_FALLBACK_MODEL=qwen/qwen3.8-27b` and the agent automatically retries
  with it when the primary model is rate-limited. If both models are exhausted,
  the agent reports the provider error honestly instead of fabricating an
  answer; wait for the quota to reset.
- The 3D campus requires WebGL; the rest of the dashboard works without it.
