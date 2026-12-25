"""Claude through the official Anthropic SDK."""

import asyncio
import time

from anthropic import APIConnectionError, APIStatusError, APITimeoutError, AsyncAnthropic

from app import config

MAX_TOKENS = 4096
RETRY_WAIT = 0.5  # seconds. Short on purpose: a long retry-after does not fit in a chat turn
FAILURES_TO_OPEN = 3  # a timeout counts as 2, so two timeouts are enough
OPEN_SECONDS = 30


class LlmError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def _is_worth_retrying(error: Exception) -> bool:
    """Rate limits, server errors and dropped connections can pass quickly. A second long wait rarely helps."""
    if isinstance(error, APITimeoutError):
        return False
    if isinstance(error, APIStatusError):
        return error.status_code == 429 or error.status_code >= 500
    return isinstance(error, APIConnectionError)


class ClaudeLlm:
    mode = "llm"

    def __init__(self, **client_options):
        """client_options lets tests point the SDK at a local server."""
        self._client = AsyncAnthropic(**{"timeout": config.llm_timeout(), "max_retries": 0, **client_options})
        self._failures = 0
        self._open_until = 0.0

    async def next(self, system: str, messages: list[dict], tools: list[dict]) -> list[dict]:
        """One model call. Returns the content blocks or raises LlmError."""
        if time.time() < self._open_until:
            raise LlmError("CIRCUIT_OPEN", "Recent model calls failed, waiting before trying again")
        try:
            response = await self._send_with_retry(system, messages, tools)
        except Exception as error:
            self._failures += 2 if isinstance(error, APITimeoutError) else 1
            if self._failures >= FAILURES_TO_OPEN:
                self._open_until = time.time() + OPEN_SECONDS
            raise LlmError("LLM_REQUEST_FAILED", f"Model request failed: {type(error).__name__}") from error
        self._failures = 0
        # refusal, max_tokens and schema_enforcement_failed can leave half-written tool calls, which must not run.
        if response.stop_reason not in ("end_turn", "tool_use"):
            raise LlmError(f"LLM_{str(response.stop_reason).upper()}", "The model stopped early")
        return [block.to_dict() for block in response.content]

    async def _send_with_retry(self, system, messages, tools):
        async def send():
            return await self._client.messages.create(
                model=config.llm_model(),
                max_tokens=MAX_TOKENS,
                output_config={"effort": "low"},
                system=system,
                messages=messages,
                tools=tools,
            )

        try:
            return await send()
        except Exception as error:
            if not _is_worth_retrying(error):
                raise
        await asyncio.sleep(RETRY_WAIT)
        return await send()
