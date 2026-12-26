"""The tools the model can call. Task tools go through task_service, like the REST routes."""

import logging
from typing import Any, get_args

from pydantic import TypeAdapter, ValidationError

from app import config
from app.errors import AppError, validation_error
from app.schemas import PositiveInt, Priority, Status, TaskCreate, TaskQuery, TaskUpdate
from app.services import task_service

logger = logging.getLogger(__name__)

WRITE_TOOLS = {"create_task", "update_task", "delete_task"}
LIST_LIMIT = 50


def _object(properties: dict, required: tuple = ()) -> dict:
    return {"type": "object", "properties": properties, "required": list(required), "additionalProperties": False}


_ID = {"type": "integer", "description": "Task id, for example 3."}
_STATUS = {"type": "string", "enum": list(get_args(Status))}
_PRIORITY = {"type": "string", "enum": list(get_args(Priority))}
_FIELDS = {
    "title": {"type": "string", "description": "Short task title, 1 to 120 characters."},
    "description": {"type": "string", "description": "What the task is about, 1 to 2000 characters."},
    "status": _STATUS,
    "priority": _PRIORITY,
    "dueDate": {"type": ["string", "null"], "description": "Calendar date as YYYY-MM-DD, or null for no due date."},
}

TOOL_DEFINITIONS = [
    {
        "type": "function",
        "name": "search_knowledge_base",
        "description": "Search the task guides: priority, status, due dates, deletion, titles, descriptions, ownership, what the assistant can do. Call this before answering any question about a policy, rule, definition or recommendation. An empty result means the guides do not cover it.",
        "parameters": _object(
            {
                "query": {
                    "type": "string",
                    "description": "The user's question, in the user's own words. Complete it when it depends on earlier messages.",
                }
            },
            ("query",),
        ),
    },
    {
        "type": "function",
        "name": "list_tasks",
        "description": "List or search live tasks. Call this when the user asks which tasks exist or match something, or when they refer to a task without giving its id. All filters are optional and combine with AND. For overdue tasks set dueBefore to today and ignore completed ones.",
        "parameters": _object(
            {
                "status": _STATUS,
                "priority": _PRIORITY,
                "dueBefore": {"type": "string", "description": "Only tasks due strictly before this date, YYYY-MM-DD."},
                "q": {
                    "type": "string",
                    "description": "Text to find in the title or description. Use only words the user wrote.",
                },
            }
        ),
    },
    {
        "type": "function",
        "name": "get_task",
        "description": "Get one task by id. Call this when the user asks about a specific task id.",
        "parameters": _object({"id": _ID}, ("id",)),
    },
    {
        "type": "function",
        "name": "create_task",
        "description": "Create one task. Call this only when the user asks for a new task. If the user gave no details, the description restates their request and adds no new facts. Omitted fields default to priority medium, status pending, no due date.",
        "parameters": _object(_FIELDS, ("title", "description")),
    },
    {
        "type": "function",
        "name": "update_task",
        "description": "Change fields of one existing task. Call this only when the user asks for the change. The id must come from the user or from a search that found exactly one task. If several tasks match, use ask_user instead.",
        "parameters": _object(
            {"id": _ID, "fields": {**_object(_FIELDS), "description": "Only the fields to change, at least one."}},
            ("id", "fields"),
        ),
    },
    {
        "type": "function",
        "name": "delete_task",
        "description": "Ask to delete one task. This does NOT delete it: the app shows the task and waits for the user to confirm. Never say that it has been deleted. The id rules are the same as for update_task.",
        "parameters": _object({"id": _ID}, ("id",)),
    },
    {
        "type": "function",
        "name": "ask_user",
        "description": "Ask the user one short question and stop. Call this when a request is unclear, when a task id is missing, when several tasks match, or to reply to a greeting by asking what they need.",
        "parameters": _object({"question": {"type": "string"}}, ("question",)),
    },
]
_ARGUMENTS = {tool["name"]: tool["parameters"]["properties"] for tool in TOOL_DEFINITIONS}


def _task_id(args: dict) -> int:
    try:
        return TypeAdapter(PositiveInt).validate_python(args.get("id"))
    except ValidationError:
        raise validation_error([{"loc": ("id",), "type": "id"}]) from None


def _list_tasks(args: dict) -> dict:
    order = {"sort": "dueDate", "order": "asc"} if args.get("dueBefore") else {}
    found = task_service.list_tasks(TaskQuery.model_validate({**args, **order, "limit": LIST_LIMIT}))
    return {"tasks": found["tasks"], "total": found["total"]}


_HANDLERS = {
    "list_tasks": _list_tasks,
    "get_task": lambda args: task_service.get_task(_task_id(args)),
    "create_task": lambda args: task_service.create_task(TaskCreate.model_validate(args), "assistant"),
    "update_task": lambda args: task_service.update_task(_task_id(args), TaskUpdate.model_validate(args.get("fields"))),
    "delete_task": lambda args: task_service.delete_task(_task_id(args)),
}
TASK_TOOLS = set(_HANDLERS)


def fail(code: str, message: str) -> dict:
    return {"error": {"code": code, "message": message}}


def run_tool(name: str, args: dict[str, Any]) -> dict:
    """Runs a task tool. Always returns {"result"} or {"error": {"code", "message"}}, never raises."""
    if config.force_tool_failure():
        return fail("TOOL_FAILURE", "The task tool is not working right now, so nothing was read or changed.")
    unknown = [key for key in args if key not in _ARGUMENTS[name]]
    if unknown:
        return fail("VALIDATION_ERROR", f"Unknown argument: {', '.join(unknown)}")
    try:
        return {"result": _HANDLERS[name](args)}
    except ValidationError as error:
        return fail("VALIDATION_ERROR", validation_error(error.errors()).message)
    except AppError as error:
        return fail(error.code, error.message)
    except Exception:
        logger.exception("Tool %s failed", name)
        return fail("INTERNAL_ERROR", "The task tool failed unexpectedly.")
