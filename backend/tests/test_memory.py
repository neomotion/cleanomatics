"""Chat memory: follow-ups work, facts are still looked up, and an old request or a guess never changes a task."""

import asyncio
from uuid import uuid4

import pytest

from app.assistant import agent
from app.assistant.agent import GRAPH, handle_chat
from app.assistant.llm.gemini import _to_steps
from app.assistant.memory import FULL_TURNS, MAX_CHARS, shrink, start_turn
from app.services.task_service import get_task
from tests.conftest import chat, codes, find
from tests.test_assistant_guards import HANG, Script, guide, read, say, use


class Chat:
    """One conversation. Each send() scripts the model for that turn."""

    def __init__(self):
        self.id = str(uuid4())

    def send(self, message, *steps, **options):
        self.llm = Script(*steps)
        return chat(message, llm=self.llm, conversation_id=self.id, **options)

    def seen(self):
        """Everything the model was sent first in the latest turn, as (role, text)."""
        return [(entry["role"], entry["content"][-1]["text"]) for entry in self.llm.requests[0]]


def update(task_id, **fields):
    return use(("update_task", {"id": task_id, "fields": fields}))


def ask_user(question):
    return use(("ask_user", {"question": question}))


VENDOR = 'Task 6 is "Review the vendor contract".'


def test_the_model_sees_the_earlier_turns_of_the_same_chat_only():
    one = Chat()
    one.send("Show task 6", read(6), say(VENDOR))
    one.send("Show task 3", read(3), say("Here is task 3."))
    assert one.seen() == [("user", "Show task 6"), ("assistant", VENDOR), ("user", "Show task 3")]
    other = Chat()
    other.send("Show task 3", read(3), say("Here is task 3."))
    assert len(other.seen()) == 1


def test_without_a_conversation_id_nothing_is_remembered():
    before = len(GRAPH.checkpointer.storage)
    chat("Show task 6", llm=Script(read(6), say(VENDOR)))
    assert len(GRAPH.checkpointer.storage) == before


def test_it_means_the_task_that_was_just_shown():
    talk = Chat()
    talk.send("Show task 6", read(6), say(VENDOR))
    response = talk.send("Set it to low", update(6, priority="low"), say("Set task 6 to low priority."))
    assert response["answer"] == "Set task 6 to low priority."
    assert get_task(6)["priority"] == "low"


def test_it_never_unlocks_any_other_task():
    talk = Chat()
    talk.send("Show task 6", read(6), say(VENDOR))
    assert codes(talk.send("Set it to low", update(5, priority="low"), say("ok"))) == ["MISSING_ID"]
    assert get_task(5)["priority"] == "high"


def test_it_is_refused_when_several_tasks_were_shown_but_them_is_allowed():
    talk = Chat()
    talk.send("Show low tasks", use(("list_tasks", {"priority": "low"})), say("Tasks 4 and 7."))
    assert codes(talk.send("Mark it as completed", update(4, status="completed"), say("ok"))) == ["MISSING_ID"]
    talk = Chat()
    talk.send("Show low tasks", use(("list_tasks", {"priority": "low"})), say("Tasks 4 and 7."))
    both = [("update_task", {"id": task_id, "fields": {"status": "completed"}}) for task_id in (4, 7)]
    assert codes(talk.send("Mark them as completed", use(*both), say("Updated tasks 4 and 7."))) == ["ok", "ok"]


def test_a_number_answers_the_question_which_task():
    talk = Chat()
    talk.send("Mark the login task as completed", use(("list_tasks", {"q": "login"})), ask_user("Task 1 or task 2?"))
    response = talk.send("2", update(2, status="completed"), say("Task 2 is now completed."))
    assert response["answer"] == "Task 2 is now completed."
    assert get_task(2)["status"] == "completed"


def test_a_missing_value_can_follow_in_the_next_message():
    talk = Chat()
    talk.send("Change the priority of task 4", ask_user("Which priority should it have?"))
    assert codes(talk.send("high", update(4, priority="high"), say("Task 4 is now high priority."))) == ["ok"]


def test_yes_agrees_to_exactly_what_was_proposed():
    talk = Chat()
    proposal = "Do you want me to set task 6 to high priority?"
    talk.send("Should task 6 be high priority?", read(6), ask_user(proposal))
    assert codes(talk.send("yes please", update(5, priority="low"), say("ok"))) == ["MISSING_ID"]
    talk = Chat()
    talk.send("Should task 6 be high priority?", read(6), ask_user(proposal))
    assert codes(talk.send("yes please", update(6, priority="high"), say("Task 6 is now high priority."))) == ["ok"]


@pytest.mark.parametrize("reply", ["no", "never mind", "Show my tasks", "What is overdue?"])
def test_other_replies_do_not_run_the_open_request(reply):
    talk = Chat()
    talk.send("Mark task 4 as completed or not", ask_user("Do you want me to mark task 4 as completed?"))
    before = find()
    response = talk.send(reply, update(4, status="completed"), say("Task 4 is now completed."))
    assert codes(response) == ["WRITE_NOT_REQUESTED"]
    assert find() == before


@pytest.mark.parametrize("message", ["thanks", "ok", "yes", "great", "Show my tasks"])
def test_an_earlier_request_is_never_run_again(message):
    talk = Chat()
    create = use(("create_task", {"title": "Call the bank", "description": "Call the bank"}))
    talk.send("Create a task to call the bank", create, say("Created task 9: Call the bank."))
    assert codes(talk.send(message, create, say("Created task 10."))) == ["WRITE_NOT_REQUESTED"]
    assert len(find()) == 9


