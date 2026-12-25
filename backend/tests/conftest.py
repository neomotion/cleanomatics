import asyncio

import pytest
from fastapi.testclient import TestClient

from app.assistant.agent import handle_chat
from app.main import create_app
from app.schemas import TaskQuery
from app.services import task_service


@pytest.fixture(autouse=True)
def clean_start(monkeypatch):
    """Every test starts with the sample tasks and no settings from the developer's machine."""
    for name in ("ANTHROPIC_API_KEY", "LLM_MODEL", "FORCE_TOOL_FAILURE", "RELEVANCE_THRESHOLD", "CORS_ORIGIN"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("LLM_PROVIDER", "offline")
    task_service.reset_tasks()


@pytest.fixture
def client():
    with TestClient(create_app()) as test_client:
        yield test_client


@pytest.fixture
def anyio_backend():
    return "asyncio"


def chat(message="", **options):
    return asyncio.run(handle_chat(message=message, request_id="test", **options))


def find(**filters):
    return task_service.list_tasks(TaskQuery(**filters))["tasks"]


def codes(response):
    return [call.get("error", {}).get("code", "ok") for call in response["toolCalls"]]
