import json
import re

import pytest

VALID = {"title": "Send the invoice", "description": "Invoice 104 for March."}


def ids(response):
    return [task["id"] for task in response.json()["tasks"]]


def assert_error(response, status, code, field=None):
    error = response.json()["error"]
    assert (response.status_code, error["code"]) == (status, code)
    assert error["message"]
    assert isinstance(error["details"], list)
    if field:
        assert field in [detail["field"] for detail in error["details"]]


# ---------- list ----------


def test_list_returns_every_sample_task_newest_first(client):
    response = client.get("/api/tasks")
    assert response.status_code == 200
    assert ids(response) == [8, 7, 6, 5, 4, 3, 2, 1]
    body = response.json()
    assert (body["total"], body["page"], body["limit"]) == (8, 1, None)


def test_filters_combine(client):
    assert ids(client.get("/api/tasks?status=pending&priority=high")) == [8, 3]


def test_search_covers_title_and_description_without_case(client):
    assert ids(client.get("/api/tasks?q=LOGIN")) == [2, 1]
    assert ids(client.get("/api/tasks?q=renewal")) == [6]
    assert client.get("/api/tasks?q=nothing-here").json()["total"] == 0


def test_due_before_is_strict_and_skips_tasks_without_a_date(client):
    due = client.get("/api/tasks/1").json()["dueDate"]
    assert ids(client.get(f"/api/tasks?dueBefore={due}")) == [8, 3]
    assert client.get("/api/tasks?dueBefore=9999-12-31").json()["total"] == 7


def test_priority_sorts_by_rank_not_alphabetically(client):
    tasks = client.get("/api/tasks?sort=priority&order=desc").json()["tasks"]
    assert [task["priority"] for task in tasks] == ["high"] * 4 + ["medium"] * 2 + ["low"] * 2


def test_missing_due_dates_come_last_in_both_directions(client):
    assert ids(client.get("/api/tasks?sort=dueDate&order=asc")) == [3, 8, 1, 6, 5, 2, 7, 4]
    assert ids(client.get("/api/tasks?sort=dueDate&order=desc")) == [7, 2, 5, 6, 1, 8, 3, 4]


def test_pages_report_the_full_total(client):
    response = client.get("/api/tasks?page=2&limit=3")
    assert ids(response) == [5, 4, 3]
    body = response.json()
    assert (body["total"], body["page"], body["limit"]) == (8, 2, 3)
    assert ids(client.get("/api/tasks?page=9&limit=3")) == []


@pytest.mark.parametrize(
    ("query", "field"),
    [
        ("status=done", "status"),
        ("priority=urgent", "priority"),
        ("sort=title", "sort"),
        ("order=up", "order"),
        ("page=0", "page"),
        ("page=abc", "page"),
        ("page=1.0", "page"),
        ("limit=1.5", "limit"),
        ("limit=", "limit"),
        ("limit=101", "limit"),
        ("dueBefore=2026-02-30", "dueBefore"),
        ("colour=red", "colour"),
        ("status=pending&status=completed", "status"),
        (f"q={'x' * 201}", "q"),
    ],
)
def test_list_rejects_bad_filters(client, query, field):
    assert_error(client.get(f"/api/tasks?{query}"), 400, "VALIDATION_ERROR", field)


# ---------- get ----------


def test_get(client):
    assert client.get("/api/tasks/1").json()["title"] == "Fix login button on mobile"
    assert_error(client.get("/api/tasks/999"), 404, "NOT_FOUND")


@pytest.mark.parametrize("task_id", ["abc", "1.5", "1.0", "0", "-1", "+1", "1e2", "٣", "9" * 5000])
def test_get_rejects_bad_ids(client, task_id):
    response = client.get(f"/api/tasks/{task_id}")
    assert_error(response, 400, "VALIDATION_ERROR", "id")
    assert response.json()["error"]["message"] == "Task id must be a positive whole number."


# ---------- create ----------


def test_create_applies_defaults_and_trims(client):
    response = client.post("/api/tasks", json={**VALID, "title": "  Send the invoice "})
    assert response.status_code == 201
    body = response.json()
    assert re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z", body["createdAt"])
    stamps = {"createdAt": body["createdAt"], "updatedAt": body["createdAt"]}
    defaults = {"status": "pending", "priority": "medium", "dueDate": None, "createdBy": "user"}
    assert body == {"id": 9, **VALID, **defaults, **stamps}
    assert client.get("/api/tasks/9").json() == body


def test_create_accepts_every_field_including_a_leap_day(client):
    data = {**VALID, "status": "in_progress", "priority": "high", "dueDate": "2028-02-29"}
    response = client.post("/api/tasks", json=data)
    assert response.status_code == 201
    assert response.json().items() >= data.items()


