"""One error type for the whole app, and the only place where errors become an HTTP status and body."""

import logging

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException

from app.schemas import error_details

logger = logging.getLogger(__name__)


class AppError(Exception):
    def __init__(self, status: int, code: str, message: str, details: list[dict] | None = None):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.details = details or []


def validation_error(errors: list[dict]) -> AppError:
    details = error_details(errors)
    return AppError(400, "VALIDATION_ERROR", " ".join(item["message"] for item in details), details)


def to_app_error(error: Exception) -> AppError:
    if isinstance(error, AppError):
        return error
    if isinstance(error, RequestValidationError):
        if any(item["type"] == "json_invalid" for item in error.errors()):
            return AppError(400, "INVALID_JSON", "The request body is not valid JSON.")
        return validation_error(error.errors())
    if isinstance(error, HTTPException):  # raised by the framework itself
        if error.status_code in (404, 405):
            return AppError(404, "NOT_FOUND", "There is no such route.")
        return AppError(error.status_code, "BAD_REQUEST", "The request could not be read.")
    logger.error("Unexpected error", exc_info=error)
    return AppError(500, "INTERNAL_ERROR", "Something went wrong on the server.")


def error_body(error: AppError) -> dict:
    return {"error": {"code": error.code, "message": error.message, "details": error.details}}


def error_response(error: Exception) -> JSONResponse:
    app_error = to_app_error(error)
    return JSONResponse(error_body(app_error), status_code=app_error.status)


def add_error_handlers(app: FastAPI) -> None:
    async def handle(_request: Request, error: Exception) -> JSONResponse:
        return error_response(error)

    for error_type in (AppError, RequestValidationError, HTTPException):
        app.add_exception_handler(error_type, handle)
