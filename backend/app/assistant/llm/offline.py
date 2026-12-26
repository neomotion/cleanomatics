"""NOT an LLM. A small rule-based planner with the same interface as the Gemini client, so the app and its tests
run without an API key, and reads keep working when the model is down.

One rule keeps it honest: it recognises a few command shapes, and every meaningful word must fit the shape.
If anything is left over, it asks instead of acting on the part it understood.
"""

import json
import re
from collections.abc import Callable
from dataclasses import dataclass
from datetime import date

from app.assistant.dates import NAMED_DATE, add_days, parse_named_date
from app.assistant.guards import asks_for_change, ids_in, looks_like_read, without_polite_words
from app.assistant.retrieval import tokenize


def _rx(pattern: str, flags: int = 0) -> re.Pattern:
    return re.compile(pattern, re.IGNORECASE | re.ASCII | flags)


DAY_NAMES = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
DATE = (
    rf"(\d{{4}}-\d{{2}}-\d{{2}}|today|tomorrow|(?:(?:next|this|on) )?(?:{'|'.join(DAY_NAMES)})|{NAMED_DATE})(?![-\w])"
)
PRIORITY = "(high|medium|low)"
ASKS_ADVICE = _rx(
    r"\b(what|which)\s+priority\b|\bpriority\s+(it|this)\s+should\b|\b(suggest|recommend|right|correct)\b.*\bpriority\b"
)
ASKS_RULE = _rx(
    r"\b(should|means?|difference|happens?|polic(y|ies)|rules?|how (do|to|can|long|often)|why|define|definition|explain"
    r"|guidelines?|allowed|default)\b"
)
NOT_UNDERSTOOD = (
    "I am not sure I understood that, so nothing was changed. Please ask for one change to one task, "
    'for example "set task <id> to high" or "delete task <id>".'
)
BAD_DATE = "I did not understand the due date. Please write it as YYYY-MM-DD."


# ---------- plans: what one message asks for ----------


@dataclass
class Ask:
    question: str


@dataclass
class Calls:
    calls: list[tuple[str, dict]]
    guessed: str | None = None  # a search word we were not sure about


@dataclass
class Create:
    fields: dict
    wants_advice: bool


@dataclass
class Find:
    """Look a task up by its words, then act on it only if exactly one matches."""

    words: str
    act: Callable[[int], tuple[str, dict]]
    verb: str


def _resolve_date(text: str, today: str) -> str:
    """Raises ValueError for a day that does not exist."""
    word = re.sub(r"^(next|this|on) ", "", text.lower())
    if re.match(r"[0-9]{4}-", word):
        return date.fromisoformat(word).isoformat()
    if word == "today":
        return today
    if word == "tomorrow":
        return add_days(today, 1)
    if word in DAY_NAMES:
        return add_days(today, (DAY_NAMES.index(word) - date.fromisoformat(today).weekday()) % 7 or 7)
    year, month_day = parse_named_date(word)
    if not year:
        year = today[:4] if today[:4] + month_day >= today else str(int(today[:4]) + 1)
    return date.fromisoformat(year + month_day).isoformat()


def _take(text: str, pattern: re.Pattern) -> tuple[re.Match | None, str]:
    """Removes the first match from a text. Returns (match or None, remaining text)."""
    match = pattern.search(text)
    return match, f"{text[: match.start()]} {text[match.end() :]}" if match else text


def _unquote(text: str) -> str:
    quoted = re.fullmatch(r'["“]([^"“”]+)["”]', text.strip())
    return quoted[1] if quoted else text.strip()


# ---------- create ----------

