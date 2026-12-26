"""What the assistant remembers of a chat: which words a reply belongs to, which task "it" is, and how old turns shrink.

A remembered turn holds what the user saw, not the tool results. Tasks change, so facts are always looked up again.
"""

import re

from app.assistant.guards import asks_for_change, ids_in, looks_like_read, without_polite_words
from app.assistant.turn import Turn

MAX_CHARS = 12_000  # about 3,000 tokens of earlier chat per model call
FULL_TURNS = 4  # the newest turns are never shortened
SHORT_ANSWER = 300

_FLAGS = re.IGNORECASE | re.ASCII
_YES = re.compile(
    r"(?:\W*\b(?:yes|yeah|yep|sure|ok|okay|do it|do that|go ahead|correct|right|please|thanks|thank you)\b)+\W*", _FLAGS
)
_NO = re.compile(r"\W*(?:no|nope|never ?mind|cancel|stop|forget it|leave it)\b(?:\W*(?:thanks|thank you))?\W*", _FLAGS)
_ONLY_IDS = re.compile(r"(?:(?:the|task|id|number)\s+)*#?\d+(?:\s*(?:,|and|&)\s*#?\d+)*\W*", _FLAGS)
_PROPOSAL = re.compile(
    r"(?:do you want me to|would you like me to|shall i|should i|do you want to|would you like to)\s+([^?]+)\?\W*$",
    _FLAGS,
)
_ONE_TASK = re.compile(
    r"\b(?:it|its|(?:this|that|the|the same|same) (?:one|task))\b"
    r"|\b(?:this|that)\b(?=\s*(?:$|[.,!?]|(?:as|to|is|high|medium|low|due|again|please|now|back|instead)\b))",
    _FLAGS,
)
_SEVERAL_TASKS = re.compile(r"\b(?:them|both|these|those)\b", _FLAGS)


def start_turn(message: str, history: list[dict], read_only_because: str | None = None) -> Turn:
    """Works out what the user's words refer to. Only their own words, and what they were just shown, unlock a task."""
    last = history[-1] if history else {"open": [], "focus": [], "answer": ""}
    requests = [message]
    is_new = looks_like_read(message) or asks_for_change(message) or _NO.fullmatch(message)
    bare_ids: list[int] = []
    agrees = False
    if last["open"] and not is_new:  # a reply to the assistant's question
        requests = [*last["open"][-2:], message]
        reply = without_polite_words(message)
        if _ONLY_IDS.fullmatch(reply):
            bare_ids = [int(number) for number in re.findall(r"\d+", reply)]
        agrees = bool(_YES.fullmatch(message))
        if agrees and (proposal := _PROPOSAL.search(last["answer"])):
            requests.append(proposal[1])  # the user agreed to exactly these words

    words = "\n".join(requests)
    allowed = {*bare_ids, *ids_in(words)}
    if not allowed:
        focus = last["focus"]
        if (len(focus) == 1 and (agrees or _ONE_TASK.search(words))) or _SEVERAL_TASKS.search(words):
            allowed = set(focus)
    return Turn(message, read_only_because, history=history, words=words, requests=requests, allowed_ids=allowed)


def _focus(turn: Turn) -> list[int]:
    """The tasks this turn was about: the changed ones, else the ones it showed, else the same as before."""
    if turn.needs_confirmation:
        return [turn.needs_confirmation["task"]["id"]]
    changed, shown, partial = [], [], False
    for call in turn.tool_calls:
        result = call.get("result")
        if not result:
            continue
        if call["name"] == "delete_task":
            return []
        if call["name"] == "list_tasks":
            shown += [task["id"] for task in result["tasks"]]
            partial = partial or result["total"] > len(result["tasks"])
        else:
            (shown if call["name"] == "get_task" else changed).append(result["id"])
    if changed or shown:
        return list(dict.fromkeys(changed or ([] if partial else shown)))
    return turn.history[-1]["focus"] if turn.history else []


def _waits_for_reply(turn: Turn, answer: str) -> bool:
    codes = [call.get("error", {}).get("code") for call in turn.tool_calls]
    return bool(turn.question) or answer.endswith("?") or "AMBIGUOUS_REFERENCE" in codes or "MISSING_ID" in codes


def add_turn(turn: Turn, answer: str, said: str) -> list[dict]:
    """The history with this turn at the end, shortened when it has grown too long."""
    # Typing "yes" to a pending deletion only shows the Confirm button again.
    waits = turn.needs_confirmation or _waits_for_reply(turn, answer)
    record = {"user": said, "answer": answer, "focus": _focus(turn), "open": turn.requests if waits else []}
    return shrink([*turn.history, record])


def shrink(history: list[dict]) -> list[dict]:
    """Over the limit, older answers are cut short first. If that is not enough, the oldest turns are dropped."""

    def size() -> int:
        return sum(len(item["user"]) + len(item["answer"]) for item in history)

    history = list(history)
    for index in range(len(history) - FULL_TURNS):
        if size() <= MAX_CHARS:
            break
        item = history[index]
        if len(item["answer"]) > SHORT_ANSWER:
            history[index] = {**item, "answer": item["answer"][:SHORT_ANSWER] + " ... (shortened)"}
    while len(history) > 1 and size() > MAX_CHARS:
        history.pop(0)
    return history


def to_messages(history: list[dict]) -> list[dict]:
    """Earlier turns as plain messages for the model."""
    return [
        {"role": role, "content": [{"type": "text", "text": item[name]}]}
        for item in history
        for role, name in (("user", "user"), ("assistant", "answer"))
    ]
