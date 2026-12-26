"""The shape of the LangGraph graph, and the promises that depend on how it runs."""

import threading

import pytest

from app.assistant import agent
from app.assistant.agent import GRAPH, MAX_LLM_CALLS
from app.services import task_service
from tests.conftest import chat, find
from tests.test_assistant_guards import Script, read, say, use


def test_the_graph_has_exactly_these_paths():
    edges = {(edge.source, edge.target) for edge in GRAPH.get_graph().edges}
    assert edges == {
        ("__start__", "recall"),
        ("recall", "model"),
        ("recall", "confirm"),
        ("model", "tools"),
        ("model", "answer"),
        ("model", "fallback"),
        ("tools", "model"),
        ("tools", "answer"),
        ("tools", "fallback"),
        ("fallback", "model"),
        ("fallback", "answer"),
        ("answer", "remember"),
        ("confirm", "remember"),
        ("remember", "__end__"),
    }


def test_tools_run_on_the_event_loop_thread(monkeypatch):
    """The task dict has no lock, so a tool must never run in a worker thread."""
    threads = []
    original = task_service.create_task

    def create_task(*args):
        threads.append(threading.current_thread())
        return original(*args)

    monkeypatch.setattr(task_service, "create_task", create_task)
    create = use(("create_task", {"title": "Call the bank", "description": "Call the bank"}))
    chat("Create a task to call the bank", llm=Script(create, say("Created task 9.")))
    assert threads == [threading.current_thread()]


def test_a_model_that_never_answers_stops_at_the_limit():
    llm = Script(*[read(3)] * (MAX_LLM_CALLS + 1))
    response = chat("Show task 3", llm=llm)
    assert len(llm.requests) == MAX_LLM_CALLS
    assert response["mode"] == "llm"
    assert "Prepare the monthly client report" in response["answer"]


def test_a_failure_on_the_last_call_still_reaches_the_fallback():
    def fail():
        raise RuntimeError("model is down")

    response = chat("Show task 3", llm=Script(*[read(3)] * (MAX_LLM_CALLS - 1), fail))
    assert response["mode"] == "fallback"
    assert "Prepare the monthly client report" in response["answer"]
    assert len(response["toolCalls"]) == 1, "the first attempt is not mixed in"


def test_a_tool_that_crashes_after_a_change_reports_the_change_once(monkeypatch):
    def crash(*args):
        raise RuntimeError("bug")

    monkeypatch.setattr(agent, "_search_guides", crash)
    calls = use(
        ("create_task", {"title": "Call the bank", "description": "Call the bank"}),
        ("search_knowledge_base", {"query": "priority"}),
    )
    response = chat("Create a task to call the bank", llm=Script(calls))
    assert response["mode"] == "fallback"
    assert 'Created task 9: "Call the bank"' in response["answer"]
    assert len(find(q="call the bank")) == 1


def test_a_broken_fallback_ends_with_an_error_instead_of_looping(monkeypatch):
    class Broken:
        mode = "offline"

        async def next(self, **_):
            raise RuntimeError("bug")

    monkeypatch.setattr(agent, "OfflinePlanner", Broken)
    with pytest.raises(RuntimeError, match="bug"):
        chat("Show task 3", llm=Broken())
