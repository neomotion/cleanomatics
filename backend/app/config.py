"""The only file that reads environment variables. Values are read on use, so tests can change them."""

import os


def _env(name: str) -> str:
    return os.environ.get(name, "").strip()


def _number(name: str, default: float) -> float:
    try:
        return float(_env(name))
    except ValueError:
        return default


def port() -> int:
    return int(_number("PORT", 4000))


def cors_origins() -> list[str]:
    origins = _env("CORS_ORIGIN") or "http://localhost:5173"
    return [origin.strip() for origin in origins.split(",") if origin.strip()]


def llm_provider() -> str:
    explicit = _env("LLM_PROVIDER").lower()
    if explicit in ("anthropic", "offline"):
        return explicit
    return "anthropic" if _env("ANTHROPIC_API_KEY") else "offline"


def llm_model() -> str:
    return _env("LLM_MODEL") or "claude-opus-5-6"


def llm_timeout() -> float:
    """Seconds allowed for one model call."""
    return _number("LLM_TIMEOUT_MS", 10_000) / 1000


def assistant_deadline() -> float:
    """Seconds allowed for all model work in one message."""
    return _number("ASSISTANT_DEADLINE_MS", 25_000) / 1000


def relevance_threshold() -> float:
    return _number("RELEVANCE_THRESHOLD", 0.35)


def force_tool_failure() -> bool:
    return _env("FORCE_TOOL_FAILURE").lower() == "true"
