"""Deletions that wait for the user's confirmation."""

import time
from datetime import UTC, datetime
from uuid import uuid4

LIFETIME_SECONDS = 5 * 60
_pending: dict[str, tuple[dict, float]] = {}  # id -> (task, expiry time)


def _drop_expired() -> None:
    now = time.time()
    for action_id in [key for key, (_, expires_at) in _pending.items() if now >= expires_at]:
        del _pending[action_id]


def add(task: dict) -> dict:
    """Remembers one exact deletion until the user confirms it."""
    _drop_expired()
    action_id = str(uuid4())
    _pending[action_id] = (task, time.time() + LIFETIME_SECONDS)
    return describe(action_id)


def describe(action_id: str) -> dict:
    task, expires_at = _pending[action_id]
    expires = datetime.fromtimestamp(expires_at, UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    return {"pendingActionId": action_id, "action": "delete_task", "task": task, "expiresAt": expires}


def find(action_id: str) -> dict | None:
    """The stored task, or None when the id is unknown, already used or expired."""
    _drop_expired()
    return _pending[action_id][0] if action_id in _pending else None


def remove(action_id: str) -> None:
    _pending.pop(action_id, None)