CREATE = _rx(
    r"^(?:(?:create|add|make|log|open|new|set up|i need|i want)\s+)(?:me\s+)?(?:an?\s+|another\s+)?(?:new\s+)?"
    r"(?:(high|medium|low)[- ]priority\s+)?(?:task|to-?do|reminder)\b(?!\s*#?\d)\s*"
    r"(?:(?:to|for|called|named|titled|about)\b|:)?\s*(.*)$",
    re.DOTALL,
)
ADVICE_CLAUSE = _rx(
    r"[\s,;.]*\b(?:(?:and|then|also)\s+)*(?:tell|let|explain|suggest|recommend|advise|what|which|decide)\b[^.]*\bpriority\b.*$",
    re.DOTALL,
)
SECOND_COMMAND = _rx(
    r"(^|\s)(?:and|then)\s+(?:(?:create|add|delete|remove|update|mark|set|close|show|list)\b.*\btasks?\b|an?other\b)"
)
# Details are read only from the end of the message, so "review low priority bugs" stays a title.
ENDINGS = [
    ("description", _rx(r'(?:,\s*|\s+)(?:and\s+)?with (?:the )?description\s*:?\s*["“]([^"”]+)["”]$')),
    ("dueDate", _rx(rf"(?:,\s*|\s+)(?:and\s+)?(?:due(?:\s+(?:date|on|by))*\s*:?|by)\s*{DATE}$")),
    (
        "priority",
        _rx(
            rf"(?:,\s*(?:and\s+)?(?:with\s+|as\s+|at\s+)?|\s+(?:and\s+)?(?:with|as|at)\s+)(?:an?\s+)?{PRIORITY}[- ]priority$"
        ),
    ),
    ("priority", _rx(rf"(?:,\s*|\s+)(?:and\s+|with\s+)?priority\s*(?:is|of|to|:|=)?\s*{PRIORITY}$")),
]


def _plan_create(command: str, message: str, today: str) -> Ask | Create | None:
    match = CREATE.search(_rx(r"^remind me (?:to|about)\b").sub("create a task to", command))
    if not match:
        return None
    title = match[2]
    wants_advice = bool(ASKS_ADVICE.search(command))
    if wants_advice:
        title = ADVICE_CLAUSE.sub("", title, count=1)
    if SECOND_COMMAND.search(title):
        return Ask("I can do one thing per message. Which part should I do first?")

    fields = {}
    found = True
    while found:
        title = re.sub(r"[\s.,;!?]+$", "", title)
        found = False
        for field, pattern in ENDINGS:
            ending = pattern.search(title)
            if ending:
                read = {"dueDate": lambda text: _resolve_date(text, today), "priority": str.lower}.get(field, str)
                fields[field] = read(ending[1])
                title = title[: ending.start()]
                found = True
    if match[1]:
        fields["priority"] = match[1].lower()

    title = _unquote(title)
    if not title:
        return Ask("What should the new task be about?")
    if _rx(r"\bdue\s+(?:on|by|next|in|this|the|end|\d)").search(title):
        return Ask(BAD_DATE)
    if _rx(r"\b(?:high|medium|low)[- ]priority$").search(title):
        return Ask('Is that priority part of the title? If not, write it after a comma, for example ", high priority".')
    if re.search(r'["“”]', title):
        return Ask("I am not sure where the title ends. Please send it without extra text around the quotes.")
    description = f'Requested through the assistant: "{message.strip()}"'
    return Create({"title": title[0].upper() + title[1:], "description": description, **fields}, wants_advice)


# ---------- update and delete ----------

