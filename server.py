"""FastAPI backend for the Autonomous University Intelligence System.

Run with::

    python -m uvicorn server:app --reload --port 8000

The API exposes the live read-only dashboard data and streams the LangGraph
agent's progress to the Three.js/ECharts frontend.
"""

from __future__ import annotations

import json
import math
from datetime import date, datetime
from pathlib import Path
from typing import Any, Iterator

import pandas as pd
from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from agent.config import AT_RISK_RULES, DB_PATH
from agent.dashboard_data import dashboard_payload, filter_options
from agent.db import Database, get_database
from agent.graph import run_agent, stream_agent
from agent.llm import get_llm

PROJECT_ROOT = Path(__file__).resolve().parent
WEB_DIR = PROJECT_ROOT / "web"

app = FastAPI(
    title="Autonomous University Intelligence System",
    description="Live, read-only university analytics with a LangGraph agent.",
    version="2.0.0",
)


# ---------------------------------------------------------------------------
# JSON helpers
# ---------------------------------------------------------------------------
def jsonable(value: Any) -> Any:
    """Convert pandas/numpy/date values into strict JSON-safe objects."""

    if value is None:
        return None
    if isinstance(value, (str, bool, int)):
        return value
    if isinstance(value, float):
        return None if math.isnan(value) or math.isinf(value) else value
    if isinstance(value, (datetime, date, pd.Timestamp)):
        return value.isoformat()
    if isinstance(value, pd.DataFrame):
        return dataframe_payload(value)
    if isinstance(value, dict):
        return {str(key): jsonable(item) for key, item in value.items()}
    if isinstance(value, (list, tuple, set)):
        return [jsonable(item) for item in value]
    try:
        if pd.isna(value):
            return None
    except (TypeError, ValueError):
        pass
    if hasattr(value, "item"):
        return jsonable(value.item())
    return str(value)


def dataframe_payload(df: pd.DataFrame | None) -> dict[str, Any]:
    if df is None:
        return {"columns": [], "rows": [], "row_count": 0}
    if df.empty:
        return {"columns": [str(column) for column in df.columns], "rows": [], "row_count": 0}
    rows = [
        {str(column): jsonable(row[column]) for column in df.columns}
        for _, row in df.iterrows()
    ]
    return {
        "columns": [str(column) for column in df.columns],
        "rows": rows,
        "row_count": len(rows),
    }


def serialize_state(state: dict[str, Any]) -> dict[str, Any]:
    df = state.get("result_df")
    if df is None or not isinstance(df, pd.DataFrame):
        df = pd.DataFrame()
    payload = dataframe_payload(df)

    intent = state.get("intent", "data_query")
    if state.get("blocked"):
        status = "blocked"
    elif intent == "out_of_scope":
        status = "out_of_scope"
    elif intent == "ambiguous":
        status = "clarification"
    elif state.get("failed"):
        status = "failed"
    elif len(df) == 0:
        status = "empty"
    else:
        status = "success"

    query_results = []
    for item in state.get("query_results") or []:
        if isinstance(item, dict):
            result_df = item.get("df")
            query_results.append(
                {
                    "label": item.get("label") or item.get("sql", "")[:80],
                    "sql": item.get("sql", ""),
                    "row_count": int(len(result_df)) if isinstance(result_df, pd.DataFrame) else 0,
                    "error": item.get("error"),
                }
            )

    return {
        "question": state.get("question", ""),
        "standalone_question": state.get("standalone_question", ""),
        "intent": intent,
        "status": status,
        "blocked": bool(state.get("blocked")),
        "failed": bool(state.get("failed")),
        "answer": state.get("answer", ""),
        "sql": state.get("sql", ""),
        "queries": jsonable(state.get("queries") or []),
        "query_results": query_results,
        "columns": payload["columns"],
        "rows": payload["rows"],
        "row_count": payload["row_count"],
        "chart_spec": jsonable(state.get("chart_spec") or {}),
        "validation": jsonable(state.get("validation") or {}),
        "steps": jsonable(state.get("steps_log") or []),
        "clarification_options": jsonable(state.get("clarification_options") or []),
        "suggested_followups": jsonable(state.get("suggested_followups") or []),
        "assumptions": jsonable((state.get("analysis") or {}).get("assumptions") or []),
        "error": state.get("error", ""),
    }


def _sse(event: str, data: Any) -> str:
    return f"event: {event}\ndata: {json.dumps(jsonable(data), ensure_ascii=False)}\n\n"


