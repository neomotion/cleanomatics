from dataclasses import dataclass, field


@dataclass
class Turn:
    """Everything that happened while answering one message."""

    message: str
    read_only_because: str | None = None
    history: list[dict] = field(default_factory=list)  # earlier turns of this chat
    words: str = ""  # the message, plus the request it replies to
    requests: list[str] = field(default_factory=list)  # the same words as a list
    step: int = 0  # which model call we are in
    tool_calls: list[dict] = field(default_factory=list)
    evidence: list[dict] = field(default_factory=list)
    retrieval: dict | None = None
    needs_confirmation: dict | None = None
    question: str | None = None
    write_results: dict[str, dict] = field(default_factory=dict)
    allowed_ids: set[int] = field(default_factory=set)
    candidates: list[dict] = field(default_factory=list)