def test_task_and_guide_facts_are_not_answered_from_memory():
    talk = Chat()
    talk.send("Is task 6 done?", read(6), say("Task 6 is in progress."))
    for stale in ("Task 6 is in progress [chat].", "It is due 2026-12-28 [chat].", "Refunds take 30 days [chat]."):
        assert "can't verify" in talk.send("And now?", say(stale))["answer"]
    talk.send("What is the default priority?", guide("default priority"), say("Medium [priority-definitions]."))
    assert "can't verify" in talk.send("What was that again?", say("Medium is the default."))["answer"]


def test_a_question_about_the_chat_is_answered_from_it():
    talk = Chat()
    talk.send("My name is Sam and I work on the vendor contract", ask_user("What would you like to do?"))
    assert talk.send("What is my name?", say("Your name is Sam [chat]."))["answer"] == "Your name is Sam."
    made_up = talk.send("What did I say first?", say("You asked about elephants [chat]."))["answer"]
    assert "elephants" not in made_up
    assert "My name is Sam" in made_up


def test_a_change_cannot_be_claimed_from_memory():
    talk = Chat()
    talk.send("Set task 6 to low", update(6, priority="low"), say("Set task 6 to low priority."))
    answer = talk.send("Set it to low again", say("Set task 6 to low priority [chat]."))["answer"]
    assert "Set task 6" not in answer


def test_delete_still_needs_the_button_and_the_deleted_task_is_forgotten():
    talk = Chat()
    pending = talk.send("Delete task 7", use(("delete_task", {"id": 7})), say("ok"))["needsConfirmation"]
    again = talk.send("yes", use(("delete_task", {"id": 7})), say("Deleted."))
    assert again["needsConfirmation"]["task"]["id"] == 7
    assert "Nothing has been deleted yet" in again["answer"]
    assert get_task(7)
    assert codes(talk.send("yes", use(("delete_task", {"id": 5})), say("Deleted."))) == ["MISSING_ID"]
    talk.send("", confirm=True, pending_action_id=pending["pendingActionId"])
    assert len(find()) == 7
    response = talk.send("Mark it as completed", update(7, status="completed"), say("ok"))
    assert codes(response) == ["MISSING_ID"]
    assert ("user", "(pressed Confirm)") in talk.seen()


def test_a_repeated_refusal_is_shown_once():
    refused = update(4, status="completed")
    answer = Chat().send("Show my tasks", refused, refused, refused, say("ok"))["answer"]
    assert answer.count("nothing was changed") == 1


def test_a_fallback_turn_is_remembered_and_stays_read_only(monkeypatch):
    talk = Chat()
    talk.send("Show task 6", read(6), say(VENDOR))
    monkeypatch.setenv("ASSISTANT_DEADLINE_MS", "50")
    response = talk.send("Set it to low", HANG)
    assert response["mode"] == "fallback"
    assert get_task(6)["priority"] == "medium"
    monkeypatch.setenv("ASSISTANT_DEADLINE_MS", "2000")
    talk.send("Show task 3", read(3), say("Here is task 3."))
    assert len(talk.seen()) == 5


def test_a_long_chat_is_shortened_then_cut_but_the_newest_turns_stay_whole():
    def turn(number, length):
        return {"user": f"question {number}", "answer": "x" * length, "focus": [], "open": []}

    assert shrink([turn(1, 1000)]) == [turn(1, 1000)]
    history = []
    for number in range(100):
        history = shrink([*history, turn(number, 2000)])
        assert sum(len(item["user"]) + len(item["answer"]) for item in history) <= MAX_CHARS
    assert [item["answer"] for item in history[-FULL_TURNS:]] == ["x" * 2000] * FULL_TURNS
    assert history[0]["answer"].endswith("(shortened)")
    assert history[-1]["user"] == "question 99"


def test_only_the_latest_memory_is_kept_and_old_chats_are_forgotten(monkeypatch):
    monkeypatch.setattr(agent, "MAX_CHATS", 2)
    chats = [Chat() for _ in range(3)]
    for talk in chats:
        for _ in range(3):
            talk.send("Show task 6", read(6), say(VENDOR))
    storage = GRAPH.checkpointer.storage
    assert chats[0].id not in storage
    assert [len(storage[talk.id][""]) for talk in chats[1:]] == [1, 1]


async def _two_at_once(chat_id):
    scripts = [Script(read(number), say(f"Here is task {number}.")) for number in (3, 6)]
    await asyncio.gather(
        *(
            handle_chat(f"Show task {number}", llm=llm, conversation_id=chat_id)
            for number, llm in zip((3, 6), scripts, strict=True)
        )
    )


def test_two_messages_at_once_are_both_remembered():
    talk = Chat()
    asyncio.run(_two_at_once(talk.id))
    talk.send("Show task 5", read(5), say("Here is task 5."))
    assert len(talk.seen()) == 5


def test_earlier_answers_have_the_format_the_api_expects():
    content = [{"type": "text", "text": "hi"}]
    assert _to_steps({"role": "assistant", "content": content}) == [{"type": "model_output", "content": content}]


@pytest.mark.parametrize("bad", ["", "x" * 101, 5])
def test_a_bad_conversation_id_is_refused(client, bad):
    response = client.post("/api/assistant/chat", json={"message": "hi", "conversationId": bad})
    assert response.status_code == 400
    assert response.json()["error"]["details"][0]["field"] == "conversationId"


@pytest.mark.parametrize("reply", ["yes, but task 5", "yes delete the other", "3 days", "not 4"])
def test_a_reply_that_is_not_a_plain_yes_or_id_unlocks_only_what_it_names(reply):
    last = {"user": "x", "answer": "Do you want me to complete task 4?", "focus": [], "open": ["finish the report"]}
    assert 4 not in start_turn(reply, [last]).allowed_ids
