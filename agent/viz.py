"""Deterministic chart selection from the shape of live SQL results.

The agent never asks the LLM to invent a chart.  It inspects the actual
DataFrame returned by SQLite and picks a chart that can represent those
columns honestly.  The web UI turns the returned spec into an ECharts figure.
"""

from __future__ import annotations

from typing import Any, Iterable

import pandas as pd

_MAX_CATEGORIES = 30
_MAX_COLOR_GROUPS = 8


def _is_numeric(series: pd.Series) -> bool:
    return bool(pd.api.types.is_numeric_dtype(series)) and not bool(
        pd.api.types.is_bool_dtype(series)
    )


def _is_id_like(name: str) -> bool:
    lowered = name.lower()
    return lowered == "id" or lowered.endswith("_id")


def _numeric_columns(df: pd.DataFrame) -> list[str]:
    # Semester/admission year are numeric identifiers for grouping, not
    # measures; treating them as categories makes charts much more useful.
    grouping_numerics = {"semester", "admission_year"}
    return [
        str(col)
        for col in df.columns
        if _is_numeric(df[col])
        and not _is_id_like(str(col))
        and str(col).lower() not in grouping_numerics
    ]


def _categorical_columns(df: pd.DataFrame) -> list[str]:
    numeric_measures = set(_numeric_columns(df))
    result: list[str] = []
    for col in df.columns:
        series = df[col]
        name = str(col)
        if name in numeric_measures:
            continue
        if _is_numeric(series):
            if 1 < series.nunique(dropna=True) <= 12 and not _is_id_like(name):
                result.append(name)
        elif not pd.api.types.is_datetime64_any_dtype(series):
            if 1 < series.nunique(dropna=True) <= _MAX_CATEGORIES:
                result.append(name)
    return result


def _unique(df: pd.DataFrame, col: str) -> int:
    return int(df[col].nunique(dropna=True))


def _pick_category(
    df: pd.DataFrame,
    *,
    exclude: Iterable[str] = (),
    max_unique: int = _MAX_CATEGORIES,
) -> str | None:
    excluded = set(exclude)
    candidates = [
        col
        for col in _categorical_columns(df)
        if col not in excluded and 1 < _unique(df, col) <= max_unique
    ]
    if not candidates:
        return None

    def score(col: str) -> tuple[int, int, int]:
        name = col.lower()
        text_bonus = 0 if pd.api.types.is_numeric_dtype(df[col]) else 1
        id_penalty = -1 if _is_id_like(name) else 0
        semantic_bonus = 1 if any(
            token in name
            for token in ("name", "department", "course", "faculty", "status", "semester")
        ) else 0
        return (text_bonus + id_penalty + semantic_bonus, -abs(_unique(df, col) - 5), -len(name))

    return sorted(candidates, key=score, reverse=True)[0]


def _pick_color(df: pd.DataFrame, *, exclude: Iterable[str]) -> str | None:
    excluded = set(exclude)
    candidates = [
        col
        for col in _categorical_columns(df)
        if col not in excluded and 2 <= _unique(df, col) <= _MAX_COLOR_GROUPS
    ]
    if not candidates:
        return None
    return sorted(
        candidates,
        key=lambda col: (
            1 if any(t in col.lower() for t in ("status", "department", "course", "type")) else 0,
            -_unique(df, col),
        ),
        reverse=True,
    )[0]


def _title(question: str) -> str:
    text = " ".join(str(question).split())
    if len(text) > 95:
        text = text[:92].rstrip() + "…"
    return f"Live result · {text}" if text else "Live SQL result"


def _has(question: str, words: Iterable[str]) -> bool:
    lowered = str(question).lower()
    return any(word in lowered for word in words)


