from typing import Annotated

from fastapi import APIRouter, Depends, Query, Request, Response

from app.errors import validation_error
from app.schemas import ERROR_RESPONSES, PositiveInt, Task, TaskCreate, TaskList, TaskQuery, TaskUpdate
from app.services import idempotency, task_service

router = APIRouter(prefix="/api/tasks", tags=["Tasks"], responses=ERROR_RESPONSES)


def reject_repeated_filters(request: Request) -> None:
    """?status=pending&status=completed would silently use the last one."""
    names = [name for name, _ in request.query_params.multi_items()]
    repeated = {name for name in names if names.count(name) > 1}
    if repeated:
        raise validation_error([{"loc": (name,), "type": "repeated"} for name in sorted(repeated)])


# The routes are "async def" on purpose. Plain "def" would run them in threads, and two requests
# could then change the in-memory data at the same time.
@router.get("", response_model=TaskList, dependencies=[Depends(reject_repeated_filters)])
async def list_tasks(query: Annotated[TaskQuery, Query()]):
    """Filter, search, sort and page through tasks. Without `limit`, all matches are returned."""
    return task_service.list_tasks(query)


@router.get("/{id}", response_model=Task)
async def get_task(id: PositiveInt):
    return task_service.get_task(id)


@router.post("", status_code=201, response_model=Task)
async def create_task(data: TaskCreate, response: Response, key: Annotated[str | None, Depends(idempotency.read_key)]):
    async def work():
        return task_service.create_task(data)

    body, replayed = await idempotency.run("tasks", key, data.model_dump_json(), work)
    if replayed:
        response.headers["Idempotent-Replayed"] = "true"
    return body


@router.put("/{id}", response_model=Task)
async def update_task(id: PositiveInt, data: TaskUpdate):
    """Changes only the fields that are sent. `dueDate: null` clears the date."""
    return task_service.update_task(id, data)


@router.delete("/{id}", response_model=Task)
async def delete_task(id: PositiveInt):
    """Returns the deleted task."""
    return task_service.delete_task(id)