STATUS_VERBS = [
    (_rx(r"^(?:complete|finish|close|resolve)\s+"), "completed"),
    (_rx(r"^(?:start|begin)\s+"), "in_progress"),
    (_rx(r"^re-?open\s+"), "pending"),
]
STATUS_WORDS = [
    (_rx(r"\bin[ _-]?progress\b"), "in_progress"),
    (_rx(r"\b(?:completed?|done|finished|closed)\b"), "completed"),
    (_rx(r"\bpending\b"), "pending"),
]
SET_VERB = _rx(
    r"^(?:set|change|update|mark|make|move|put|bump|raise|lower|upgrade|downgrade|reschedule|push|postpone)\s+"
)
DELETE_VERB = _rx(r"^(?:delete|remove|erase|trash|get rid of)\s+")
_CLEAR = r"^(?:delete|remove|clear|drop|unset|erase|get rid of)\s+"
CLEAR_DUE_DATE = _rx(_CLEAR + r"(?:the\s+)?due date\s+(?:of|from|on|for)\s+(.+)$")
CLEAR_ITS_DUE_DATE = _rx(_CLEAR + r"(.+?)['’]s\s+due date$")
SET_TEXT = _rx(r"^(?:set|change|update)\s+(?:the\s+)?(title|description)\s+(?:of|for)\s+(.+?)\s+to\s+(.+)$", re.DOTALL)
RENAME = _rx(r"^(rename)\s+(.+?)\s+to\s+(.+)$", re.DOTALL)
IS_NOW = _rx(r"^(.+?)\s+is\s+(?:now\s+)?(.+)$")
I_FINISHED = _rx(r"^i(?:['’]ve|\s+have)?\s+(?:finished|completed|closed)\s+(.+)$")
# Several tasks, a description by state, or a second instruction is not a name to search for.
UNCLEAR_NAME = _rx(
    r"[^\w\s-]|\d|\b(?:tasks?|all|every(?:thing)?|both|it|high|medium|low|pending|completed|overdue|and|then|or|if|not|to|as|is)\b"
)


@dataclass
class Change:
    target: int | str | None  # an id, words to search for, or None when it is not clearly one task
    fields: dict | None = None
    remove: bool = False
    has_values: bool = True


def _parse_target(text: str) -> int | str | None:
    """ "task 3" -> 3, "the vendor task" -> "vendor"."""
    reference = text.strip()
    if number := _rx(r"^(?:the\s+)?(?:task\s*)?(?:(?:number|id)\s*)?#?(\d+)$").search(reference):
        return int(number[1])
    if ids_in(reference) and _rx(r"^(?:the\s+)?task\s+[a-z]+$").search(reference):
        return ids_in(reference)[0]
    words = _rx(r"^(?:the|my|a|this|that)\b\s*").sub("", reference.lower())
    words = _rx(r"^task\s+(?:about|called|named)\b\s*|\s*\btask$|^task$").sub("", words).strip()
    return words if words and not UNCLEAR_NAME.search(words) else None


def _parse_values(text: str, today: str) -> dict | None:
    """ "high priority and completed" -> fields. None when any word is left over or two values compete."""
    rest = _rx(rf"\bfrom\s+(?:{PRIORITY}|pending|completed|in[ _-]progress)\b(?=.*\bto\b)").sub(" ", text, count=1)
    fields = {}
    found, rest = _take(rest, _rx(rf"\b{PRIORITY}\b"))
    if found:
        fields["priority"] = found[1].lower()
    for pattern, status in STATUS_WORDS:
        found, remaining = _take(rest, pattern)
        if found:
            fields["status"], rest = status, remaining
            break
    found, rest = _take(rest, _rx(rf"\b{DATE}"))
    if found:
        fields["dueDate"] = _resolve_date(found[1], today)
    leftover = _rx(r"\b(?:priority|status|due(?: date)?|the|its|to|as|be|is|and|by|on|for|with|of)\b|[,\s]+").sub(
        "", rest
    )
    return fields if fields and not leftover else None


def _parse_set(command: str, today: str) -> Change:
    """Splits a "set" command into the task and its new values."""
    rest = SET_VERB.sub("", command)
    # "the priority of task 4 to high", "priority for the vendor task to low"
    by_field = _rx(r"^(?:the\s+)?(priority|status|due date)\s+(?:of|for|on)\s+(.+?)\s+(?:to|as)\s+(.+)$").search(rest)
    # "task 4 to high", "4 high priority", "task 4 priority from low to high"
    by_id = _rx(r"^((?:the\s+)?(?:task\s*)?(?:number\s*)?#?\d+)(?![\d./-])['’]?s?\b[\s:]*(.*)$").search(rest)
    # "the vendor task to high", "the login task as completed"
    by_name = _rx(r"^(.+?)\s+(?:to|as)\s+(.+)$").search(rest)
    if by_field:
        target, values = by_field[2], by_field[3]
    elif by_id or by_name:
        target, values = (by_id or by_name).groups()
    else:
        target, values = rest, ""
    return Change(_parse_target(target), _parse_values(values, today), has_values=bool(values.strip()))


