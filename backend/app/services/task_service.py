"""The only code that touches task data. The REST routes and the assistant's tools both call it.

Every caller runs on the single asyncio event loop and nothing here awaits, so each function is atomic
and the dict needs no lock.
"""

from datetime import UTC, date, datetime, timedelta
from typing import get_args

from app.errors import AppError
from app.schemas import Priority, TaskCreate, TaskQuery, TaskUpdate

_PRIORITIES = get_args(Priority)
_tasks: dict[int, dict] = {}
_next_id = 1


def list_tasks(query: TaskQuery) -> dict:
    search = (query.q or "").lower()
    matches = [
        task
        for task in _tasks.values()
        if (not query.status or task["status"] == query.status)
        and (not query.priority or task["priority"] == query.priority)
        and search in f"{task['title']}\n{task['description']}".lower()
        # ISO dates compare correctly as plain strings.
        and (not query.dueBefore or (task["dueDate"] and task["dueDate"] < query.dueBefore))
    ]
    matches = _sort(matches, query.sort, descending=query.order == "desc")
    shown, page = matches, 1
    if query.limit:
        page = query.page
        start = (page - 1) * query.limit
        shown = matches[start : start + query.limit]
    return {"tasks": [dict(task) for task in shown], "total": len(matches), "page": page, "limit": query.limit}


def get_task(task_id: int) -> dict:
    return dict(_find(task_id))


def create_task(data: TaskCreate, created_by: str = "user") -> dict:
    global _next_id
    now = _timestamp()
    task = {"id": _next_id, **data.model_dump(), "createdAt": now, "updatedAt": now, "createdBy": created_by}
    _tasks[_next_id] = task
    _next_id += 1  # never reused, so an old reference cannot reach a different task
    return dict(task)


def update_task(task_id: int, data: TaskUpdate) -> dict:
    task = _find(task_id)
    task.update(data.model_dump(exclude_unset=True), updatedAt=_timestamp())
    return dict(task)


def delete_task(task_id: int) -> dict:
    _find(task_id)
    return _tasks.pop(task_id)


def reset_tasks() -> None:
    """Replaces all data with the sample tasks. Used at startup and by tests."""
    global _next_id
    _tasks.clear()
    seeds = _seed_tasks()
    for number, seed in enumerate(seeds, start=1):
        created = _timestamp(hours_ago=(len(seeds) - number + 1) * 6)
        _tasks[number] = {"id": number, **seed, "createdAt": created, "updatedAt": created}
        _tasks[number]["createdBy"] = seed.get("createdBy", "user")
    _next_id = len(seeds) + 1


def _find(task_id: int) -> dict:
    if task_id not in _tasks:
        raise AppError(404, "NOT_FOUND", f"Task {task_id} was not found.")
    return _tasks[task_id]


def _sort(tasks: list[dict], field: str, descending: bool) -> list[dict]:
    def key(task: dict):
        value = _PRIORITIES.index(task["priority"]) if field == "priority" else task[field]
        return value, task["id"]

    with_value = [task for task in tasks if task[field] is not None]
    without = [task for task in tasks if task[field] is None]
    # Tasks without a due date go last in both directions.
    return sorted(with_value, key=key, reverse=descending) + sorted(
        without, key=lambda task: task["id"], reverse=descending
    )


def _timestamp(hours_ago: int = 0) -> str:
    moment = datetime.now(UTC) - timedelta(hours=hours_ago)
    return moment.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _seed_tasks() -> list[dict]:
    def seed(title, description, status, priority, due_in_days, **extra):
        due = None if due_in_days is None else (date.today() + timedelta(days=due_in_days)).isoformat()
        return {
            "title": title,
            "description": description,
            "status": status,
            "priority": priority,
            "dueDate": due,
            **extra,
        }

    return [
        seed(
            "Fix login button on mobile",
            "The button does not respond to taps on small screens. Reproduce on a 375px viewport first.",
            "in_progress",
            "high",
            1,
        ),
        seed(
            "Write login page tests",
            "Cover valid credentials, a wrong password and the locked account message.",
            "pending",
            "medium",
            4,
        ),
        seed(
            "Prepare the monthly client report",
            "Collect the numbers from each project lead and send the draft for review.",
            "pending",
            "high",
            -2,
        ),
        seed(
            "Update the onboarding guide",
            "Replace the old screenshots and add the new laptop setup steps.",
            "pending",
            "low",
            None,
        ),
        seed(
            "Back up the staging database",
            "Take a full snapshot before the schema migration starts.",
            "completed",
            "high",
            3,
        ),
        seed(
            "Review the vendor contract",
            "Check the renewal terms and the notice period with the finance team.",
            "in_progress",
            "medium",
            2,
        ),
        seed(
            "Plan the sprint retrospective",
            "Book a room and collect discussion topics from the team.",
            "pending",
            "low",
            9,
        ),
        seed(
            "Follow up on the payment gateway alerts",
            "Find out why timeouts increased overnight and share the cause with the team.",
            "pending",
            "high",
            0,
            createdBy="assistant",
        ),
    ]


reset_tasks()
