"""Central configuration and business-rule constants for the agent.

All thresholds live here so the dashboard, agent prompts and answers use the
same definitions.  Nothing in this module contains database content or secrets.
"""

from __future__ import annotations

import os
from pathlib import Path

from dotenv import load_dotenv

PROJECT_ROOT = Path(__file__).resolve().parent.parent
load_dotenv(PROJECT_ROOT / ".env")


def _env_int(name: str, default: int) -> int:
    try:
        return int(os.getenv(name, str(default)))
    except (TypeError, ValueError):
        return default


def _env_float(name: str, default: float) -> float:
    try:
        return float(os.getenv(name, str(default)))
    except (TypeError, ValueError):
        return default


# ---------------------------------------------------------------------------
# Paths and execution limits
# ---------------------------------------------------------------------------
DB_FILENAME = "university_intelligence.db"
DB_PATH = Path(os.getenv("DB_PATH", str(PROJECT_ROOT / DB_FILENAME))).expanduser()
if not DB_PATH.is_absolute():
    DB_PATH = (PROJECT_ROOT / DB_PATH).resolve()

MAX_ROWS = _env_int("MAX_ROWS", 500)
MAX_RETRIES = _env_int("MAX_RETRIES", 3)
QUERY_TIMEOUT_SECONDS = _env_float("QUERY_TIMEOUT_SECONDS", 8.0)
MAX_SQL_LENGTH = _env_int("MAX_SQL_LENGTH", 20_000)

# ---------------------------------------------------------------------------
# Business rules / assumptions (single source of truth)
# ---------------------------------------------------------------------------
ATTENDANCE_THRESHOLD = 75.0          # at-risk if any course attendance < 75%
PASS_MARK_TOTAL = 40.0               # at-risk if average (internal + exam) < 40
FEE_CLEAR_STATUS = "Paid"            # at-risk if fee status != "Paid"
INTERNAL_MAX = 30.0                  # observed internal marks appear to be /30
EXAM_MAX = 70.0                      # observed exam marks appear to be /70
TOTAL_MAX = 100.0                    # internal + exam assumed to be /100

AT_RISK_RULES: tuple[str, ...] = (
    f"Attendance below {ATTENDANCE_THRESHOLD:.0f}% in any course",
    f"Average total marks (internal + exam) below {PASS_MARK_TOTAL:.0f}",
    f"Fee status other than '{FEE_CLEAR_STATUS}'",
)

GLOBAL_ASSUMPTIONS: tuple[str, ...] = (
    "Total marks are assumed to be internal_marks + exam_marks, scored out of 100 "
    f"(internal observed up to ~{INTERNAL_MAX:.0f}, exam observed up to ~{EXAM_MAX:.0f}).",
    "Attendance percentage = classes_attended * 100.0 / total_classes.",
    f"At-risk means any of: {AT_RISK_RULES[0].lower()}; {AT_RISK_RULES[1].lower()}; "
    f"{AT_RISK_RULES[2].lower()}.",
    "Outstanding fees = total_fees - amount_paid.",
    "All database access is read-only; the agent cannot change university records.",
)


def assumptions_markdown() -> str:
    """Return the standard assumptions block used in answers."""

    return "\n".join(f"- {item}" for item in GLOBAL_ASSUMPTIONS)


def get_secret(name: str) -> str | None:
    """Read a secret from the process environment (loaded from ``.env``).

    The value is never printed or logged and never leaves the server.
    """

    value = os.getenv(name)
    return value.strip() if value else None
