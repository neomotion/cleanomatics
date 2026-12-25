"""Answers one chat message: the model proposes tool calls, this code decides, runs them and checks the answer."""

import asyncio
import json
import logging
import re
import time
from collections.abc import Callable

from app import config
from app.assistant import pending_actions, retrieval
from app.assistant.dates import today
from app.assistant.grounding import CANNOT_VERIFY, find_problem, open_failures, render_answer
from app.assistant.guards import asks_for_change, ids_in, looks_like_read, may_write, user_filters
from app.assistant.llm.gemini import GeminiLlm
from app.assistant.llm.offline import OfflinePlanner
from app.assistant.prompt import SYSTEM_PROMPT, build_user_turn
from app.assistant.tools import TASK_TOOLS, TOOL_DEFINITIONS, WRITE_TOOLS, fail, run_tool
from app.assistant.turn import Turn

logger = logging.getLogger(__name__)

MAX_LLM_CALLS = 5
STATUS_LABELS = {
    "search_knowledge_base": "Searching the task guides",
    "list_tasks": "Reading your tasks",
    "get_task": "Reading the task",
    "create_task": "Creating the task",
    "update_task": "Updating the task",
    "delete_task": "Preparing the deletion",
}
OnStatus = Callable[[dict], None]

_gemini: GeminiLlm | None = None  # shared by all requests so that its circuit breaker works


def _default_llm():
    global _gemini
    if config.llm_provider() != "gemini":
        return OfflinePlanner()
    if _gemini is None:
        _gemini = GeminiLlm(config.gemini_api_key())
    return _gemini


def _new_turn(message: str, read_only_because: str | None = None) -> Turn:
    return Turn(message, read_only_because, allowed_ids=set(ids_in(message)))


# ---------- running tools ----------


def _search_guides(turn: Turn, args: dict) -> dict:
    query = args.get("query")
    if not isinstance(query, str) or not query.strip():
        return fail("VALIDATION_ERROR", "query must be a non-empty string.")
    found = retrieval.search(query)
    if not turn.retrieval or found["topScore"] > turn.retrieval["topScore"]:
        turn.retrieval = {name: found[name] for name in ("query", "topScore", "threshold")}
    known = {item["docId"] for item in turn.evidence}
    turn.evidence += [item for item in found["results"] if item["docId"] not in known]
    turn.evidence.sort(key=lambda item: item["score"], reverse=True)
    if not found["results"]:
        return {"result": {"results": [], "note": "No guide is relevant enough. Do not answer this from memory."}}
    return {
        "result": {"results": [{name: item[name] for name in ("docId", "title", "text")} for item in found["results"]]}
    }


def _refuse_write(turn: Turn, name: str, args: dict) -> dict | None:
    """The reasons a write is refused before it reaches the task service, or None when it may run."""
    if turn.read_only_because:
        return fail(
            "WRITE_UNAVAILABLE",
            f"{turn.read_only_because}, so I am not changing any tasks. Nothing was changed. Please use the task form.",
        )
    saw_task_text = any(call["name"] in ("list_tasks", "get_task") and call.get("result") for call in turn.tool_calls)
    if not may_write(name, turn.message, saw_task_text):
        return fail("WRITE_NOT_REQUESTED", "Your message did not clearly ask for this, so nothing was changed.")
    if name == "create_task" or str(args.get("id")) in map(str, turn.allowed_ids):
        return None
    if len(turn.candidates) > 1:
        names = ", ".join(f'task {task["id"]} "{task["title"]}"' for task in turn.candidates[:10])
        return fail(
            "AMBIGUOUS_REFERENCE", f"More than one task could match: {names}. Tell me the id of the one you mean."
        )
    return fail("MISSING_ID", 'I am not sure which task you mean. Tell me its id, for example "task 3".')


def _prepare_delete(turn: Turn, args: dict) -> dict:
    if turn.needs_confirmation:
        return fail("ONE_DELETE_AT_A_TIME", "Only one deletion can wait for confirmation at a time.")
    found = run_tool("get_task", args)
    if "error" in found:
        return found
    turn.needs_confirmation = pending_actions.add(found["result"])
    return {"result": {"status": "waiting_for_user_confirmation", "deleted": False, "task": found["result"]}}


def _write_key(name: str, args: dict) -> str:
    """Same write twice in one turn: same task title, or same id with the same fields."""
    if name == "create_task":
        return f"create:{str(args.get('title')).strip().lower()}"
    return json.dumps([name, args.get("id"), args.get("fields")], sort_keys=True)