def _parse_change(command: str, today: str) -> Change | None:
    if text := SET_TEXT.search(command) or RENAME.search(command):
        value = _unquote(text[3])
        # An unquoted text that goes on with another instruction cannot be split safely.
        goes_on = _rx(r"\band\b.*\b(?:priority|status|due|title|description|task|mark|set|close)\b").search(value)
        if re.search(r'["“”]', value) or (value == text[3].strip() and goes_on):
            return None
        field = "description" if text[1].lower() == "description" else "title"
        return Change(_parse_target(text[2]), {field: value})
    if clear := CLEAR_DUE_DATE.search(command) or CLEAR_ITS_DUE_DATE.search(command):
        return Change(_parse_target(clear[1]), {"dueDate": None})
    if DELETE_VERB.search(command):
        return Change(_parse_target(DELETE_VERB.sub("", command)), remove=True)
    for verb, status in STATUS_VERBS:
        if verb.search(command):
            return Change(_parse_target(verb.sub("", command)), {"status": status})
    if SET_VERB.search(command):
        return _parse_set(command, today)
    if finished := I_FINISHED.search(command):
        return Change(_parse_target(finished[1]), {"status": "completed"})
    if is_now := IS_NOW.search(command):
        return Change(_parse_target(is_now[1]), _parse_values(is_now[2], today))
    return None


def _plan_change(command: str, today: str) -> Ask | Calls | Find:
    change = _parse_change(command, today)
    if change and _rx(r"^\w+(?:\s+(?:it|the task|task|my task))?$").search(command):
        return Ask("Which task do you mean? Please give its id and what you want to do with it.")
    if change and isinstance(change.target, int) and not change.has_values:
        return Ask(
            "What should I change: title, description, status, priority or due date? Please repeat the task id with it."
        )
    if not change or change.target is None or not (change.remove or change.fields):
        return Ask(NOT_UNDERSTOOD)

    def act(task_id: int) -> tuple[str, dict]:
        if change.remove:
            return "delete_task", {"id": task_id}
        return "update_task", {"id": task_id, "fields": change.fields}

    if isinstance(change.target, int):
        return Calls([act(change.target)])
    return Find(change.target, act, "delete" if change.remove else "update")


# ---------- lists ----------

STARTS_A_LIST = _rx(
    r"^(?:show|list|display|find|search|see|view|give me|get|what|what's|whats|which|any|anything|how many|do i have"
    r"|are there|is there|my|all|high|medium|low|pending|completed|overdue|unfinished|open|tasks)\b"
)
STILL_OPEN = _rx(
    r"\b(?:unfinished|incomplete|open|(?:not|except|excluding|without|other than)(?: the)? (?:completed|done|finished)"
    r"(?: ones| tasks)?)\b"
)
LIST_FILLER = _rx(
    r"\b(?:show|list|display|find|search|see|view|give|get|me|what|what's|whats|which|any|anything|how|many|do|i|we|have|has"
    r"|are|is|there|that|the|a|an|all|every|my|our|of|for|in|with|and|or|still|currently|now|right now|please|tasks?|priority"
    r"|priorities|status|due|work)\b"
)


def _leftover(text: str) -> str:
    return re.sub(r"[\s,.!?]+", " ", LIST_FILLER.sub(" ", text)).strip()


