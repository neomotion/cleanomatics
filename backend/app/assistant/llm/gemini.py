"""Gemini through Google's official SDK and its Interactions API."""

import asyncio
import time

from google import genai

from app import config

MAX_TOKENS = 4096
RETRY_WAIT = 0.5  # seconds. Short on purpose: a long wait does not fit in a chat turn
FAILURES_TO_OPEN = 3  # a timeout counts as 2, so two timeouts are enough
OPEN_SECONDS = 30


class LlmError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def _is_worth_retrying(error: Exception) -> bool:
    """Server errors and dropped connections can pass quickly. A rate limit lasts up to a minute, and a second long
    wait rarely helps."""
    if isinstance(error, TimeoutError):
        return False
    status = getattr(error, "status_code", None)  # None: there was no HTTP response at all
    return status is None or status >= 500


def _to_steps(message: dict) -> list[dict]:
    """The agent's messages in the format of the Interactions API."""
    blocks = message["content"]
    if message["role"] == "assistant":
        if blocks[0]["type"] == "text":  # an answer from an earlier turn
            return [{"type": "model_output", "content": blocks}]
        return blocks[0]["steps"]
    if blocks[0]["type"] == "text":
        return [{"type": "user_input", "content": blocks}]
    return [
        {
            "type": "function_result",
            "call_id": block["tool_use_id"],
            "name": block["name"],  # the SDK calls it optional, the API rejects a result without it
            "result": [{"type": "text", "text": block["content"]}],
            "is_error": block.get("is_error", False),
        }
        for block in blocks
    ]


def _to_blocks(steps: list) -> list[dict]:
    """The reply as the agent's text and tool_use blocks. The original steps go first, because the API wants them
    back unchanged: they include the signed thinking steps."""
    blocks = [{"type": "raw", "steps": [step.model_dump() for step in steps]}]
    for step in steps:
        if step.type == "function_call":
            blocks.append({"type": "tool_use", "id": step.id, "name": step.name, "input": step.arguments})
        elif step.type == "model_output":
            blocks += [{"type": "text", "text": part.text} for part in step.content or [] if part.type == "text"]
    return blocks


class GeminiLlm:
    mode = "llm"

    def __init__(self, api_key: str, base_url: str | None = None):
        """base_url lets tests point the SDK at a local server."""
        # attempts 1: retries are decided here, not in the SDK.
        options = {"base_url": base_url, "retry_options": {"attempts": 1}}
        self._client = genai.Client(api_key=api_key, http_options=options)
        self._failures = 0
        self._open_until = 0.0

    async def next(self, system: str, messages: list[dict], tools: list[dict]) -> list[dict]:
        """One model call. Returns the content blocks or raises LlmError."""
        if time.time() < self._open_until:
            raise LlmError("CIRCUIT_OPEN", "Recent model calls failed, waiting before trying again")
        try:
            reply = await self._send_with_retry(system, messages, tools)
        except Exception as error:
            self._failures += 2 if isinstance(error, TimeoutError) else 1
            if self._failures >= FAILURES_TO_OPEN:
                self._open_until = time.time() + OPEN_SECONDS
            code = "LLM_RATE_LIMITED" if getattr(error, "status_code", None) == 429 else "LLM_REQUEST_FAILED"
            raise LlmError(code, f"Model request failed: {type(error).__name__}") from error
        self._failures = 0
        # Any other status can leave half-written tool calls, which must not run.
        if reply.status not in ("completed", "requires_action"):
            raise LlmError(f"LLM_{str(reply.status).upper()}", "The model stopped early")
        return _to_blocks(reply.steps or [])

    async def _send_with_retry(self, system, messages, tools):
        async def send():
            async with asyncio.timeout(config.llm_timeout()):
                return await self._client.aio.interactions.create(
                    model=config.llm_model(),
                    system_instruction=system,
                    input=[step for message in messages for step in _to_steps(message)],
                    tools=tools,
                    generation_config={"thinking_level": "low", "max_output_tokens": MAX_TOKENS},
                    store=False,  # the whole conversation is sent each time, so Google need not keep it
                )

        try:
            return await send()
        except Exception as error:
            if not _is_worth_retrying(error):
                raise
        await asyncio.sleep(RETRY_WAIT)
        return await send()