def _run_task_tool(turn: Turn, name: str, args: dict) -> dict:
    is_write = name in WRITE_TOOLS
    key = _write_key(name, args) if is_write else ""
    if key in turn.write_results:
        return turn.write_results[key]

    outcome = _refuse_write(turn, name, args) if is_write else None
    if not outcome:
        outcome = _prepare_delete(turn, args) if name == "delete_task" else run_tool(name, args)
        # A write that broke is remembered too: its outcome is unknown, so it must not run again.
        # Bad input may be corrected.
        if is_write and outcome.get("error", {}).get("code") != "VALIDATION_ERROR":
            turn.write_results[key] = outcome
    turn.tool_calls.append({"name": name, "arguments": args, "step": turn.step, **outcome})

    result = outcome.get("result")
    if result and name == "create_task":
        turn.allowed_ids.add(result["id"])
    if result and name == "list_tasks":
        if result["total"] > 1:
            turn.candidates = result["tasks"]
        # The match counts only if the user's own words are enough to find it.
        own = run_tool("list_tasks", user_filters(args, turn.message)).get("result")
        if own and own["total"] == 1:
            turn.allowed_ids.add(own["tasks"][0]["id"])
    return outcome


def _run_tool_use(turn: Turn, name: str, args) -> dict:
    args = args if isinstance(args, dict) else {}
    if name == "ask_user":
        turn.question = str(args.get("question") or "").strip()
        return {"result": "asked"}
    if name == "search_knowledge_base":
        return _search_guides(turn, args)
    if name in TASK_TOOLS:
        return _run_task_tool(turn, name, args)
    return fail("UNKNOWN_TOOL", f"There is no tool called {name}.")


# ---------- the model loop ----------


async def _run_loop(llm, turn: Turn, on_status: OnStatus, stats: dict) -> str:
    """Lets the model pick tools until it answers, asks the user something, or uses up its calls."""
    messages = [build_user_turn(turn.message)]
    for step in range(MAX_LLM_CALLS):
        on_status({"stage": "thinking", "label": "Thinking"})
        turn.step = step
        if llm.mode == "llm":  # the offline planner is not a model
            stats["llmCalls"] += 1
        content = await llm.next(system=SYSTEM_PROMPT, messages=messages, tools=TOOL_DEFINITIONS)
        tool_uses = [block for block in content if block["type"] == "tool_use"]
        if not tool_uses:
            return "\n".join(block["text"] for block in content if block["type"] == "text").strip()

        results = []
        for tool_use in tool_uses:
            name = tool_use["name"]
            if name in STATUS_LABELS:
                on_status({"stage": name, "label": STATUS_LABELS[name]})
            outcome = _run_tool_use(turn, name, tool_use["input"])
            block = {
                "type": "tool_result",
                "tool_use_id": tool_use["id"],
                "name": name,
                "content": json.dumps(outcome.get("result", outcome), ensure_ascii=False),
            }
            if "error" in outcome:
                block["is_error"] = True
            results.append(block)
        if turn.question:
            return turn.question
        # The whole reply goes back unchanged, because the API needs its thinking steps.
        messages += [{"role": "assistant", "content": content}, {"role": "user", "content": results}]
    return ""  # out of calls: the answer is built from the results so far


# ---------- the answer ----------

ASK_WHAT_TO_DO = "What would you like to do with your tasks? To change one, give its id and what to change."


def _needs_clarification(message: str, text: str) -> bool:
    """The model asked something in plain text, or the message needs a question back. Its own words have no source."""
    if re.fullmatch(r"[^.!?]+\?", text):
        return True
    is_greeting = re.match(
        r"\W*(?:hello|hi|hey|thanks|thank you|good (?:morning|afternoon|evening))\b", message, re.IGNORECASE
    )
    return not looks_like_read(message) and bool(is_greeting or asks_for_change(message) or text.endswith("?"))


def _choose_answer(turn: Turn, text: str) -> tuple[str, str]:
    """Returns (answer, result of the grounding check)."""
    if not turn.tool_calls and not turn.evidence and not turn.question:
        return (ASK_WHAT_TO_DO if _needs_clarification(turn.message, text) else CANNOT_VERIFY), "no_evidence"
    if turn.needs_confirmation or open_failures(turn):
        return render_answer(turn), "rendered"
    if not text:
        return render_answer(turn) or CANNOT_VERIFY, "rendered"
    problem = find_problem(turn, text, today())
    if not problem:
        return text, "passed"
    return render_answer(turn) or ASK_WHAT_TO_DO, problem


