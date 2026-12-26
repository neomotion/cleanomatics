"""Answers one chat message with a LangGraph graph: the model proposes tool calls, this code decides, runs them and
checks the answer. The graph is at the end of the file."""

import asyncio
import json
import logging
import re
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Annotated, Any, TypedDict
from uuid import uuid4
from weakref import WeakValueDictionary

from langgraph.channels.untracked_value import UntrackedValue
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, StateGraph
from langgraph.runtime import Runtime

from app import config
from app.assistant import memory, pending_actions, retrieval
from app.assistant.dates import today
from app.assistant.grounding import (
    CANNOT_VERIFY,
    CHAT_MARK,
    answer_from_chat,
    find_problem,
    open_failures,
    render_answer,
)
from app.assistant.guards import asks_for_change, looks_like_read, may_write, user_filters
from app.assistant.llm.gemini import GeminiLlm
from app.assistant.llm.offline import OfflinePlanner
from app.assistant.prompt import SYSTEM_PROMPT, build_user_turn
from app.assistant.tools import TASK_TOOLS, TOOL_DEFINITIONS, WRITE_TOOLS, fail, run_tool
from app.assistant.turn import Turn

logger = logging.getLogger(__name__)

MAX_LLM_CALLS = 5
SMALL_WORDS = {"a", "an", "and", "for", "in", "my", "of", "on", "our", "the", "this", "that", "to", "task", "tasks"}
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
    # With earlier messages in view, the model could also repeat an old request.
    if not any(may_write(name, words, saw_task_text or bool(turn.history)) for words in turn.requests):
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


def _only_match(filters: dict) -> set[int]:
    """The task that the user's words describe, if there is exactly one. The words are compared one by one: "the login"
    must not pick "Fix the login bug" over "Fix login button" because of its "the"."""
    words = [word for word in filters.pop("q", "").split() if word not in SMALL_WORDS]
    if words:
        filters["q"] = max(words, key=len)
    found = run_tool("list_tasks", filters).get("result")
    if not found or found["total"] > len(found["tasks"]):
        return set()
    matches = {
        task["id"]
        for task in found["tasks"]
        if all(word in f"{task['title']} {task['description']}".lower() for word in words)
    }
    return matches if len(matches) == 1 else set()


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
        turn.allowed_ids |= _only_match(user_filters(args, turn.words))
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
    from_chat = CHAT_MARK in text and turn.history
    text = text.replace(f" {CHAT_MARK}", "").replace(CHAT_MARK, "").strip()
    if not turn.tool_calls and not turn.evidence and not turn.question:
        if from_chat and not asks_for_change(turn.message):
            return answer_from_chat(turn, text, today()), "chat"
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


# ---------- the graph ----------


class State(TypedDict, total=False):
    """What the nodes pass on. A node returns only the fields it changes.

    LangGraph saves only the history between messages. UntrackedValue fields live for one message.
    """

    history: list[dict]  # earlier turns, see memory.py
    turn: Annotated[Turn, UntrackedValue]  # the tools add their results to it
    messages: Annotated[list[dict], UntrackedValue]  # what the model is sent
    llm: Annotated[Any, UntrackedValue]  # Gemini, or the offline planner after a failure
    mode: Annotated[str, UntrackedValue]
    deadline: Annotated[float | None, UntrackedValue]  # event loop time at which model work must stop
    model_calls: Annotated[int, UntrackedValue]  # calls in this attempt, limited by MAX_LLM_CALLS
    tool_uses: Annotated[list[dict], UntrackedValue]  # what the model asked for and has not run yet
    text: Annotated[str, UntrackedValue]  # the model's answer
    notice: Annotated[str, UntrackedValue]  # shown before the answer after a failure
    error: Annotated[Exception | None, UntrackedValue]
    response: Annotated[dict, UntrackedValue]
    stats: Annotated[dict, UntrackedValue]  # for the log line


@dataclass
class Context:
    """The request itself. It never changes while the graph runs."""

    message: str
    request_id: str
    on_status: OnStatus
    pending_action_id: str | None = None
    confirm: bool = False


# Every node is "async def" on purpose. LangGraph runs a plain "def" node in a thread, and two requests could then
# change the in-memory tasks at the same time.


async def recall_node(state: State, runtime: Runtime[Context]) -> dict:
    """Reads the earlier turns and works out what the new message refers to."""
    message, history = runtime.context.message, state.get("history", [])
    state["stats"]["historyTurns"] = len(history)
    return {
        "turn": memory.start_turn(message, history),
        "messages": [*memory.to_messages(history), build_user_turn(message)],
        "deadline": asyncio.get_running_loop().time() + config.assistant_deadline(),
    }


