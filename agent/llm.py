"""LLM provider abstraction with safe JSON handling.

Supported providers: Groq (default) and Google Gemini.  Provider selection is
driven by ``LLM_PROVIDER``; keys are read from ``.env`` and are never logged or
returned to the browser.
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from typing import Any

from langchain_core.messages import AIMessage, HumanMessage, SystemMessage

from agent.config import get_secret

DEFAULT_MODELS = {
    "groq": "openai/gpt-oss-120b",
    "gemini": "gemini-2.0-flash",
    "google": "gemini-2.0-flash",
}


@dataclass
class LLMStatus:
    provider: str
    model: str
    ready: bool
    reason: str = ""
    setup_hint: str = ""

    @property
    def label(self) -> str:
        return f"{self.provider} · {self.model}"


def _safe_error(exc: Exception) -> str:
    message = str(exc)
    for name in ("GROQ_API_KEY", "GOOGLE_API_KEY", "GEMINI_API_KEY"):
        secret = get_secret(name)
        if secret:
            message = message.replace(secret, "***")
    return message.strip()[:600]


def _content_to_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for item in content:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, dict):
                parts.append(
                    str(item.get("text") or item.get("content") or "")
                )
        return "".join(parts)
    return str(content or "")


def extract_json(text: str) -> dict[str, Any] | None:
    """Extract the first JSON object from a model response."""

    if not text:
        return None
    cleaned = text.strip()
    if cleaned.startswith("```"):
        cleaned = cleaned.strip("`")
        if cleaned.lower().startswith("json"):
            cleaned = cleaned[4:]

    start = cleaned.find("{")
    if start == -1:
        return None

    # Find the matching closing brace while respecting JSON strings.
    depth = 0
    in_string = False
    escape = False
    end = -1
    for index in range(start, len(cleaned)):
        char = cleaned[index]
        if in_string:
            if escape:
                escape = False
            elif char == "\\":
                escape = True
            elif char == '"':
                in_string = False
            continue
        if char == '"':
            in_string = True
        elif char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth == 0:
                end = index + 1
                break

    candidate = cleaned[start:end] if end != -1 else cleaned[start:]
    try:
        parsed = json.loads(candidate)
        return parsed if isinstance(parsed, dict) else None
    except json.JSONDecodeError:
        pass

    try:  # tolerant repair for common small-model JSON mistakes
        from json_repair import repair_json

        repaired = repair_json(candidate)
        parsed = json.loads(repaired)
        return parsed if isinstance(parsed, dict) else None
    except Exception:
        return None


def get_llm(
    provider: str | None = None, model: str | None = None
) -> tuple[Any | None, LLMStatus]:
    """Build a chat model and report readiness without exposing secrets."""

    selected = (provider or os.getenv("LLM_PROVIDER", "groq")).strip().lower()
    if selected == "google":
        selected = "gemini"

    default_model = DEFAULT_MODELS.get(selected, "")
    model_name = (
        model
        or os.getenv("LLM_MODEL")
        or os.getenv(f"{selected.upper()}_MODEL")
        or default_model
    )
    model_name = str(model_name).strip()

    if selected not in {"groq", "gemini"}:
        return None, LLMStatus(
            selected or "unknown",
            model_name or "unknown",
            False,
            f"Unsupported LLM_PROVIDER '{selected}'.",
            "Use LLM_PROVIDER=groq or gemini in your .env file.",
        )

    if selected == "groq":
        key = get_secret("GROQ_API_KEY")
        if not key:
            return None, LLMStatus(
                selected,
                model_name,
                False,
                "GROQ_API_KEY is not configured.",
                "Copy `.env.example` to `.env`, set `GROQ_API_KEY=your_key`, and "
                "restart the server.",
            )
        try:
            from langchain_groq import ChatGroq

            primary = ChatGroq(
                model=model_name,
                temperature=0,
                max_tokens=2048,
                api_key=key,
                request_timeout=90,
            )
            fallback_name = str(
                os.getenv("GROQ_FALLBACK_MODEL", "")
            ).strip()
            if fallback_name and fallback_name != model_name:
                fallback = ChatGroq(
                    model=fallback_name,
                    temperature=0,
                    max_tokens=2048,
                    api_key=key,
                    request_timeout=90,
                )
                llm = primary.with_fallbacks([fallback])
            else:
                llm = primary
            return llm, LLMStatus(selected, model_name, True)
        except Exception as exc:
            return None, LLMStatus(
                selected,
                model_name,
                False,
                _safe_error(exc),
                "Check that `langchain-groq` is installed and GROQ_MODEL is valid.",
            )

    key = get_secret("GOOGLE_API_KEY") or get_secret("GEMINI_API_KEY")
    if not key:
        return None, LLMStatus(
            selected,
            model_name,
            False,
            "GOOGLE_API_KEY / GEMINI_API_KEY is not configured.",
            "Copy `.env.example` to `.env`, set `GOOGLE_API_KEY=your_key`, and "
            "restart the server.",
        )
    try:
        from langchain_google_genai import ChatGoogleGenerativeAI

        llm = ChatGoogleGenerativeAI(
            model=model_name,
            temperature=0,
            max_output_tokens=2048,
            google_api_key=key,
            timeout=90,
        )
        return llm, LLMStatus(selected, model_name, True)
    except Exception as exc:
        return None, LLMStatus(
            selected,
            model_name,
            False,
            _safe_error(exc),
            "Check that `langchain-google-genai` is installed and GEMINI_MODEL is valid.",
        )


def invoke_json(
    llm: Any,
    system: str,
    user: str,
    *,
    attempts: int = 2,
) -> tuple[dict[str, Any] | None, str | None]:
    """Invoke a model and parse one JSON object, retrying once on bad output."""

    if llm is None:
        return None, "No LLM is configured."

    messages: list[Any] = [
        SystemMessage(content=system),
        HumanMessage(content=user),
    ]
    last_error = ""
    for attempt in range(max(1, attempts)):
        try:
            response = llm.invoke(messages)
            text = _content_to_text(getattr(response, "content", response))
            parsed = extract_json(text)
            if parsed is not None:
                return parsed, None
            last_error = "The model did not return a valid JSON object."
            messages.append(AIMessage(content=text[:4000]))
            messages.append(
                HumanMessage(
                    content=(
                        "Your previous response was not valid JSON. Return exactly "
                        "one JSON object and nothing else. Escape newlines inside "
                        "SQL strings as \\n."
                    )
                )
            )
        except Exception as exc:
            last_error = _safe_error(exc)
            if attempt + 1 < attempts:
                messages.append(
                    HumanMessage(
                        content="The previous call failed. Return the requested "
                        "JSON object only."
                    )
                )
    return None, last_error