def _respond(turn: Turn, answer: str, mode: str, request_id: str) -> dict:
    route = {
        (True, True): "both",
        (True, False): "tool",
        (False, True): "kb",
        (False, False): "none",
    }[bool(turn.tool_calls), bool(turn.evidence)]
    changed = any(
        call["name"] in WRITE_TOOLS and call.get("result") and call["result"].get("deleted") is not False
        for call in turn.tool_calls
    )
    return {
        "answer": answer,
        "route": route,
        "evidence": [{name: item[name] for name in ("docId", "title", "score", "snippet")} for item in turn.evidence],
        "toolCalls": [{name: value for name, value in call.items() if name != "step"} for call in turn.tool_calls],
        "needsConfirmation": turn.needs_confirmation,
        "tasksChanged": changed,
        "retrieval": turn.retrieval,
        "mode": mode,
        "requestId": request_id,
    }


# What to tell the user when the model gave no usable reply. Anything not listed is an outage.
MODEL_PROBLEMS = {
    "LLM_FAILED": "The AI model could not answer this request",
    "LLM_INCOMPLETE": "The AI model did not finish its reply",
    "LLM_RATE_LIMITED": "The AI model has reached its usage limit",
}


async def _answer_message(llm, message: str, request_id: str, on_status: OnStatus, stats: dict) -> dict:
    turn = _new_turn(message)
    mode = llm.mode
    notice = ""
    try:
        async with asyncio.timeout(config.assistant_deadline()):
            text = await _run_loop(llm, turn, on_status, stats)
    except Exception as error:
        logger.debug("Model problem", exc_info=error)
        stats["llmError"] = str(error) or type(error).__name__  # for example "Model request failed: RateLimitError"
        mode = "fallback"
        problem = MODEL_PROBLEMS.get(getattr(error, "code", None), "The AI model is unavailable")
        on_status({"stage": "fallback", "label": f"{problem}, using basic search"})
        if any(call["name"] in WRITE_TOOLS for call in turn.tool_calls):
            # Something may already have changed, so report it and do not plan again.
            notice = "The AI model stopped before it finished. This is what was done:\n\n"
            text = ""
        else:
            notice = f"{problem}, so I used basic search.\n\n"
            turn = _new_turn(message, read_only_because=problem)
            text = await _run_loop(OfflinePlanner(), turn, on_status, stats)

    on_status({"stage": "checking", "label": "Checking the answer"})
    answer, stats["groundingCheck"] = _choose_answer(turn, text)
    return _respond(turn, notice + answer, mode, request_id)


def _resolve_pending(action_id: str, confirm: bool, mode: str, request_id: str) -> dict:
    """Confirm or cancel a stored deletion. No model is involved."""
    turn = _new_turn("")

    def reply(answer: str) -> dict:
        return _respond(turn, answer, mode, request_id)

    task = pending_actions.find(action_id)
    if not task:
        return reply(
            "That confirmation is unknown, already used or expired. Nothing was deleted. Ask me to delete the task again."
        )
    if not confirm:
        pending_actions.remove(action_id)
        return reply(f'Cancelled. Task {task["id"]}: "{task["title"]}" was not deleted.')

    outcome = run_tool("delete_task", {"id": task["id"]})
    turn.tool_calls.append({"name": "delete_task", "arguments": {"id": task["id"]}, **outcome})
    error = outcome.get("error")
    if error and error["code"] == "TOOL_FAILURE":
        turn.needs_confirmation = pending_actions.describe(action_id)  # still stored, so the user can try again
        return reply(f"I could not delete task {task['id']}. {error['message']} You can confirm again to retry.")
    pending_actions.remove(action_id)
    if error:
        return reply(f"I could not delete task {task['id']}. {error['message']}")
    return reply(f'Deleted task {task["id"]}: "{task["title"]}".')


def _log_request(response: dict, stats: dict, started_at: float) -> None:
    """One JSON line per message. The message text is left out for privacy."""
    found = response["retrieval"] or {}
    line = {
        "event": "assistant_request",
        "requestId": response["requestId"],
        "route": response["route"],
        "mode": response["mode"],
        "latencyMs": round((time.perf_counter() - started_at) * 1000),
        "llmCalls": stats["llmCalls"],
        "llmError": stats.get("llmError"),
        "topScore": found.get("topScore"),
        "threshold": found.get("threshold"),
        "tools": [
            {"name": call["name"], "outcome": call.get("error", {}).get("code", "ok")} for call in response["toolCalls"]
        ],
        "groundingCheck": stats.get("groundingCheck"),
    }
    logger.info(json.dumps(line))


async def handle_chat(
    message: str = "",
    confirm: bool = False,
    pending_action_id: str | None = None,
    request_id: str = "",
    llm=None,  # only passed by tests
    on_status: OnStatus = lambda status: None,
) -> dict:
    started_at = time.perf_counter()
    stats = {"llmCalls": 0}
    llm = llm or _default_llm()
    if pending_action_id:
        response = _resolve_pending(pending_action_id, confirm, llm.mode, request_id)
    else:
        response = await _answer_message(llm, message, request_id, on_status, stats)
    _log_request(response, stats, started_at)
    return response
