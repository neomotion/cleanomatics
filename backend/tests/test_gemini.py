"""The Gemini client against a local fake of the Interactions API. No request leaves this machine."""

import json
import re
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from app.assistant.agent import handle_chat
from app.assistant.llm.gemini import GeminiLlm, LlmError
from tests.conftest import find

pytestmark = pytest.mark.anyio
HANG = "hang"


def reply(steps, status):
    return 200, {
        "id": "int_1",
        "model": "gemini-3.5-flash-lite",
        "object": "interaction",
        "status": status,
        "steps": steps,
    }


def text(value):
    return reply([{"type": "model_output", "content": [{"type": "text", "text": value}]}], "completed")


def call(call_id, name, args):
    return {"type": "function_call", "id": call_id, "name": name, "arguments": args}


def failure(status):
    return status, {"error": {"code": status, "message": "fake failure"}}


class FakeApi(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self):
        super().__init__(("127.0.0.1", 0), FakeApiHandler)
        self.requests = []
        self.replies = []  # the last one repeats
        self.released = threading.Event()

    def client(self):
        url = f"http://127.0.0.1:{self.server_port}"
        return GeminiLlm("fake-key-for-local-server", base_url=url)


class FakeApiHandler(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.requests.append((self.path, body))
        replies = self.server.replies
        answer = replies.pop(0) if len(replies) > 1 else replies[0]
        if answer == HANG:
            self.server.released.wait(10)
            return
        status, content = answer
        data = json.dumps(content).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        if status == 429:
            self.send_header("Retry-After", "20")
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass


@pytest.fixture
def api():
    server = FakeApi()
    threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    yield server
    server.released.set()
    server.shutdown()
    server.server_close()


async def ask(llm):
    return await llm.next("S", [{"role": "user", "content": [{"type": "text", "text": "hi"}]}], [])


async def fails_with(code, llm):
    with pytest.raises(LlmError) as caught:
        await ask(llm)
    assert caught.value.code == code


async def test_a_whole_turn_sends_the_right_requests(api):
    steps = [
        {"type": "thought", "signature": "YWJj"},
        call("call_1", "get_task", {"id": 3}),
        call("call_2", "get_task", {"id": 9999}),
    ]
    api.replies = [reply(steps, "requires_action"), text("Task 3 exists.")]
    response = await handle_chat("Show task 3 and 9999", llm=api.client())
    assert response["mode"] == "llm"
    assert "9999 was not found" in response["answer"]

    (path, body), (_, second) = api.requests
    assert path == "/v1/interactions"
    assert body["model"] == "gemini-3.5-flash-lite"
    assert body["generation_config"] == {"thinking_level": "low", "max_output_tokens": 4096}
    assert body["store"] is False
    assert len(body["tools"]) == 7
    assert all(tool["parameters"]["additionalProperties"] is False for tool in body["tools"])
    assert not re.search(r"\b20\d\d\b", body["system_instruction"]), "the date is not in the system prompt"
    assert re.match(r"Today is \d{4}-\d\d-\d\d \(\w+day\)", body["input"][0]["content"][0]["text"])

    # The model's own steps go back unchanged, followed by every result.
    assert second["input"][1:4] == steps
    results = second["input"][4:]
    assert [(step["type"], step["call_id"], step["name"], step["is_error"]) for step in results] == [
        ("function_result", "call_1", "get_task", False),
        ("function_result", "call_2", "get_task", True),
    ]


async def test_a_server_error_is_retried_once(api):
    api.replies = [failure(500), text("hello")]
    assert (await ask(api.client()))[-1]["text"] == "hello"
    assert len(api.requests) == 2


async def test_after_one_retry_the_turn_falls_back_to_basic_search(api):
    api.replies = [failure(529)]
    response = await handle_chat("Show my high priority tasks", llm=api.client())
    assert len(api.requests) == 2
    assert response["mode"] == "fallback"
    assert response["toolCalls"][0]["name"] == "list_tasks"


@pytest.mark.parametrize("status", ["incomplete", "failed", "budget_exceeded", "in_progress"])
async def test_tool_calls_in_a_reply_that_stopped_early_are_never_run(api, status):
    api.replies = [reply([call("call_1", "create_task", {"title": "Call the bank", "description": "x"})], status)]
    await fails_with(f"LLM_{status.upper()}", api.client())
    response = await handle_chat("Create a task to call the bank", llm=api.client())
    assert response["mode"] == "fallback"
    assert len(find()) == 8


async def test_a_timeout_is_not_retried_and_two_timeouts_open_the_circuit(api, monkeypatch):
    monkeypatch.setenv("LLM_TIMEOUT_MS", "100")
    llm = api.client()
    api.replies = [HANG]
    await fails_with("LLM_REQUEST_FAILED", llm)
    assert len(api.requests) == 1
    await fails_with("LLM_REQUEST_FAILED", llm)
    await fails_with("CIRCUIT_OPEN", llm)
    assert len(api.requests) == 2


@pytest.mark.parametrize(("status", "code"), [(401, "LLM_REQUEST_FAILED"), (429, "LLM_RATE_LIMITED")])
async def test_a_rejected_key_or_a_rate_limit_is_not_retried(api, status, code):
    api.replies = [failure(status), text("too late")]
    await fails_with(code, api.client())
    assert len(api.requests) == 1


async def test_without_a_key_the_offline_planner_answers(monkeypatch):
    monkeypatch.setenv("LLM_PROVIDER", "gemini")
    response = await handle_chat("Show my high priority tasks")
    assert response["mode"] == "offline"
    assert response["toolCalls"][0]["result"]["total"] == 4


@pytest.mark.parametrize(
    ("answer", "expected"),
    [(reply([], "failed"), "could not answer this request"), (failure(429), "has reached its usage limit")],
)
async def test_the_user_is_told_what_went_wrong(api, answer, expected):
    api.replies = [answer]
    for question in ("What is the default priority?", "Create a task to call the bank"):
        text = (await handle_chat(question, llm=api.client()))["answer"]
        assert expected in text
        assert "unavailable" not in text


async def test_the_turn_deadline_cancels_a_slow_request(api, monkeypatch):
    monkeypatch.setenv("ASSISTANT_DEADLINE_MS", "200")
    api.replies = [HANG]
    started = time.perf_counter()
    response = await handle_chat("Show task 3", llm=api.client())
    assert response["mode"] == "fallback"
    assert time.perf_counter() - started < 3
    assert len(api.requests) == 1


async def test_the_circuit_opens_after_3_failures_then_a_trial_call_closes_it(api, monkeypatch):
    llm = api.client()
    api.replies = [failure(500)]
    for _ in range(3):
        await fails_with("LLM_REQUEST_FAILED", llm)
    await fails_with("CIRCUIT_OPEN", llm)
    assert len(api.requests) == 6, "each call was retried once, and nothing was sent while open"

    later = time.time() + 30.1
    monkeypatch.setattr(time, "time", lambda: later)
    api.replies = [text("back")]
    assert (await ask(llm))[-1]["text"] == "back"
    assert (await ask(llm))[-1]["text"] == "back"
