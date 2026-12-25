"""Makes a request with an Idempotency-Key run at most once."""

import asyncio
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Annotated

from fastapi import Header

from app.errors import AppError

TTL_SECONDS = 10 * 60
MAX_KEY_LENGTH = 200


@dataclass
class _Entry:
    fingerprint: str
    task: asyncio.Task | None = None
    expires_at: float = float("inf")


_entries: dict[tuple[str, str], _Entry] = {}


async def run(scope: str, key: str | None, fingerprint: str, work: Callable[[], Awaitable[dict]]) -> tuple[dict, bool]:
    """Returns (response body, whether it was replayed).

    The running task itself is stored, before any work starts. A duplicate that arrives while the first
    request is still running waits for that same result instead of running again.
    """
    if not key:
        return await work(), False

    now = time.time()
    for old in [entry_id for entry_id, entry in _entries.items() if entry.expires_at <= now]:
        del _entries[old]

    entry_id = (scope, key)
    entry = _entries.get(entry_id)
    replayed = entry is not None
    if entry is None:
        entry = _entries[entry_id] = _Entry(fingerprint)
        entry.task = asyncio.create_task(_execute(entry_id, entry, work))
    elif entry.fingerprint != fingerprint:
        raise AppError(
            409, "IDEMPOTENCY_KEY_REUSED", "This Idempotency-Key was already used with a different request body."
        )
    # shield: a client that disconnects must not cancel the work that other requests wait for.
    return await asyncio.shield(entry.task), replayed


async def _execute(entry_id: tuple[str, str], entry: _Entry, work: Callable[[], Awaitable[dict]]) -> dict:
    try:
        body = await work()
    except BaseException:
        del _entries[entry_id]  # a failed request must stay retryable with the same key
        raise
    entry.expires_at = time.time() + TTL_SECONDS
    return body


def read_key(
    idempotency_key: Annotated[
        str | None, Header(description="Same key + same body runs once; repeats get the stored response.")
    ] = None,
) -> str | None:
    """FastAPI dependency for the optional header."""
    key = (idempotency_key or "").strip()
    if len(key) > MAX_KEY_LENGTH:
        message = f"Idempotency-Key must be at most {MAX_KEY_LENGTH} characters."
        raise AppError(400, "VALIDATION_ERROR", message, [{"field": "Idempotency-Key", "message": message}])
    return key or None
