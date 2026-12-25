from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app import config
from app.errors import AppError, add_error_handlers, error_response
from app.routers import assistant, tasks

MAX_BODY_BYTES = 100_000


class RequestGuard:
    """Refuses bodies that are too large, and answers unexpected errors with JSON.

    It sits inside the CORS middleware, so the browser may read these errors too.
    """

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)

        body, more = b"", True
        while more:
            message = await receive()
            if message["type"] == "http.disconnect":
                return
            body += message.get("body", b"")
            more = message.get("more_body", False)
            if len(body) > MAX_BODY_BYTES:
                error = AppError(413, "PAYLOAD_TOO_LARGE", "The request body is too large.")
                return await error_response(error)(scope, receive, send)

        unread, started = True, False

        async def receive_again():
            nonlocal unread
            if unread:
                unread = False
                return {"type": "http.request", "body": body, "more_body": False}
            return await receive()

        async def track_start(message):
            nonlocal started
            started = True
            await send(message)

        try:
            await self.app(scope, receive_again, track_start)
        except Exception as error:
            if started:
                raise
            await error_response(error)(scope, receive, send)


def create_app() -> FastAPI:
    app = FastAPI(
        title="Task management API",
        description="Tasks over REST, and an assistant that answers only from a knowledge base and task tools.",
        version="1.0.0",
        docs_url="/api/docs",
        openapi_url="/api/openapi.json",
        redoc_url=None,
    )
    add_error_handlers(app)
    app.add_middleware(RequestGuard)
    app.add_middleware(  # added last, so it is the outermost
        CORSMiddleware,
        allow_origins=config.cors_origins(),
        allow_methods=["GET", "POST", "PUT", "DELETE"],
        allow_headers=["Content-Type", "Accept", "Idempotency-Key"],
        expose_headers=["Idempotent-Replayed"],
    )

    @app.get("/api/health", tags=["Health"])
    async def health() -> dict:
        provider = config.llm_provider()
        return {"status": "ok", "llm": provider, "model": config.llm_model() if provider == "anthropic" else None}

    app.include_router(tasks.router)
    app.include_router(assistant.router)
    return app