async def model_node(state: State, runtime: Runtime[Context]) -> dict:
    """Asks the model for its next step: tools to run, or the answer."""
    runtime.context.on_status({"stage": "thinking", "label": "Thinking"})
    turn, llm, stats = state["turn"], state["llm"], state["stats"]
    turn.step = state["model_calls"]
    if llm.mode == "llm":  # the offline planner is not a model
        stats["llmCalls"] += 1
    try:
        async with asyncio.timeout_at(state["deadline"]):
            content = await llm.next(system=SYSTEM_PROMPT, messages=state["messages"], tools=TOOL_DEFINITIONS)
    except Exception as error:
        if state["mode"] == "fallback":
            raise  # the fallback itself is broken, so there is nothing left to try
        return {"error": error}
    return {
        # The whole reply goes back unchanged, because the API needs its thinking steps.
        "messages": [*state["messages"], {"role": "assistant", "content": content}],
        "model_calls": state["model_calls"] + 1,
        "tool_uses": [block for block in content if block["type"] == "tool_use"],
        "text": "\n".join(block["text"] for block in content if block["type"] == "text").strip(),
    }


async def tools_node(state: State, runtime: Runtime[Context]) -> dict:
    """Runs the tools the model asked for. The guards inside decide whether a change is allowed."""
    turn, results = state["turn"], []
    for tool_use in state["tool_uses"]:
        name = tool_use["name"]
        if name in STATUS_LABELS:
            runtime.context.on_status({"stage": name, "label": STATUS_LABELS[name]})
        try:
            outcome = _run_tool_use(turn, name, tool_use["input"])
        except Exception as error:
            if state["mode"] == "fallback":
                raise
            return {"error": error}  # an earlier tool may have changed something, and the fallback reports it
        block = {
            "type": "tool_result",
            "tool_use_id": tool_use["id"],
            "name": name,
            "content": json.dumps(outcome.get("result", outcome), ensure_ascii=False),
        }
        if "error" in outcome:
            block["is_error"] = True
        results.append(block)
    # Text next to a tool call is not the answer. Without a question, the answer is built from the results.
    return {"messages": [*state["messages"], {"role": "user", "content": results}], "text": turn.question or ""}


async def fallback_node(state: State, runtime: Runtime[Context]) -> dict:
    """The model or a tool broke. Reports what was already done, or starts again with the offline planner, read-only."""
    error, turn = state["error"], state["turn"]
    logger.debug("Model problem", exc_info=error)
    state["stats"]["llmError"] = str(error) or type(error).__name__  # "Model request failed: RateLimitError"
    problem = MODEL_PROBLEMS.get(getattr(error, "code", None), "The AI model is unavailable")
    runtime.context.on_status({"stage": "fallback", "label": f"{problem}, using basic search"})
    update = {"mode": "fallback", "error": None, "text": "", "deadline": None}
    if _tried_to_write(turn):
        # Something may already have changed, so report it and do not plan again.
        return {**update, "notice": "The AI model stopped before it finished. This is what was done:\n\n"}
    return {
        **update,
        "notice": f"{problem}, so I used basic search.\n\n",
        "llm": OfflinePlanner(),
        "turn": memory.start_turn(turn.message, turn.history, read_only_because=problem),
        "messages": [build_user_turn(turn.message)],
        "model_calls": 0,
    }


async def answer_node(state: State, runtime: Runtime[Context]) -> dict:
    """Checks the model's text against the real results and builds the response."""
    runtime.context.on_status({"stage": "checking", "label": "Checking the answer"})
    turn = state["turn"]
    answer, state["stats"]["groundingCheck"] = _choose_answer(turn, state["text"])
    return {"response": _respond(turn, state["notice"] + answer, state["mode"], runtime.context.request_id)}


async def confirm_node(state: State, runtime: Runtime[Context]) -> dict:
    """Confirms or cancels a stored deletion. No model is involved."""
    context = runtime.context
    answer = _resolve_pending(state["turn"], context.pending_action_id, context.confirm)
    return {"response": _respond(state["turn"], answer, state["mode"], context.request_id)}


async def remember_node(state: State, runtime: Runtime[Context]) -> dict:
    """Adds this turn to the chat's memory."""
    context = runtime.context
    said = context.message
    if context.pending_action_id:
        said = "(pressed Confirm)" if context.confirm else "(pressed Cancel)"
    return {"history": memory.add_turn(state["turn"], state["response"]["answer"], said)}


def _tried_to_write(turn: Turn) -> bool:
    return any(call["name"] in WRITE_TOOLS for call in turn.tool_calls)


async def after_recall(state: State, runtime: Runtime[Context]) -> str:
    return "confirm" if runtime.context.pending_action_id else "model"


async def after_model(state: State) -> str:
    if state["error"]:
        return "fallback"
    return "tools" if state["tool_uses"] else "answer"


async def after_tools(state: State) -> str:
    if state["error"]:
        return "fallback"
    return "answer" if state["turn"].question or state["model_calls"] >= MAX_LLM_CALLS else "model"