@pytest.mark.parametrize(
    ("data", "field", "message"),
    [
        ({"description": "x"}, "title", "Title is required."),
        ({**VALID, "title": "   "}, "title", "Title is required."),
        ({**VALID, "title": "x" * 121}, "title", "Title must be at most 120 characters."),
        ({**VALID, "title": 5}, "title", "Title must be text."),
        ({"title": "x"}, "description", "Description is required."),
        ({**VALID, "description": "x" * 2001}, "description", "Description must be at most 2000 characters."),
        ({**VALID, "status": "done"}, "status", "Status must be one of: pending, in_progress, completed."),
        ({**VALID, "priority": "urgent"}, "priority", "Priority must be one of: low, medium, high."),
        ({**VALID, "dueDate": "2026-02-30"}, "dueDate", "Due date must be a real calendar date in YYYY-MM-DD format."),
        ({**VALID, "dueDate": "2027-02-29"}, "dueDate", "Due date must be a real calendar date in YYYY-MM-DD format."),
        ({**VALID, "dueDate": "30/01/2026"}, "dueDate", "Due date must be a real calendar date in YYYY-MM-DD format."),
        ({**VALID, "dueDate": "20260130"}, "dueDate", "Due date must be a real calendar date in YYYY-MM-DD format."),
        ({**VALID, "owner": "me"}, "owner", 'Unknown field "owner".'),
        ({**VALID, "createdBy": "assistant"}, "createdBy", 'Unknown field "createdBy".'),
        ([], "", "The request must be a JSON object."),
    ],
)
def test_create_rejects_bad_input(client, data, field, message):
    response = client.post("/api/tasks", json=data)
    assert_error(response, 400, "VALIDATION_ERROR", field)
    assert response.json()["error"]["details"] == [{"field": field, "message": message}]
    assert client.get("/api/tasks").json()["total"] == 8


def test_create_lists_every_problem_at_once(client):
    details = client.post("/api/tasks", json={"priority": "urgent"}).json()["error"]["details"]
    assert {item["field"] for item in details} == {"title", "description", "priority"}


def test_create_without_a_readable_body(client):
    assert_error(client.post("/api/tasks"), 400, "VALIDATION_ERROR")
    as_json = {"Content-Type": "application/json"}
    assert_error(client.post("/api/tasks", content='{"title": ', headers=as_json), 400, "INVALID_JSON")
    assert_error(client.post("/api/tasks", json={"title": "x" * 200_000}), 413, "PAYLOAD_TOO_LARGE")


# ---------- update ----------


def test_update_changes_only_the_given_fields(client):
    original = client.get("/api/tasks/1").json()
    response = client.put("/api/tasks/1", json={"title": "New title"})
    assert response.status_code == 200
    body = response.json()
    assert body == {**original, "title": "New title", "updatedAt": body["updatedAt"]}
    assert body["updatedAt"] > original["updatedAt"]


def test_update_null_clears_the_due_date(client):
    assert client.put("/api/tasks/1", json={"dueDate": None}).json()["dueDate"] is None


@pytest.mark.parametrize(
    "data",
    [{}, {"id": 5}, {"title": " "}, {"title": None}, {"status": "done"}, {"dueDate": "2026-02-30"}, {"status": None}],
    ids=json.dumps,
)
def test_update_rejects_bad_input_and_keeps_the_task(client, data):
    original = client.get("/api/tasks/1").json()
    assert_error(client.put("/api/tasks/1", json=data), 400, "VALIDATION_ERROR")
    assert client.get("/api/tasks/1").json() == original


def test_update_bad_or_missing_id(client):
    assert_error(client.put("/api/tasks/abc", json={"title": "x"}), 400, "VALIDATION_ERROR")
    assert_error(client.put("/api/tasks/999", json={"title": "x"}), 404, "NOT_FOUND")


# ---------- delete ----------


def test_delete_returns_the_task_then_404_and_never_reuses_the_id(client):
    created = client.post("/api/tasks", json=VALID).json()
    deleted = client.delete(f"/api/tasks/{created['id']}")
    assert (deleted.status_code, deleted.json()) == (200, created)
    assert_error(client.delete(f"/api/tasks/{created['id']}"), 404, "NOT_FOUND")
    assert client.post("/api/tasks", json=VALID).json()["id"] == created["id"] + 1
    assert_error(client.delete("/api/tasks/1.5"), 400, "VALIDATION_ERROR")


# ---------- app ----------


def test_health_reports_the_assistant_mode_without_the_key(client, monkeypatch):
    monkeypatch.delenv("LLM_PROVIDER")
    assert client.get("/api/health").json() == {"status": "ok", "llm": "offline", "model": None}
    monkeypatch.setenv("ANTHROPIC_API_KEY", "test-value")
    assert client.get("/api/health").json() == {"status": "ok", "llm": "anthropic", "model": "claude-opus-5-6"}


def test_unknown_routes_and_methods_give_json_errors(client):
    assert_error(client.get("/api/nope"), 404, "NOT_FOUND")
    assert_error(client.patch("/api/tasks/1", json={}), 404, "NOT_FOUND")


def test_unexpected_errors_are_json_without_details_and_readable_by_the_browser(client, monkeypatch):
    monkeypatch.setattr("app.services.task_service.list_tasks", lambda query: 1 / 0)
    response = client.get("/api/tasks", headers={"Origin": "http://localhost:5173"})
    assert_error(response, 500, "INTERNAL_ERROR")
    assert "division" not in response.text
    assert response.headers["access-control-allow-origin"] == "http://localhost:5173"


def test_api_docs(client):
    assert "swagger-ui" in client.get("/api/docs").text
    spec = client.get("/api/openapi.json").json()
    assert {"/api/tasks", "/api/tasks/{id}", "/api/assistant/chat"} <= spec["paths"].keys()
    assert "422" not in json.dumps(spec["paths"]), "the documented errors are the ones the app sends"


def test_cors_allows_only_the_frontend(client):
    def preflight(origin):
        asked = {"Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "idempotency-key"}
        return client.options("/api/tasks", headers={"Origin": origin, **asked}).headers

    allowed = preflight("http://localhost:5173")
    assert allowed["access-control-allow-origin"] == "http://localhost:5173"
    assert "Idempotency-Key" in allowed["access-control-allow-headers"]
    assert "access-control-allow-origin" not in preflight("http://evil.example")
    headers = client.get("/api/tasks", headers={"Origin": "http://localhost:5173"}).headers
    assert "Idempotent-Replayed" in headers["access-control-expose-headers"]
