"""Checks on the user's own words. They decide what the model is allowed to change, whatever the model says."""

import re

_FLAGS = re.IGNORECASE | re.ASCII

_POLITE = re.compile(
    r"^(?:(?:please|hey|hi|hello|ok|okay|also|so|can you|could you|would you|will you|i want to|i want you to|i need to"
    r"|i need you to|i'd like to|i would like to|let's)\b[\s,]*)+",
    _FLAGS,
)
_STARTS_LIKE_A_READ = re.compile(
    r"^\W*(?:show|list|display|view|find|search|get(?! rid\b)(?!.*\bout\b)|give me|see|know|read|open(?! an?\b)|summari[sz]e"
    r"|count|compare|tell|explain|describe|what|what's|whats|which|who|whose|when|where|why|how|is|are|was|were|do(?! not\b)"
    r"|does|did|has|should|would|will|may|(?:can|could)(?! task #?\d)|any|anything|there)\b",
    _FLAGS,
)
_FIELD = r"(?:due date|priority|description|title|deadline)"
_CHANGE_WORDS = {
    "create_task": re.compile(
        r"\b(creat(e|ing)|add|make|new|another|need|want|remind|forget|set up|start an?|open an?|note|log|track|schedule|to-?do)\b"
        r"|\btask\s*:",
        _FLAGS,
    ),
    "update_task": re.compile(
        r"\b(?:(?:updat|chang|modif|adjust|alter|edit|renam|rewrit|correct|replac|mark|mov|shift|push|postpon|delay|reschedul"
        r"|extend|rais|increas|decreas|lower|bump|escalat|upgrad|downgrad|complet|finish|clos|resolv|fix|start|begin|resum|paus"
        r"|reopen|re-open|tick|swap|switch|turn|assign|prioriti[sz]|clear|unset|wrap)\w*"
        r"|set|make|add|put|give|need(?:s|ed)?|done|did|ready|should be|check off)\b"
        rf"|\b(?:delet|remov|drop|rid)\w*\b.*\b{_FIELD}",
        _FLAGS,
    ),
    "delete_task": re.compile(
        r"\b((?:delet|remov|eras|discard|scrap|cancel)\w*|trash|get rid|drop|bin|clear|kill|throw|duplicate|out of|no longer"
        r"|(?:don't|do not) need)\b",
        _FLAGS,
    ),
}


def without_polite_words(text: str) -> str:
    text = _POLITE.sub("", text.strip())
    return re.sub(r"[\s,]*\b(?:please|thanks|thank you)[.!]*$", "", text, flags=_FLAGS).strip()


def looks_like_read(text: str) -> bool:
    return bool(_STARTS_LIKE_A_READ.search(without_polite_words(text)))


def _requests_change(tool: str, message: str) -> bool:
    """True when some part of the message asks for this kind of change, not a question or a lookup."""
    for part in re.split(r"[,;.!?\n]|\b(?:and|then|but)\b", message, flags=_FLAGS):
        # "completed tasks" describes tasks, it does not ask to complete them.
        words = re.sub(
            r"\b(?:completed|finished|done|closed|resolved)\s+(?:(?!the\b|my\b)[\w-]+\s+)?(?:tasks?|ones|items)\b(?!\s*#?\d)",
            "",
            part,
            flags=_FLAGS,
        )
        if part.strip() and not looks_like_read(part) and _CHANGE_WORDS[tool].search(words):
            return True
    return False


def asks_for_change(message: str) -> bool:
    return any(_requests_change(tool, message) for tool in _CHANGE_WORDS)


def may_write(tool: str, message: str, saw_task_text: bool) -> bool:
    """A question or a lookup never writes. Any other message may, but once the model has read task text, which can
    hold hidden instructions, the user's own words must also ask for this kind of change."""
    return (not saw_task_text and not looks_like_read(message)) or _requests_change(tool, message)


_NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"]


def digits_for_words(text: str) -> list[str]:
    return [str(_NUMBER_WORDS.index(word)) for word in re.findall("[a-z]+", text.lower()) if word in _NUMBER_WORDS]


_NUMBER = r"#?\d+(?!\d|[.\-/:]\d|\s*(?:days?|weeks?|months?|hours?|minutes?|others?|more|in total|%)(?!\w))"
_ID_LIST = rf"({_NUMBER}(?:\s*(?:,|and|&|or)\s*(?:task\s*)?{_NUMBER})*)"
_ID_PATTERNS = [
    # "tasks: 4" is a count, "task: 4" and "tasks 4" are ids.
    re.compile(rf"\b(?:tasks[ \t]+|(?:task|ids?|number)[ \t]*:?[ \t]*){_ID_LIST}", _FLAGS),
    re.compile(r"(#\d+)\b", _FLAGS),
    re.compile(
        r"\b(?:delete|remove|update|change|complete|finish|close|mark|show|get|open|start|reopen|edit|move|set|rename|make"
        rf"|raise|lower)\s+{_ID_LIST}(?!\s+(?:\w+\s+)?tasks?\b)",
        _FLAGS,
    ),
]
_SPELLED_ID = re.compile(rf"\b(task\s+)({'|'.join(_NUMBER_WORDS)})\b", _FLAGS)


def ids_in(message: str) -> list[int]:
    """Task ids in a text: "task 3", "task three", "tasks 3 and 4", "#3", "delete 3". Not dates, decimals or counts."""
    text = _SPELLED_ID.sub(lambda match: match[1] + str(_NUMBER_WORDS.index(match[2].lower())), message)
    found = [
        int(number)
        for pattern in _ID_PATTERNS
        for match in pattern.finditer(text)
        for number in re.findall(r"\d+", match[1], re.ASCII)
    ]
    return list(dict.fromkeys(found))


def user_filters(args: dict, message: str) -> dict:
    """The part of a lookup that comes from the user's words. Anything else is the model narrowing the search by itself."""
    text = message.lower()

    def has(word: str) -> bool:
        return bool(re.search(rf"(?<!\w){re.escape(word)}", text))

    filters = {}
    words = [word for word in str(args.get("q") or "").lower().split() if has(word)]
    if words:
        filters["q"] = " ".join(words)
    for name in ("status", "priority"):
        value = args.get(name)
        if value and has(str(value).replace("_", " ")):
            filters[name] = value
    if args.get("dueBefore") and re.search(r"\b(due|overdue|late|before|by)\b", text):
        filters["dueBefore"] = args["dueBefore"]
    return filters
