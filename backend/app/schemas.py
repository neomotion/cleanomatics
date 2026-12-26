"""Request and response shapes. The REST routes and the assistant's tools validate with the same models.

Field names are camelCase because they are the JSON names the frontend uses.
"""

import re
from datetime import date
from typing import Annotated, Any, Literal, get_args

from pydantic import (
    AfterValidator,
    BaseModel,
    BeforeValidator,
    ConfigDict,
    Field,
    StrictBool,
    StringConstraints,
    model_validator,
)

Status = Literal["pending", "in_progress", "completed"]
Priority = Literal["low", "medium", "high"]  # lowest first, used for sorting
SortField = Literal["createdAt", "priority", "dueDate"]
Order = Literal["asc", "desc"]


def _check_date(value: str) -> str:
    if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", value):
        raise ValueError
    date.fromisoformat(value)  # rejects impossible days such as 2026-02-30
    return value


DateText = Annotated[str, AfterValidator(_check_date), Field(examples=["2027-01-10"])]
Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]
Description = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=2000)]


def _plain_digits(value: Any) -> int:
    """Pydantic alone would also accept "1.0", "+1" and true."""
    if isinstance(value, str) and re.fullmatch("[0-9]{1,18}", value):
        return int(value)
    if type(value) is int:
        return value
    raise ValueError


PositiveInt = Annotated[int, BeforeValidator(_plain_digits), Field(gt=0)]


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


# ---------- requests ----------


class TaskCreate(StrictModel):
    title: Title
    description: Description
    status: Status = "pending"
    priority: Priority = "medium"
    dueDate: DateText | None = None


class TaskUpdate(StrictModel):
    # None only marks "not sent" here. Sending null is an error, except for dueDate, where it clears the date.
    title: Title = None
    description: Description = None
    status: Status = None
    priority: Priority = None
    dueDate: DateText | None = None

    @model_validator(mode="after")
    def _has_a_field(self):
        if not self.model_fields_set:
            raise ValueError("Provide at least one field to update.")
        return self


class TaskQuery(StrictModel):
    status: Status | None = None
    priority: Priority | None = None
    q: Annotated[str, StringConstraints(strip_whitespace=True, max_length=200)] | None = None
    dueBefore: DateText | None = None
    sort: SortField = "createdAt"
    order: Order = "desc"
    page: PositiveInt = 1
    limit: Annotated[PositiveInt, Field(le=100)] | None = None


class ChatRequest(StrictModel):
    message: Annotated[str, StringConstraints(strip_whitespace=True, max_length=2000)] = ""
    confirm: StrictBool = False
    pendingActionId: Annotated[str, StringConstraints(max_length=200)] | None = None
    # Messages with the same id share one memory. Without an id, the message stands alone.
    conversationId: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)] | None = None

    @model_validator(mode="after")
    def _has_content(self):
        if not self.message and not self.pendingActionId:
            raise ValueError("Please type a message.")
        return self


# ---------- responses ----------


class Task(BaseModel):
    id: int
    title: str
    description: str
    status: Status
    priority: Priority
    dueDate: str | None
    createdAt: str
    updatedAt: str
    createdBy: Literal["user", "assistant"]


class TaskList(BaseModel):
    tasks: list[Task]
    total: int
    page: int
    limit: int | None


class Evidence(BaseModel):
    docId: str
    title: str
    score: float
    snippet: str


class ToolError(BaseModel):
    code: str
    message: str


class ToolCall(BaseModel):
    name: str
    arguments: dict[str, Any]
    result: Any = None
    error: ToolError | None = None


class PendingAction(BaseModel):
    pendingActionId: str
    action: Literal["delete_task"]
    task: Task
    expiresAt: str


class Retrieval(BaseModel):
    query: str
    topScore: float
    threshold: float


class ChatResponse(BaseModel):
    answer: str
    route: Literal["kb", "tool", "both", "none"]
    evidence: list[Evidence]
    toolCalls: list[ToolCall]
    needsConfirmation: PendingAction | None
    tasksChanged: bool
    retrieval: Retrieval | None
    mode: Literal["llm", "offline", "fallback"]
    requestId: str


class ErrorDetail(BaseModel):
    field: str
    message: str


class ErrorInfo(BaseModel):
    code: str
    message: str
    details: list[ErrorDetail]


class ErrorBody(BaseModel):
    error: ErrorInfo


# For the API docs. Without it FastAPI documents its own 422 format, which this app never sends.
ERROR_RESPONSES = {
    "4XX": {
        "model": ErrorBody,
        "description": "400 invalid input, 404 not found, 409 Idempotency-Key reused with another body, 413 body too large",
    }
}


# ---------- friendly messages ----------


def _one_of(label: str, values: Any) -> str:
    return f"{label} must be one of: {', '.join(get_args(values))}."


# Fields where one sentence explains every way to get it wrong.
_RULES = {
    "id": "Task id must be a positive whole number.",
    "status": _one_of("Status", Status),
    "priority": _one_of("Priority", Priority),
    "dueDate": "Due date must be a real calendar date in YYYY-MM-DD format.",
    "dueBefore": "dueBefore must be a real calendar date in YYYY-MM-DD format.",
    "sort": _one_of("Sort", SortField),
    "order": _one_of("Order", Order),
    "page": "Page must be a positive whole number.",
    "limit": "Limit must be a whole number from 1 to 100.",
    "confirm": "Confirm must be true or false.",
}
_LABELS = {
    "title": "Title",
    "description": "Description",
    "q": "Search text",
    "message": "Message",
    "conversationId": "Conversation id",
}


def error_details(errors: list[dict]) -> list[dict]:
    """Turns pydantic's errors into [{field, message}] with sentences a user can read."""
    details = []
    for error in errors:
        # FastAPI puts the source first: ("body", "title") or ("query", "status").
        path = [str(part) for part in error["loc"] if part not in ("body", "query", "path")]
        field = ".".join(path)
        details.append({"field": field, "message": _message(field, error)})
    return details


def _message(field: str, error: dict) -> str:
    kind = error["type"]
    if kind == "extra_forbidden":
        return f'Unknown field "{field}".'
    if field in _RULES:
        return _RULES[field]
    if kind == "value_error":
        return str(error["ctx"]["error"])
    if not field:
        return "The request must be a JSON object."
    label = _LABELS.get(field, field)
    if kind in ("missing", "string_too_short"):
        return f"{label} is required."
    if kind == "string_too_long":
        return f"{label} must be at most {error['ctx']['max_length']} characters."
    return f"{label} must be text."
