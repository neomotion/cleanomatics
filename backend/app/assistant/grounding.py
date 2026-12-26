"""Checks the model's answer against the real results, and builds a plain answer from those results when it fails."""

import json
import re

from app.assistant.dates import add_days, dates_in
from app.assistant.guards import asks_for_change, digits_for_words, ids_in
from app.assistant.retrieval import tokenize
from app.assistant.tools import WRITE_TOOLS
from app.assistant.turn import Turn

CHAT_MARK = "[chat]"  # how the model cites the earlier messages
CANNOT_VERIFY = (
    "I can't verify that. I can only answer from the task guides and your task list, and neither of them covers it."
)

_FLAGS = re.IGNORECASE | re.ASCII
_CHANGED = "(created|added|updated|changed|marked|set|moved|renamed|closed|completed|reopened|deleted|removed)"
_ADVERBS = r"(?:(?:now|just|also|successfully)\s+)*"
# "I have updated task 3", or a sentence that starts with "Updated ..." or "Done".
_SAYS_IT_CHANGED = re.compile(
    rf"\b(?:I|we)(?:['’]ve|\s+have)?\s+{_ADVERBS}{_CHANGED}\b(?!\s+(?:nothing|no)\b)"
    r"|^\W*(created|added|updated|deleted|removed|renamed|marked|done)\b(?!:|\s+(?:by|on|at)\b)",
    _FLAGS,
)
# "Task 3 was updated" can also be history or a rule from a guide, so it counts only after a request for a change.
_SAYS_IT_WAS_CHANGED = re.compile(rf"\b(?:has been|have been|was|were)\s+{_ADVERBS}{_CHANGED}\b", _FLAGS)
_STATED_TITLE = re.compile(r"\btask\s+#?\d+[\s:(-]*[\"“]([^\"”]+)[\"”]", _FLAGS)
_STATED_STATUS = re.compile(
    r"\b(?:is|marked(?: as)?)\s+(?:(?:now|already|still|currently)\s+)*(?:marked\s+(?:as\s+)?)?(completed|pending|in progress)\b",
    _FLAGS,
)
_STATED_PRIORITY = re.compile(r"\bis\s+(?:(?:now|already|still|currently)\s+)*(high|medium|low) priority\b", _FLAGS)


def _succeeded(turn: Turn, *names: str) -> list[dict]:
    return [call for call in turn.tool_calls if call.get("result") and call["name"] in names]


def _writes_done(turn: Turn) -> list[dict]:
    return _succeeded(turn, "create_task", "update_task")


def open_failures(turn: Turn) -> list[dict]:
    """Failed calls that no later call made good."""

    def target(call: dict):
        return call["arguments"].get("id") or call["arguments"].get("title")

    def made_good(failed: dict, later: dict) -> bool:
        if later["name"] != failed["name"] or "error" in later:
            return False
        # A corrected call may differ, but only if the model saw the error first.
        saw_error = later["step"] > failed["step"] and failed["error"]["code"] in ("MISSING_ID", "VALIDATION_ERROR")
        return target(later) == target(failed) or saw_error

    return [
        call
        for index, call in enumerate(turn.tool_calls)
        if "error" in call and not any(made_good(call, later) for later in turn.tool_calls[index + 1 :])
    ]


def _has_unknown_date(turn: Turn, answer: str, today: str, sources: str) -> bool:
    """Dates may come from the results, the guides, the user, the model's own filters, or be around today."""
    known = {*dates_in(sources, any_case=True), *(add_days(today, days) for days in (-1, 0, 1))}
    for call in turn.tool_calls:
        for limit in dates_in(str(call["arguments"].get("dueBefore"))):
            try:
                known |= {limit, add_days(limit, -1)}
            except (ValueError, OverflowError):
                pass  # not a real date, so not a source
    this_year = int(today[:4])
    for found in dates_in(answer):
        if found.startswith("-"):
            if not any(item.endswith(found) for item in known):
                return True
        elif found not in known:
            user_gave_no_year = found[4:] in known and int(found[:4]) in (this_year, this_year + 1)
            if not user_gave_no_year:
                return True
    return False


