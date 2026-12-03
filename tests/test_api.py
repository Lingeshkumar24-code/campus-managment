"""HTTP/API contract tests for the FastAPI backend.

Run from the project root:

    python -m pytest tests/test_api.py -q

These tests use FastAPI's in-process TestClient, so they do not need a running
uvicorn server or a language-model key.  They assert the live dashboard payload
shape, filter validation, request validation, secret hygiene and static assets.
"""

from __future__ import annotations

import sys
from pathlib import Path

from fastapi.testclient import TestClient

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from server import app  # noqa: E402

client = TestClient(app)


def test_health() -> None:
    response = client.get("/api/health")
    assert response.status_code == 200
    assert response.json() == {"status": "ok"}


def test_status_is_live_and_hides_secrets() -> None:
    response = client.get("/api/status")
    assert response.status_code == 200
    payload = response.json()

    assert payload["database"]["read_only"] is True
    assert payload["database"]["rows"] > 0
    assert len(payload["database"]["tables"]) == 6
    assert payload["filters"]["departments"] == ["BCA", "BSc Data Science", "MCA"]
    assert payload["filters"]["semesters"] == [2, 4, 6]
    assert len(payload["rules"]) == 3

    raw = response.text
    assert "GROQ_API_KEY" not in raw
    assert "GOOGLE_API_KEY" not in raw
    assert "gsk_" not in raw
    assert "your_groq" not in raw


def test_dashboard_payload_is_live_and_complete() -> None:
    response = client.get("/api/dashboard")
    assert response.status_code == 200
    payload = response.json()

    assert len(payload["kpis"]) == 7
    assert len(payload["charts"]) == 7
    assert len(payload["sql"]) >= 7
    assert len(payload["definitions"]) >= 5
    assert payload["meta"]["tables"] == 6
    assert payload["meta"]["rows"] == 2759
    assert payload["filters"] == {"department": "All", "semester": "All"}

    for chart in payload["charts"].values():
        assert any(
            chart.get(key) for key in ("labels", "values", "series", "points")
        ), f"chart {chart.get('title')} has no live data"
        assert chart.get("title")


def test_dashboard_filters_requery() -> None:
    response = client.get("/api/dashboard", params={"department": "MCA", "semester": 4})
    assert response.status_code == 200
    payload = response.json()

    assert payload["filters"] == {"department": "MCA", "semester": 4}
    assert payload["kpis"][0]["value"] == 45
    assert any(
        "MCA" in (item.get("sql", "") + str(item.get("params", "")))
        for item in payload["sql"].values()
    )


def test_dashboard_rejects_unknown_filters() -> None:
    assert client.get("/api/dashboard", params={"department": "Nope"}).status_code == 400
    assert client.get("/api/dashboard", params={"semester": 99}).status_code == 400
    assert client.get("/api/dashboard", params={"semester": "abc"}).status_code == 400


def test_records_endpoint_is_read_only_and_complete() -> None:
    response = client.get("/api/records")
    assert response.status_code == 200
    payload = response.json()
    assert payload["read_only_db"] is True
    assert len(payload["students"]) == 250
    assert len(payload["courses"]) == 9
    assert len(payload["attendance"]) == 750
    assert len(payload["marks"]) == 750
    assert len(payload["fees"]) == 250


def test_query_request_validation() -> None:
    empty = client.post("/api/query", json={"question": "   "})
    assert empty.status_code == 400
    assert "empty" in empty.json()["detail"].lower()

    oversized = client.post("/api/query", json={"question": "x" * 5000})
    assert oversized.status_code == 422


def test_frontend_and_vendored_assets_are_served() -> None:
    index = client.get("/")
    assert index.status_code == 200
    assert "campusCanvas" in index.text
    assert "/static/vendor/three.module.js" in index.text
    assert "/static/vendor/echarts.min.js" in index.text
    assert "cdn." not in index.text and "unpkg" not in index.text and "jsdelivr" not in index.text

    app_js = client.get("/static/app.js")
    assert app_js.status_code == 200
    assert "initCampus" in app_js.text

    campus = client.get("/static/campus3d.js")
    assert campus.status_code == 200
    assert "THREE" in campus.text

    three = client.get("/static/vendor/three.module.js")
    assert three.status_code == 200
    assert len(three.content) > 100_000

    echarts = client.get("/static/vendor/echarts.min.js")
    assert echarts.status_code == 200
    assert len(echarts.content) > 100_000