def choose_chart(df: pd.DataFrame, question: str) -> dict[str, Any]:
    """Return a chart spec derived only from the result columns and values."""

    base: dict[str, Any] = {"title": _title(question), "reason": ""}
    if df is None or df.empty or len(df.columns) == 0:
        return {
            **base,
            "type": "table",
            "reason": "No rows were returned, so there is nothing to chart.",
        }
    if len(df.columns) > 8:
        return {
            **base,
            "type": "table",
            "reason": "The result has many columns; a table is the clearest view.",
        }

    numeric = _numeric_columns(df)
    categorical = _categorical_columns(df)
    row_count = len(df)

    # One categorical column, no numeric: count rows by category.
    if not numeric and len(categorical) == 1:
        return {
            **base,
            "type": "count_bar",
            "x": categorical[0],
            "orientation": "h" if _unique(df, categorical[0]) > 8 else "v",
            "reason": "One category column; the chart counts live result rows per category.",
        }

    # One numeric column: histogram for distributions, table for tiny results.
    if len(numeric) == 1 and not categorical:
        if row_count >= 5:
            return {
                **base,
                "type": "histogram",
                "x": numeric[0],
                "nbins": min(30, max(6, row_count // 8)),
                "reason": "A single numeric measure is shown as a distribution.",
            }
        return {
            **base,
            "type": "table",
            "reason": "Too few rows for a meaningful distribution.",
        }

    # Two numeric columns: relationship/scatter.
    if len(numeric) >= 2:
        x, y = numeric[0], numeric[1]
        color = _pick_color(df, exclude=(x, y))
        if row_count >= 5 and _has(
            question, ("correlation", "relationship", "vs", "versus", "compare", "scatter")
        ):
            return {
                **base,
                "type": "scatter",
                "x": x,
                "y": y,
                "color": color,
                "reason": "Two numeric measures; a scatter plot shows their relationship.",
            }
        if len(categorical) == 1 and _unique(df, categorical[0]) <= 12:
            return {
                **base,
                "type": "multi_bar",
                "x": categorical[0],
                "ys": numeric[:3],
                "reason": "One category with several numeric measures; grouped bars compare them.",
            }
        if row_count >= 5:
            return {
                **base,
                "type": "scatter",
                "x": x,
                "y": y,
                "color": color,
                "reason": "Two numeric measures are best explored as a scatter plot.",
            }

    # Two categories + one numeric: stacked comparison when colour is small.
    if len(categorical) >= 2 and len(numeric) >= 1:
        x_candidate = _pick_category(df, max_unique=15)
        color = _pick_color(df, exclude=(x_candidate,) if x_candidate else ())
        if x_candidate and color and _unique(df, color) <= 5:
            return {
                **base,
                "type": "stacked_bar",
                "x": x_candidate,
                "y": numeric[0],
                "color": color,
                "reason": "Two categories plus a measure; a stacked bar shows composition.",
            }
        if x_candidate:
            return {
                **base,
                "type": "bar",
                "x": x_candidate,
                "y": numeric[0],
                "orientation": "h" if _unique(df, x_candidate) > 8 else "v",
                "reason": "A category and a numeric measure are compared as bars.",
            }

    # One category + one numeric: ranking/comparison.
    if len(numeric) == 1 and len(categorical) == 1:
        category = _pick_category(df)
        if category is None:
            return {
                **base,
                "type": "table",
                "reason": "No suitable category column for a chart.",
            }
        unique = _unique(df, category)
        y = numeric[0]
        if (
            unique <= 5
            and _has(question, ("share", "distribution", "percentage", "proportion"))
            and any(token in y.lower() for token in ("count", "student", "total", "n"))
        ):
            return {
                **base,
                "type": "pie",
                "names": category,
                "values": y,
                "reason": "A small number of parts with a share-oriented question.",
            }
        return {
            **base,
            "type": "bar",
            "x": category,
            "y": y,
            "orientation": "h" if unique > 8 else "v",
            "reason": "One category and one numeric measure; a bar chart compares them.",
        }

    if len(categorical) == 1 and row_count <= 20:
        return {
            **base,
            "type": "table",
            "reason": "The result is more informative as a table.",
        }

    return {
        **base,
        "type": "table",
        "reason": "The result shape does not support a reliable chart; showing the records.",
    }