async def after_fallback(state: State) -> str:
    return "answer" if _tried_to_write(state["turn"]) else "model"


def _build_graph():
    graph = StateGraph(State, context_schema=Context)
    graph.add_node("recall", recall_node)
    graph.add_node("model", model_node)
    graph.add_node("tools", tools_node)
    graph.add_node("fallback", fallback_node)
    graph.add_node("answer", answer_node)
    graph.add_node("confirm", confirm_node)
    graph.add_node("remember", remember_node)

    graph.add_edge(START, "recall")
    graph.add_conditional_edges("recall", after_recall, ["model", "confirm"])
    graph.add_conditional_edges("model", after_model, ["tools", "answer", "fallback"])
    graph.add_conditional_edges("tools", after_tools, ["model", "answer", "fallback"])
    graph.add_conditional_edges("fallback", after_fallback, ["model", "answer"])
    graph.add_edge("answer", "remember")
    graph.add_edge("confirm", "remember")
    graph.add_edge("remember", END)
    return graph.compile(checkpointer=InMemorySaver())


GRAPH = _build_graph()
# Two attempts (model, then offline planner) of MAX_LLM_CALLS rounds with two nodes each, plus recall,
# fallback, answer and remember.
RECURSION_LIMIT = 2 * MAX_LLM_CALLS * 2 + 4 + 1

MAX_CHATS = 500  # the chat that was quiet for longest is forgotten first
_chats: dict[str, None] = {}  # chat ids, the most recently used last
_chat_locks: WeakValueDictionary[str, asyncio.Lock] = WeakValueDictionary()


async def _run_graph(state: State, context: Context, conversation_id: str | None) -> State:
    """Runs one turn. Turns of the same chat run one after another, so none is lost from its memory."""
    chat_id = conversation_id or str(uuid4())
    settings = {"configurable": {"thread_id": chat_id}, "recursion_limit": RECURSION_LIMIT}
    lock = _chat_locks.setdefault(chat_id, asyncio.Lock())
    async with lock:
        # "exit" saves once, at the end, so a turn that broke leaves the memory as it was.
        final = await GRAPH.ainvoke(state, settings, context=context, durability="exit")
        # LangGraph keeps every old version of the memory. Only the newest is needed.
        GRAPH.checkpointer.delete_thread(chat_id)
        if conversation_id:
            await GRAPH.aupdate_state(settings, {"history": final["history"]}, as_node="remember")
            _chats.pop(chat_id, None)
            _chats[chat_id] = None
            while len(_chats) > MAX_CHATS:
                oldest = next(iter(_chats))
                del _chats[oldest]
                GRAPH.checkpointer.delete_thread(oldest)
    return final


def _resolve_pending(turn: Turn, action_id: str, confirm: bool) -> str:
    """Runs or cancels exactly the deletion the user was shown. Returns the answer."""
    task = pending_actions.find(action_id)
    if not task:
        return "That confirmation is unknown, already used or expired. Nothing was deleted. Ask me to delete the task again."
    if not confirm:
        pending_actions.remove(action_id)
        return f'Cancelled. Task {task["id"]}: "{task["title"]}" was not deleted.'

    outcome = run_tool("delete_task", {"id": task["id"]})
    turn.tool_calls.append({"name": "delete_task", "arguments": {"id": task["id"]}, **outcome})
    error = outcome.get("error")
    if error and error["code"] == "TOOL_FAILURE":
        turn.needs_confirmation = pending_actions.describe(action_id)  # still stored, so the user can try again
        return f"I could not delete task {task['id']}. {error['message']} You can confirm again to retry."
    pending_actions.remove(action_id)
    if error:
        return f"I could not delete task {task['id']}. {error['message']}"
    return f'Deleted task {task["id"]}: "{task["title"]}".'


def _log_request(response: dict, stats: dict, started_at: float) -> None:
    """One JSON line per message. The message text is left out for privacy."""
    found = response["retrieval"] or {}
    line = {
        "event": "assistant_request",
        "requestId": response["requestId"],
        "route": response["route"],
        "mode": response["mode"],
        "historyTurns": stats["historyTurns"],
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
    conversation_id: str | None = None,
    request_id: str = "",
    llm=None,  # only passed by tests
    on_status: OnStatus = lambda status: None,
) -> dict:
    started_at = time.perf_counter()
    llm = llm or _default_llm()
    state = State(
        llm=llm,
        mode=llm.mode,
        deadline=None,
        model_calls=0,
        notice="",
        error=None,
        stats={"llmCalls": 0},
    )
    context = Context(message, request_id, on_status, pending_action_id, confirm)
    final = await _run_graph(state, context, conversation_id)
    _log_request(final["response"], final["stats"], started_at)
    return final["response"]