def _contradicts_task(sentence: str, tasks: list[dict]) -> bool:
    """A sentence about one task must agree with that task's real title, status and priority."""
    ids = ids_in(sentence)
    seen = [task for task in tasks if ids and task["id"] == ids[0]]
    if len(ids) != 1 or not seen:
        return False
    latest = seen[-1]
    title = _STATED_TITLE.search(sentence)
    if title:
        stated = re.sub(r"[.,]$", "", title[1].lower())
        if not any(stated in task["title"].lower() for task in seen):
            return True
    status = _STATED_STATUS.search(sentence)
    if status and status[1].lower().replace(" ", "_") != latest["status"]:
        return True
    priority = _STATED_PRIORITY.search(sentence)
    return bool(priority and priority[1].lower() != latest["priority"])


def _claims_false_change(turn: Turn, sentence: str, writes: list[dict]) -> bool:
    active = _SAYS_IT_CHANGED.search(sentence)
    passive = _SAYS_IT_WAS_CHANGED.search(sentence)
    if not (active or passive) or re.search(
        r"\b(?:nothing|none|no \w+)\s+(?:has been|have been|was|were)\b", sentence, _FLAGS
    ):
        return False
    verb = ((active[1] or active[2]) if active else passive[1]).lower()
    is_delete = verb in ("deleted", "removed")
    about_this_turn = asks_for_change(turn.words) and not re.search(r"\[[a-z-]+\]", sentence)
    if not active and not about_this_turn and not (is_delete and ids_in(sentence)):
        return False
    if is_delete:
        return True  # nothing is ever deleted while the model is running
    if verb in ("created", "added"):
        return not any(call["name"] == "create_task" for call in writes)
    return not writes


def _has_unknown_number(answer: str, sources: str) -> bool:
    numbers = re.findall(r"[0-9]+", re.sub(r"(^|\s)[0-9]+[.)]\s", " ", answer))
    known = {*re.findall(r"[0-9]+", sources), *digits_for_words(sources)}
    from_dates = " ".join(dates_in(answer))
    return any(number not in known and number not in from_dates for number in numbers)


def find_problem(turn: Turn, text: str, today: str) -> str | None:
    """Returns why the model's answer cannot be trusted, or None when every checkable fact has a source."""
    answer = text
    if turn.question:  # an example in a question ('for example "set task 4 to high"') is not a fact
        answer = re.sub(r"\b(?:for example|e\.g\.|such as|like),?\s*[\"“][^\"”]*[\"”]", "", text, flags=_FLAGS)
    tasks = []
    for call in turn.tool_calls:
        if result := call.get("result"):
            tasks += result["tasks"] if "tasks" in result else [result.get("task", result)]
    guides = [item["text"] for item in turn.evidence]
    chat = _chat_text(turn)
    sources = "\n".join([turn.words, chat, today, json.dumps(tasks, ensure_ascii=False), *guides])

    mentioned = ids_in(answer)
    if not set(mentioned) <= {*(task["id"] for task in tasks), *ids_in(turn.words), *ids_in(chat), *turn.allowed_ids}:
        return "unknown_task_id"
    if _has_unknown_date(turn, answer, today, sources):
        return "unknown_date"

    known_docs = [item["docId"] for item in turn.evidence]
    cited = [
        doc for group in re.findall(r"\[([a-z0-9, -]+)\]", answer) for doc in re.split(r",\s*", group) if "-" in doc
    ]
    if not set(cited) <= set(known_docs):
        return "unknown_document"

    writes = _writes_done(turn)
    sentences = re.split(r"(?<=[.!?])\s+|\n", answer)
    if any(_contradicts_task(sentence, tasks) for sentence in sentences):
        return "contradicts_task"
    if any(_claims_false_change(turn, sentence, writes) for sentence in sentences):
        return "claimed_change_not_made"
    if any(call["result"]["id"] not in mentioned and call["result"]["title"] not in answer for call in writes):
        return "change_not_reported"

    if not turn.tool_calls:
        names_guide = any(doc in answer for doc in known_docs)
        declines = re.search(r"\b(?:can(?:'|’|no)t|unable to|not able to) (?:verify|confirm)\b", answer, _FLAGS)
        if known_docs and not turn.question and not names_guide and not declines:
            return "no_citation"
        # Only guide text is available here at most, so any other number ("within 24 hours") is made up.
        if _has_unknown_number(answer, sources):
            return "unknown_number"
    return None


# Words that talk about a chat. They need no source.
_CHAT_WORDS = set(
    tokenize(
        "ask asked asking said say told tell talk talked discuss discussed mention mentioned question questions message"
        " messages chat conversation earlier before previous previously first second third last then after start started"
        " began answer answered reply replied request requested want wanted call called name also so far"
    )
)