def _plan_list(command: str, today: str) -> Ask | Calls | None:
    text = re.sub(r"\s+and\s+(?:explain|tell|what|how|why)\b.*$", "", command.lower())  # answered from the guides
    text = re.sub(r"\bto-?dos?\b", "tasks", text)
    text = re.sub(r"\b(high|medium|low)-priority\b", r"\1 priority", text)
    if not STARTS_A_LIST.search(text) or not re.search(r"\b(?:tasks|overdue|late|due)\b", text):
        return None
    if re.search(r"^\w+\s+(?:me\s+)?(?:how|what|the \w+ polic)", text):
        return None

    filters = {}
    found, rest = _take(text, _rx(r'\b(?:about|containing|mentioning|matching)\s+["“]?([\w -]+?)["”]?$'))
    if found:
        filters["q"] = found[1]
    if ASKS_RULE.search(rest):
        return None

    priorities = []
    while True:
        found, rest = _take(rest, _rx(r"\b(high|medium|low)\b"))
        if not found:
            break
        priorities.append(found[1])

    found, rest = _take(rest, STILL_OPEN)
    statuses = ["pending", "in_progress"] if found else []
    for pattern, status in STATUS_WORDS:
        found, rest = _take(rest, pattern)
        if found:
            statuses.append(status)

    next_monday = _resolve_date("monday", today)
    limits = [
        (r"\b(?:overdue|late)\b", lambda match: today),
        (r"\b(?:due )?this week\b", lambda match: next_monday),
        (r"\b(?:due )?next week\b", lambda match: add_days(next_monday, 7)),
        (rf"\b(?:due )?before {DATE}", lambda match: _resolve_date(match[1], today)),
        (rf"\b(?:due|by)(?: (?:on|by|until))? {DATE}", lambda match: add_days(_resolve_date(match[1], today), 1)),
    ]
    for pattern, limit in limits:
        found, remaining = _take(rest, _rx(pattern))
        if found:
            filters["dueBefore"], rest = limit(found), remaining
            break
    if "dueBefore" not in filters and re.search(r"\bdue\b", rest):
        return Ask(
            'I can only list tasks due before a date. Try "due this week", "overdue" or "due before" with a date '
            "written as YYYY-MM-DD."
        )

    # A word right before "tasks" is probably a search word: "show my login tasks".
    guess = None
    word = _rx(r"\b([a-z][\w-]*)\s+tasks\b").search(rest)
    if word and "q" not in filters and _leftover(word[1]):
        guess = filters["q"] = word[1]
        rest = f"{rest[: word.start()]}tasks{rest[word.end() :]}"
    if unknown := _leftover(rest):
        return Ask(
            f'I did not understand "{unknown}". I can filter tasks by status, priority, due date and words in their text.'
        )

    # A due date filter is about work still to do. list_tasks takes one status and one priority per call.
    if not statuses and "dueBefore" in filters:
        statuses = ["pending", "in_progress"]
    calls = []
    for priority in priorities or [None]:
        for status in statuses or [None]:
            chosen = {"priority": priority, "status": status}
            calls.append(("list_tasks", {name: value for name, value in chosen.items() if value} | filters))
    return Calls(calls, guess)


# ---------- the whole message ----------


def _plan_message(message: str, today: str) -> Ask | Calls | Create | Find:
    # "Can you delete task 3?" is a request, "mark task 3 as done?" is not.
    is_polite_request = _rx(r"^\W*(?:please\s+)?(?:can|could|would|will) you\b").search(message)
    command = without_polite_words(message).rstrip(" \t\r\n.!?" if is_polite_request else " \t\r\n.!")
    search = ("search_knowledge_base", {"query": message})
    if not command or _rx(r"^(?:hi|hello|hey|thanks|thank you|help)\W*$").search(command):
        return Ask("What would you like to do with your tasks?")
    if _rx(r"^what can you do\b").search(command):
        return Calls([("search_knowledge_base", {"query": "What can the assistant do?"})])
    if _rx(r"^(?:yes|confirm|ok|sure|(?:ok )?do it)\W*$").search(command):
        return Ask(
            "There is nothing to confirm in this message. To confirm a deletion, use the Confirm button next to it. "
            "What would you like to do?"
        )

    if create := _plan_create(command, message, today):
        return create
    if asks_for_change(command) or (not looks_like_read(command) and _parse_change(command, today)):
        return _plan_change(command, today)

    asks_rule = bool(ASKS_RULE.search(command))
    if ids := ids_in(command):
        reads = [("get_task", {"id": task_id}) for task_id in ids[:5]]
        return Calls([search, *reads] if asks_rule else reads)
    listing = _plan_list(command, today)
    if isinstance(listing, Calls) and asks_rule:
        listing.calls.insert(0, search)
    return listing or Calls([search])


