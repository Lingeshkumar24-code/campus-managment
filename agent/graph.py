"""Explicit LangGraph state machine for the university intelligence agent.

Graph shape::

    START -> understand
      ├─ blocked / small_talk / out_of_scope / ambiguous -> respond -> END
      └─ explore_schema -> plan -> generate_sql -> guard_execute -> validate
             ├─ needs repair -> repair_sql -> guard_execute
             ├─ failed       -> respond -> END
             └─ valid        -> analyse -> visualise -> respond -> END

The graph is compiled per request with the read-only database and the selected
LLM.  ``run_agent`` is used by tests and the JSON API; ``stream_agent`` powers
the live agent timeline in the web workspace.
"""

from __future__ import annotations

import operator
from typing import Annotated, Any, Iterator, TypedDict

from langgraph.graph import END, START, StateGraph

from agent.db import Database
from agent.nodes import (
    analyse_node,
    explore_schema_node,
    generate_sql_node,
    guard_execute_node,
    plan_node,
    repair_sql_node,
    respond_node,
    understand_node,
    validate_node,
    visualise_node,
)


class AgentState(TypedDict, total=False):
    """Shared state passed between LangGraph nodes."""

    question: str
    chat_history: list[dict[str, Any]]
    schema_context: str
    schema_tables: list[str]
    intent: str
    standalone_question: str
    clarification: str
    clarification_options: list[str]
    blocked: bool
    blocked_reason: str
    out_of_scope_reason: str
    plan: list[str]
    plan_text: str
    sub_questions: list[str]
    needs_multiple_queries: bool
    queries: list[dict[str, str]]
    query_results: list[dict[str, Any]]
    sql: str
    result_df: Any
    error: str
    retries: int
    validation: dict[str, Any]
    needs_repair: bool
    failed: bool
    analysis: dict[str, Any]
    answer: str
    chart_spec: dict[str, Any]
    sql_assumptions: list[str]
    suggested_followups: list[str]
    steps_log: Annotated[list[dict[str, Any]], operator.add]


def _route_after_understand(state: AgentState) -> str:
    if state.get("blocked"):
        return "respond"
    if state.get("intent") in {"small_talk", "out_of_scope", "ambiguous"}:
        return "respond"
    return "explore_schema"


def _route_after_validate(state: AgentState) -> str:
    if state.get("blocked"):
        return "respond"
    if state.get("needs_repair"):
        return "repair_sql"
    if state.get("failed"):
        return "respond"
    return "analyse"


def _route_after_repair(state: AgentState) -> str:
    return "respond" if state.get("failed") else "guard_execute"


def build_graph(db: Database, llm: Any) -> Any:
    """Compile the agent graph with the supplied database and LLM."""

    graph = StateGraph(AgentState)

    graph.add_node("understand", lambda state: understand_node(state, llm))
    graph.add_node("explore_schema", lambda state: explore_schema_node(state, db))
    graph.add_node("plan", lambda state: plan_node(state, llm))
    graph.add_node("generate_sql", lambda state: generate_sql_node(state, llm))
    graph.add_node("guard_execute", lambda state: guard_execute_node(state, db))
    graph.add_node("validate", validate_node)
    graph.add_node("repair_sql", lambda state: repair_sql_node(state, llm))
    graph.add_node("analyse", lambda state: analyse_node(state, llm))
    graph.add_node("visualise", visualise_node)
    graph.add_node("respond", respond_node)

    graph.add_edge(START, "understand")
    graph.add_conditional_edges(
        "understand",
        _route_after_understand,
        {"respond": "respond", "explore_schema": "explore_schema"},
    )
    graph.add_edge("explore_schema", "plan")
    graph.add_edge("plan", "generate_sql")
    graph.add_edge("generate_sql", "guard_execute")
    graph.add_edge("guard_execute", "validate")
    graph.add_conditional_edges(
        "validate",
        _route_after_validate,
        {"repair_sql": "repair_sql", "analyse": "analyse", "respond": "respond"},
    )
    graph.add_conditional_edges(
        "repair_sql",
        _route_after_repair,
        {"guard_execute": "guard_execute", "respond": "respond"},
    )
    graph.add_edge("analyse", "visualise")
    graph.add_edge("visualise", "respond")
    graph.add_edge("respond", END)

    return graph.compile()


def _initial_state(question: str, history: list[dict[str, Any]] | None) -> AgentState:
    return {
        "question": str(question).strip(),
        "chat_history": list(history or []),
        "steps_log": [],
        "retries": 0,
        "blocked": False,
        "failed": False,
        "needs_repair": False,
        "error": "",
        "result_df": None,
        "queries": [],
        "query_results": [],
        "analysis": {},
        "chart_spec": {},
        "suggested_followups": [],
    }


def run_agent(
    question: str,
    history: list[dict[str, Any]] | None,
    db: Database,
    llm: Any,
) -> AgentState:
    """Run one full investigation and return the final state."""

    graph = build_graph(db, llm)
    return graph.invoke(
        _initial_state(question, history),
        config={"recursion_limit": 60},
    )


def stream_agent(
    question: str,
    history: list[dict[str, Any]] | None,
    db: Database,
    llm: Any,
) -> Iterator[AgentState]:
    """Yield the full state after each node so the UI can stream progress."""

    graph = build_graph(db, llm)
    yield from graph.stream(
        _initial_state(question, history),
        config={"recursion_limit": 60},
        stream_mode="values",
    )
