import asyncio
import json
from typing import Annotated
from uuid import uuid4

from fastapi import APIRouter, Depends, Request, Response
from fastapi.responses import StreamingResponse

from app.assistant.agent import handle_chat
from app.errors import error_body, to_app_error
from app.schemas import ERROR_RESPONSES, ChatRequest, ChatResponse
from app.services import idempotency

router = APIRouter(prefix="/api/assistant", tags=["Assistant"], responses=ERROR_RESPONSES)


@router.post("/chat", response_model=ChatResponse, response_model_exclude_unset=True)
async def chat(
    data: ChatRequest, request: Request, response: Response, key: Annotated[str | None, Depends(idempotency.read_key)]
):
    """Ask a question, request a change, or confirm a deletion with `pendingActionId`.

    With `Accept: text/event-stream` the reply is a stream: `status` events while it works, then one `final` event.
    """

    async def run_chat(on_status):
        async def work():
            return await handle_chat(
                message=data.message,
                confirm=data.confirm,
                pending_action_id=data.pendingActionId,
                conversation_id=data.conversationId,
                request_id=str(uuid4()),
                on_status=on_status,
            )

        return await idempotency.run("chat", key, data.model_dump_json(), work)

    if "text/event-stream" in request.headers.get("accept", ""):
        return await stream_chat(run_chat)

    body, replayed = await run_chat(lambda status: None)
    if replayed:
        response.headers["Idempotent-Replayed"] = "true"
    return body


async def stream_chat(run_chat) -> StreamingResponse:
    queue: asyncio.Queue = asyncio.Queue()

    async def work():
        try:
            body, replayed = await run_chat(lambda status: queue.put_nowait(("status", status, False)))
            queue.put_nowait(("final", body, replayed))
        except Exception as error:
            queue.put_nowait(("error", error, False))

    task = asyncio.create_task(work())
    # Wait for the first event, so an error before it still gets its real HTTP status.
    first = await queue.get()
    if first[0] == "error":
        raise first[1]

    async def events():
        name, data, _ = first
        while True:
            if name == "error":
                data = error_body(to_app_error(data))
            yield f"event: {name}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"
            if name != "status":
                break
            name, data, _ = await queue.get()
        await task

    headers = {"Cache-Control": "no-cache", **({"Idempotent-Replayed": "true"} if first[2] else {})}
    return StreamingResponse(events(), media_type="text/event-stream", headers=headers)