def _chat_text(turn: Turn) -> str:
    return "\n".join(f"{item['user']}\n{item['answer']}" for item in turn.history)


def answer_from_chat(turn: Turn, text: str, today: str) -> str:
    """For questions about the chat itself. The model's words are kept only when every one of them is in the chat.
    Task facts are never taken from here, because they may be out of date."""
    chat = f"{_chat_text(turn)}\n{turn.message}"
    known = {*tokenize(chat), *_CHAT_WORDS}
    states_task_fact = _STATED_STATUS.search(text) or _STATED_PRIORITY.search(text) or dates_in(text)
    if set(tokenize(text)) <= known and not states_task_fact and not _has_unknown_number(text, chat):
        return text
    asked = "\n".join(f"- {item['user']}" for item in turn.history[-10:])
    return f"I can't verify more than this. Earlier in this chat you wrote:\n{asked}"


# ---------- answers written by code ----------


def _facts(task: dict) -> str:
    due = f"due {task['dueDate']}" if task["dueDate"] else "no due date"
    return f"{task['priority']} priority, {task['status'].replace('_', ' ')}, {due}"


def _render_lists(calls: list[dict]) -> str:
    tasks = list({task["id"]: task for call in calls for task in call["result"]["tasks"]}.values())
    total = calls[0]["result"]["total"] if len(calls) == 1 else len(tasks)

    def values(name: str) -> list[str]:
        return list(dict.fromkeys(call["arguments"][name] for call in calls if call["arguments"].get(name)))

    filters = []
    if priorities := values("priority"):
        filters.append(f"{' or '.join(priorities)} priority")
    if statuses := values("status"):
        filters.append(" or ".join(statuses).replace("_", " "))
    if limits := values("dueBefore"):
        filters.append(f"due before {' or '.join(limits)}")
    if words := values("q"):
        filters.append('containing "' + '" or "'.join(words) + '"')
    suffix = f" ({', '.join(filters)})" if filters else ""
    if not tasks:
        return f"No tasks found{suffix}."
    shown = f", showing the first {len(tasks)}" if len(tasks) < total else ""
    lines = [f"- Task {task['id']}: {task['title']} ({_facts(task)})" for task in tasks]
    return "\n".join([f"Found {total} {'task' if total == 1 else 'tasks'}{suffix}{shown}:", *lines])


_ACTIONS = {
    "list_tasks": "read the task list",
    "get_task": "read the task",
    "create_task": "create the task",
    "update_task": "update the task",
    "delete_task": "delete the task",
}


def render_answer(turn: Turn) -> str:
    """Builds the answer from the real results only. Used offline and whenever the model's text is not safe to show."""
    parts = []
    for call in _writes_done(turn):
        task = call["result"]
        verb = "Created" if call["name"] == "create_task" else "Updated"
        parts.append(f'{verb} task {task["id"]}: "{task["title"]}" ({_facts(task)}).')
    if turn.needs_confirmation:
        task = turn.needs_confirmation["task"]
        parts.append(
            f'Do you want to delete task {task["id"]}: "{task["title"]}" ({_facts(task)})? This is permanent. '
            "Nothing has been deleted yet. Confirm to delete it, or cancel to keep it."
        )
    for call in open_failures(turn):
        parts.append(f"I could not {_ACTIONS[call['name']]}. {call['error']['message']}")

    # A list that only served to find the task to change is noise, unless the user asked to see it.
    changing = any(call["name"] in WRITE_TOOLS for call in turn.tool_calls)
    if not changing or re.search(r"\b(show|list|display)\b", turn.words, _FLAGS):
        if lists := _succeeded(turn, "list_tasks"):
            parts.append(_render_lists(lists))
        for call in _succeeded(turn, "get_task"):
            task = call["result"]
            author = "the assistant" if task["createdBy"] == "assistant" else "a user"
            parts.append(
                f'Task {task["id"]}: "{task["title"]}" ({_facts(task)}).\n{task["description"]}\n'
                f"Created {task['createdAt'][:10]} by {author}."
            )

    if turn.evidence:
        best = turn.evidence[0]
        parts.append(f'From the guide "{best["title"]}":\n{best["passage"]} [{best["docId"]}]')
    elif turn.retrieval:
        parts.append("The task guides do not cover the rest of your question, so I can't verify that part.")
    return "\n\n".join(dict.fromkeys(parts))  # the model may repeat a refused call
