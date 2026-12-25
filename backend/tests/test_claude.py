"""The Claude client against a local fake of the Messages API. No request leaves this machine."""

import json
import re
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from app.assistant import agent
from app.assistant.agent import handle_chat
from app.assistant.llm.claude import ClaudeLlm, LlmError
from tests.conftest import find

pytestmark = pytest.mark.anyio
HANG = "hang"


def message(content, stop_reason):
    return 200, {
        "id": "msg_1",
        "type": "message",
        "role": "assistant",
        "model": "claude-opus-5-6",
        "content": content,
        "stop_reason": stop_reason,
        "stop_sequence": None,
        "usage": {"input_tokens": 1, "output_tokens": 1},
    }


def text(value):
    return message([{"type": "text", "text": value}], "end_turn")


def tool_use(tool_id, name, args):
    return {"type": "tool_use", "id": tool_id, "name": name, "input": args}


def failure(status):
    return status, {"type": "error", "error": {"type": "api_error", "message": "fake failure"}}


class FakeApi(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self):
        super().__init__(("127.0.0.1", 0), FakeApiHandler)
        self.requests = []
        self.replies = []  # the last one repeats
        self.released = threading.Event()

    def client(self, **options):
        url = f"http://127.0.0.1:{self.server_port}"
        return ClaudeLlm(base_url=url, api_key="fake-key-for-local-server", **options)


class FakeApiHandler(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.requests.append((self.path, body))
        replies = self.server.replies
        reply = replies.pop(0) if len(replies) > 1 else replies[0]
        if reply == HANG:
            self.server.released.wait(10)
            return
        status, content = reply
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
    return await llm.next("S", [{"role": "user", "content": "hi"}], [])


async def fails_with(code, llm):
    with pytest.raises(LlmError) as caught:
        await ask(llm)
    assert caught.value.code == code


async def test_a_whole_turn_sends_the_right_requests(api):
    first = [
        {"type": "thinking", "thinking": "", "signature": "abc"},
        tool_use("toolu_1", "get_task", {"id": 3}),
        tool_use("toolu_2", "get_task", {"id": 9999}),
    ]
    api.replies = [message(first, "tool_use"), text("Task 3 exists.")]
    response = await handle_chat("Show task 3 and 9999", llm=api.client())
    assert response["mode"] == "llm"
    assert "9999 was not found" in response["answer"]

    (path, body), (_, second) = api.requests
    assert path.startswith("/v1/messages")
    assert body["model"] == "claude-opus-5-6"
    assert body["output_config"] == {"effort": "low"}
    assert not body.keys() & {"temperature", "tool_choice", "stream", "thinking"}
    assert len(body["tools"]) == 7
    assert all(tool["input_schema"]["additionalProperties"] is False for tool in body["tools"])
    assert not re.search(r"\b20\d\d\b", body["system"]), "the date is not in the system prompt"
    assert re.match(r"Today is \d{4}-\d\d-\d\d \(\w+day\)", body["messages"][0]["content"][0]["text"])

    # Thinking blocks go back unchanged, and all results are in one message.
    assert second["messages"][1] == {"role": "assistant", "content": first}
    results = second["messages"][2]["content"]
    assert [(block["tool_use_id"], block.get("is_error", False)) for block in results] == [
        ("toolu_1", False),
        ("toolu_2", True),
    ]


async def test_a_server_error_is_retried_once(api):
    api.replies = [failure(500), text("hello")]
    assert (await ask(api.client()))[0]["text"] == "hello"
    assert len(api.requests) == 2


async def test_after_one_retry_the_turn_falls_back_to_basic_search(api):
    api.replies = [failure(529)]
    response = await handle_chat("Show my high priority tasks", llm=api.client())
    assert len(api.requests) == 2
    assert response["mode"] == "fallback"
    assert response["toolCalls"][0]["name"] == "list_tasks"


@pytest.mark.parametrize("reason", ["refusal", "max_tokens", "schema_enforcement_failed", "pause_turn"])
async def test_tool_calls_in_a_reply_that_stopped_early_are_never_run(api, reason):
    api.replies = [
        message([tool_use("toolu_1", "create_task", {"title": "Call the bank", "description": "x"})], reason)
    ]
    await fails_with(f"LLM_{reason.upper()}", api.client())
    response = await handle_chat("Create a task to call the bank", llm=api.client())
    assert response["mode"] == "fallback"
    assert len(find()) == 8


async def test_a_timeout_is_not_retried_and_two_timeouts_open_the_circuit(api):
    llm = api.client(timeout=0.05)
    api.replies = [HANG]
    await fails_with("LLM_REQUEST_FAILED", llm)
    assert len(api.requests) == 1
    await fails_with("LLM_REQUEST_FAILED", llm)
    await fails_with("CIRCUIT_OPEN", llm)
    assert len(api.requests) == 2


async def test_a_long_retry_after_is_not_waited_for(api):
    started = time.perf_counter()
    api.replies = [failure(429), text("hello")]
    assert (await ask(api.client()))[0]["text"] == "hello"
    assert time.perf_counter() - started < 3


async def test_a_rejected_key_is_not_retried(api):
    api.replies = [failure(401)]
    await fails_with("LLM_REQUEST_FAILED", api.client())
    assert len(api.requests) == 1


async def test_a_missing_key_falls_back_instead_of_crashing(monkeypatch):
    monkeypatch.setenv("LLM_PROVIDER", "anthropic")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "")
    monkeypatch.setattr(agent, "_claude", None)
    response = await handle_chat("Show my high priority tasks")
    assert response["mode"] == "fallback"
    assert response["toolCalls"][0]["result"]["total"] == 4


@pytest.mark.parametrize("question", ["What is the default priority?", "Create a task to call the bank"])
async def test_a_refusal_is_not_described_as_an_outage(api, question):
    api.replies = [message([], "refusal")]
    answer = (await handle_chat(question, llm=api.client()))["answer"]
    assert "declined this request" in answer
    assert "unavailable" not in answer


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
    assert (await ask(llm))[0]["text"] == "back"
    assert (await ask(llm))[0]["text"] == "back"
