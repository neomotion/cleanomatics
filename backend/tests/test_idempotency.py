import asyncio
import json
import time
from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

import pytest

from app.services import idempotency

VALID = {"title": "Send the invoice", "description": "Invoice 104 for March."}
CHAT = {"message": "Show my high priority tasks"}
SSE = {"Accept": "text/event-stream"}


@pytest.fixture
def post(client):
    def send(path, body, key=None, headers=None):
        return client.post(path, json=body, headers={**({"Idempotency-Key": key} if key else {}), **(headers or {})})

    return send


@pytest.fixture
def key():
    return str(uuid4())


def count(client):
    return client.get("/api/tasks").json()["total"]


def replayed(response):
    return response.headers.get("idempotent-replayed")


def final_event(response):
    assert response.headers["content-type"].startswith("text/event-stream")
    *statuses, final = response.text.strip().split("\n\n")
    assert all(event.startswith("event: status\n") for event in statuses)
    assert final.startswith("event: final\ndata: ")
    return json.loads(final.removeprefix("event: final\ndata: "))


def test_a_repeat_gets_the_first_response_and_creates_one_task(client, post, key):
    first, second = post("/api/tasks", VALID, key), post("/api/tasks", VALID, key)
    assert (first.status_code, replayed(first)) == (201, None)
    assert (second.status_code, replayed(second)) == (201, "true")
    assert second.json() == first.json()
    assert count(client) == 9


def test_concurrent_repeats_create_one_task(client, post, key):
    with ThreadPoolExecutor(10) as pool:
        results = list(pool.map(lambda _: post("/api/tasks", VALID, key), range(10)))
    assert len({response.json()["id"] for response in results}) == 1
    assert [replayed(response) for response in results].count(None) == 1
    assert count(client) == 9


def test_409_when_the_key_is_reused_with_another_body(client, post, key):
    post("/api/tasks", VALID, key)
    response = post("/api/tasks", {**VALID, "title": "Other"}, key)
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "IDEMPOTENCY_KEY_REUSED"
    assert count(client) == 9


def test_a_failed_request_does_not_use_up_the_key(post, key):
    assert post("/api/tasks", {"title": ""}, key).status_code == 400
    retry = post("/api/tasks", VALID, key)
    assert (retry.status_code, replayed(retry)) == (201, None)


def test_without_a_key_or_with_different_keys_every_request_creates_a_task(client, post):
    for each in (None, None, str(uuid4()), str(uuid4())):
        post("/api/tasks", VALID, each)
    assert count(client) == 12


def test_key_length_limit(post, key):
    longest = key.ljust(200, "x")
    assert post("/api/tasks", VALID, longest).status_code == 201
    response = post("/api/tasks", VALID, longest + "x")
    assert response.status_code == 400
    assert response.json()["error"]["details"][0]["field"] == "Idempotency-Key"


def test_chat_replays_for_json_and_for_the_event_stream(post, key):
    first, second = post("/api/assistant/chat", CHAT, key), post("/api/assistant/chat", CHAT, key)
    assert (first.status_code, replayed(first), replayed(second)) == (200, None, "true")
    assert second.json() == first.json()
    stream = post("/api/assistant/chat", CHAT, key, SSE)
    assert replayed(stream) == "true"
    assert stream.text.count("event: ") == 1
    assert final_event(stream) == first.json()


def test_concurrent_streams_with_one_key_run_the_assistant_once(post, key):
    with ThreadPoolExecutor(3) as pool:
        streams = list(pool.map(lambda _: post("/api/assistant/chat", CHAT, key, SSE), range(3)))
    assert len({final_event(stream)["requestId"] for stream in streams}) == 1


def test_keys_are_separate_per_route(post, key):
    assert post("/api/tasks", VALID, key).status_code == 201
    response = post("/api/assistant/chat", CHAT, key)
    assert (response.status_code, replayed(response)) == (200, None)


def test_409_is_a_normal_http_error_also_for_the_event_stream(post, key):
    post("/api/assistant/chat", CHAT, key)
    response = post("/api/assistant/chat", {"message": "Something else"}, key, SSE)
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "IDEMPOTENCY_KEY_REUSED"


def test_chat_rejects_bad_bodies(post):
    for body in ({}, {"message": "   "}):
        response = post("/api/assistant/chat", body)
        assert response.status_code == 400
        assert response.json()["error"]["message"] == "Please type a message."
    bad_bodies = [
        {"message": 5},
        {"message": "x" * 2001},
        {"message": "hi", "confirm": "yes"},
        {"message": "hi", "extra": 1},
    ]
    for body in bad_bodies:
        assert post("/api/assistant/chat", body).status_code == 400


# ---------- the service itself ----------


async def ok():
    return {"body": "ok"}


@pytest.mark.anyio
async def test_a_repeat_waits_for_the_running_request_even_when_the_first_client_leaves():
    started, finish, calls = asyncio.Event(), asyncio.Event(), []

    async def slow():
        calls.append(1)
        started.set()
        await finish.wait()
        return {"body": "done"}

    first = asyncio.create_task(idempotency.run("test", "slow", "", slow))
    await started.wait()
    second = asyncio.create_task(idempotency.run("test", "slow", "", slow))
    await asyncio.sleep(0)
    first.cancel()
    finish.set()
    assert await second == ({"body": "done"}, True)
    assert len(calls) == 1


@pytest.mark.anyio
async def test_errors_are_not_stored():
    async def broken():
        raise RuntimeError("boom")

    with pytest.raises(RuntimeError, match="boom"):
        await idempotency.run("test", "throws", "", broken)
    assert await idempotency.run("test", "throws", "", ok) == ({"body": "ok"}, False)


@pytest.mark.anyio
async def test_stored_responses_expire_after_10_minutes(monkeypatch):
    now = time.time()
    monkeypatch.setattr(time, "time", lambda: now)
    await idempotency.run("test", "ttl", "", ok)
    now += 10 * 60 - 1
    assert (await idempotency.run("test", "ttl", "", ok))[1] is True
    now += 1
    assert (await idempotency.run("test", "ttl", "", ok))[1] is False