# ---------- steps that depend on earlier results ----------


def _priority_from_guide(title: str, results: list[dict]) -> str:
    """Picks the level whose line in the priority guide shares the most words with the title; medium on a tie."""
    guide = next((item["text"] for item in results if item["docId"] == "priority-definitions"), "")
    words = set(tokenize(title)) - {"fix"}  # starts most titles, says nothing about urgency
    scores = {"high": 0, "medium": 0, "low": 0}
    for level, text in re.findall(r"^- (High|Medium|Low): (.+)$", guide, re.MULTILINE):
        scores[level.lower()] = len(words & set(tokenize(text)))
    best = [level for level, score in scores.items() if score == max(scores.values())]
    return best[0] if len(best) == 1 else "medium"


def _next_calls(plan: Ask | Calls | Create | Find, done: list[dict]) -> list[tuple[str, dict]]:
    """done holds the results so far as {"failed", "output"}, oldest first. No calls means: finished."""

    def ask(question: str) -> list[tuple[str, dict]]:
        return [("ask_user", {"question": question})]

    if isinstance(plan, Ask):
        return ask(plan.question)
    if done and done[-1]["failed"]:
        return []
    last = done[-1]["output"] if done else None

    if isinstance(plan, Calls):
        if not done:
            return plan.calls
        if plan.guessed and len(done) == len(plan.calls) and all(item["output"].get("total") == 0 for item in done):
            return ask(
                f'No matching task contains "{plan.guessed}". If that was not a search word, please rephrase the request.'
            )
        return []

    if isinstance(plan, Create):
        if last and "results" not in last:
            return []  # the task was created
        if not plan.wants_advice:
            return [("create_task", plan.fields)]
        if not last:
            return [("search_knowledge_base", {"query": f"{plan.fields['title']} priority high medium low"})]
        if not last["results"] and len(done) == 1:
            return [("search_knowledge_base", {"query": "high medium low priority"})]
        priority = _priority_from_guide(plan.fields["title"], last["results"])
        return [("create_task", {"priority": priority, **plan.fields})]

    if not last:
        return [("list_tasks", {"q": plan.words})]
    if len(done) > 1:
        return []
    if last["total"] == 1:
        return [plan.act(last["tasks"][0]["id"])]
    if not last["total"]:
        return ask(f'I found no task containing "{plan.words}". Which task id should I {plan.verb}?')
    options = "\n".join(
        f"- Task {task['id']}: {task['title']} ({task['status'].replace('_', ' ')})" for task in last["tasks"][:10]
    )
    return ask(
        f'{last["total"]} tasks contain "{plan.words}":\n{options}\nNothing was changed. Which task id should I {plan.verb}?'
    )


def _is_text(entry: dict) -> bool:
    return entry["role"] == "user" and entry["content"][0]["type"] == "text"


class OfflinePlanner:
    mode = "offline"

    async def next(self, system: str, messages: list[dict], tools: list[dict]) -> list[dict]:
        # It only understands complete requests, so it reads the current turn and leaves the earlier chat out.
        start = max(i for i, entry in enumerate(messages) if len(entry["content"]) == 2 and _is_text(entry))
        messages = messages[start:]
        date_block, message_block = messages[0]["content"]
        today = re.search(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", date_block["text"])[0]
        try:
            plan = _plan_message(message_block["text"], today)
        except (ValueError, OverflowError):  # a date that does not exist, such as 2027-02-30
            plan = Ask(BAD_DATE)
        done = [
            {"failed": block.get("is_error", False), "output": json.loads(block["content"])}
            for entry in messages[1:]
            if entry["role"] == "user"
            for block in entry["content"]
        ]
        return [
            {"type": "tool_use", "id": f"offline_{len(messages)}_{index}", "name": name, "input": arguments}
            for index, (name, arguments) in enumerate(_next_calls(plan, done))
        ]