def _setup_result(message: str, llm_status: Any) -> dict[str, Any]:
    return {
        "status": "setup",
        "answer": (
            "### Connect a language model\n\n"
            f"{message}\n\n"
            "The dashboard is fully live without a model. To enable the autonomous "
            "query workspace, add `GROQ_API_KEY=...` to `.env` and restart the server."
        ),
        "intent": "setup",
        "llm": {
            "provider": llm_status.provider,
            "model": llm_status.model,
            "ready": False,
            "reason": llm_status.reason,
        },
        "steps": [],
        "rows": [],
        "columns": [],
        "row_count": 0,
    }


# ---------------------------------------------------------------------------
# Models
# ---------------------------------------------------------------------------
class HistoryItem(BaseModel):
    role: str = "user"
    content: str = ""
    sql: str = ""


class QueryRequest(BaseModel):
    question: str = Field(min_length=1, max_length=4000)
    history: list[HistoryItem] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# API
# ---------------------------------------------------------------------------
@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/api/status")
def status() -> dict[str, Any]:
    db = get_database()
    options = filter_options(db)
    llm, llm_status = get_llm()
    return {
        "llm": {
            "provider": llm_status.provider,
            "model": llm_status.model,
            "ready": bool(llm_status.ready),
            "reason": llm_status.reason,
            "hint": llm_status.setup_hint,
        },
        "database": {
            "name": options["database"],
            "path": str(DB_PATH),
            "tables": options["tables"],
            "rows": sum(item["rows"] for item in options["tables"]),
            "mtime_ns": options["mtime_ns"],
            "read_only": True,
        },
        "filters": {
            "departments": options["departments"],
            "semesters": options["semesters"],
        },
        "rules": list(AT_RISK_RULES),
    }


@app.get("/api/dashboard")
def dashboard(
    department: str = Query("All", max_length=120),
    semester: str = Query("All", max_length=20),
) -> dict[str, Any]:
    db = get_database()
    options = filter_options(db)
    if department not in ["All", *options["departments"]]:
        raise HTTPException(status_code=400, detail="Unknown department filter.")
    parsed_semester: int | None
    if str(semester).lower() in {"all", "", "none"}:
        parsed_semester = None
    else:
        try:
            parsed_semester = int(semester)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="Semester must be an integer or All.") from exc
        if parsed_semester not in options["semesters"]:
            raise HTTPException(status_code=400, detail="Unknown semester filter.")
    try:
        return dashboard_payload(db, department, parsed_semester)
    except Exception as exc:  # surface a clean API error, never a fabricated value
        raise HTTPException(status_code=500, detail=f"Dashboard query failed: {exc}") from exc


@app.post("/api/query")
def query(payload: QueryRequest) -> dict[str, Any]:
    question = payload.question.strip()
    if not question:
        raise HTTPException(status_code=400, detail="Question cannot be empty.")
    db = get_database()
    llm, llm_status = get_llm()
    if llm is None:
        return _setup_result(llm_status.reason or "No LLM is configured.", llm_status)
    history = [item.model_dump() for item in payload.history][-10:]
    try:
        state = run_agent(question, history, db, llm)
        return serialize_state(state)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Agent failed: {exc}") from exc


def _stream_events(question: str, history: list[dict[str, Any]]) -> Iterator[str]:
    db = get_database()
    llm, llm_status = get_llm()
    if llm is None:
        yield _sse("result", _setup_result(llm_status.reason or "No LLM is configured.", llm_status))
        return

    yield _sse("start", {"question": question, "provider": llm_status.provider, "model": llm_status.model})
    final_state: dict[str, Any] | None = None
    try:
        for snapshot in stream_agent(question, history, db, llm):
            final_state = snapshot
            steps = snapshot.get("steps_log") or []
            yield _sse(
                "steps",
                {
                    "steps": steps,
                    "stage": steps[-1].get("stage") if steps else "Starting",
                    "retries": snapshot.get("retries", 0),
                },
            )
        if final_state is None:
            yield _sse("error", {"message": "The agent returned no state."})
            return
        yield _sse("result", serialize_state(final_state))
    except Exception as exc:
        yield _sse("error", {"message": str(exc)[:600]})


@app.post("/api/query/stream")
def query_stream(payload: QueryRequest) -> StreamingResponse:
    question = payload.question.strip()
    if not question:
        raise HTTPException(status_code=400, detail="Question cannot be empty.")
    history = [item.model_dump() for item in payload.history][-10:]
    return StreamingResponse(
        _stream_events(question, history),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


# ---------------------------------------------------------------------------
# Static frontend
# ---------------------------------------------------------------------------
app.mount("/static", StaticFiles(directory=WEB_DIR), name="static")


@app.get("/")
def index() -> FileResponse:
    return FileResponse(WEB_DIR / "index.html")
