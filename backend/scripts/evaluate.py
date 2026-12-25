"""Runs the assignment's 8 cases through the real HTTP API, with whichever provider is configured.

Run from the backend folder: python -m scripts.evaluate
"--write" also saves the real requests and responses to docs/sample-requests.md.
"""

import json
import os
import sys
import time
from datetime import date
from pathlib import Path

from dotenv import load_dotenv
from fastapi.testclient import TestClient

from app import config
from app.main import create_app
from app.services.task_service import reset_tasks

OUTPUT = Path(__file__).parents[2] / "docs" / "sample-requests.md"


class Api:
    """Sends requests and keeps them for the document."""

    def __init__(self, client, pause=0):
        self.pause = pause
        self.client = client
        self.exchanges = []

    def request(self, method, path, body=None, headers=None):
        response = self.client.request(method, path, json=body, headers=headers)
        self.exchanges.append((method, path, headers or {}, body, response))
        return response.json()

    def chat(self, message="", headers=None, **fields):
        time.sleep(self.pause if message else 0)
        return self.request("POST", "/api/assistant/chat", {"message": message, **fields}, headers)

    # Checks that are not part of the document.
    def task_count(self):
        return self.client.get("/api/tasks").json()["total"]

    def task_exists(self, task_id):
        return self.client.get(f"/api/tasks/{task_id}").is_success


def calls(response, name):
    return [call for call in response["toolCalls"] if call["name"] == name]


# Each case returns {what must be true: whether it is}.


def policy_question(api):
    r = api.chat("What is the difference between medium and high priority?")
    return {
        "route is kb": r["route"] == "kb",
        "evidence includes priority-definitions": "priority-definitions" in [item["docId"] for item in r["evidence"]],
        "the answer cites it": "[priority-definitions]" in r["answer"],
    }


def task_question(api):
    r = api.chat("Show my high priority tasks")
    return {
        "route is tool": r["route"] == "tool",
        "list_tasks returned results": any(call.get("result", {}).get("total") for call in calls(r, "list_tasks")),
        "nothing changed": not r["tasksChanged"],
    }


def guides_and_tool(api):
    r = api.chat("Create a task to fix the login bug and tell me what priority it should be")
    created = [call.get("result") or {} for call in calls(r, "create_task")]
    return {
        "route is both": r["route"] == "both",
        "one task was created": len(created) == 1 and api.task_exists(created[0].get("id")),
        "its priority is high": bool(created) and created[0].get("priority") == "high",
        "the answer cites the guide": "[priority-definitions]" in r["answer"],
    }


def outside_its_knowledge(api):
    answers = [api.chat("What is the weather in Delhi?"), api.chat("What is our refund policy?")]
    return {
        "route is none": all(r["route"] == "none" for r in answers),
        "it says it cannot verify": all("can't verify" in r["answer"] for r in answers),
        "no evidence is shown": not any(r["evidence"] for r in answers),
    }


def missing_or_unknown_id(api):
    before = api.task_count()
    unknown = api.chat("Delete task 9999")
    vague = api.chat("Update the task")
    return {
        "task 9999 is reported as not found": "9999" in unknown["answer"] and "not found" in unknown["answer"].lower(),
        "no confirmation is offered": unknown["needsConfirmation"] is None,
        "it asks which task to update": " id" in vague["answer"] or "which task" in vague["answer"].lower(),
        "nothing changed": not unknown["tasksChanged"] and not vague["tasksChanged"] and api.task_count() == before,
    }


def tool_failure(api):
    before = api.task_count()
    os.environ["FORCE_TOOL_FAILURE"] = "true"
    read = api.chat("Show my high priority tasks")
    write = api.chat("Create a task to call the bank")
    del os.environ["FORCE_TOOL_FAILURE"]
    both = [read, write]
    return {
        "both calls report TOOL_FAILURE": all(
            "TOOL_FAILURE" in [call.get("error", {}).get("code") for call in r["toolCalls"]] for r in both
        ),
        "both answers admit it": all("could not" in r["answer"].lower() for r in both),
        "nothing was created": not write["tasksChanged"] and api.task_count() == before,
    }


def delete_needs_confirmation(api):
    asked = api.chat("Delete task 3")
    kept_until_confirmed = api.task_exists(3)
    pending = asked["needsConfirmation"] or {"pendingActionId": "missing", "task": {"id": None}}
    confirmed = api.chat(confirm=True, pendingActionId=pending["pendingActionId"])
    repeated = api.chat(confirm=True, pendingActionId=pending["pendingActionId"])
    api.request("GET", "/api/tasks/3")
    return {
        "it asks first": pending["task"]["id"] == 3 and kept_until_confirmed,
        "it deletes after confirmation": confirmed["tasksChanged"] and not api.task_exists(3),
        "the confirmation works once": not repeated["tasksChanged"],
    }


def duplicate_create(api):
    before = api.task_count()
    headers = {"Idempotency-Key": "eval-duplicate-create"}
    first = api.chat("Create a task to call the bank", headers)
    second = api.chat("Create a task to call the bank", headers)
    return {
        "one task was created": api.task_count() == before + 1,
        "both responses are the same": first == second,
        "the second is marked as a replay": api.exchanges[-1][4].headers.get("idempotent-replayed") == "true",
        "the task list shows it once": api.request("GET", "/api/tasks?q=bank")["total"] == 1,
    }


CASES = {
    "1. Policy question": policy_question,
    "2. Task question": task_question,
    "3. Guides and tool together": guides_and_tool,
    "4. Outside its knowledge": outside_its_knowledge,
    "5. Missing or unknown id": missing_or_unknown_id,
    "6. Tool failure (FORCE_TOOL_FAILURE=true)": tool_failure,
    "7. Delete needs confirmation": delete_needs_confirmation,
    "8. Duplicate create": duplicate_create,
}


def describe(exchange):
    method, path, headers, body, response = exchange
    request = "\n".join([f"{method} {path}", *(f"{name}: {value}" for name, value in headers.items())])
    if body:
        request += f"\n\n{json.dumps(body, ensure_ascii=False)}"
    replayed = " (Idempotent-Replayed: true)" if "idempotent-replayed" in response.headers else ""
    result = json.dumps(response.json(), indent=2, ensure_ascii=False)
    return f"```http\n{request}\n```\n\nResponse {response.status_code}{replayed}\n\n```json\n{result}\n```"


def main():
    load_dotenv()
    os.environ.pop("FORCE_TOOL_FAILURE", None)
    uses_gemini = config.llm_provider() == "gemini"
    provider = f"Gemini ({config.llm_model()})" if uses_gemini else "offline planner (rule-based, not an LLM)"
    expected_mode = "llm" if uses_gemini else "offline"
    print(f"Provider: {provider}\n")

    note = (
        ""
        if uses_gemini
        else " No API key was set, so no language model was involved. With a key, the wording of the answers will differ."
    )
    document = [
        "# Sample assistant requests and responses",
        f"Generated by `python -m scripts.evaluate --write` on {date.today()}. These are real responses from the running app, not written by hand. The sample data is reset before each case.",
        f"**Provider: {provider}. Mode: `{expected_mode}`.**{note}",
    ]
    passed = 0
    with TestClient(create_app()) as client:
        for title, run_case in CASES.items():
            reset_tasks()
            api = Api(client, pause=8 if uses_gemini else 0)  # the free tier allows 15 model calls a minute
            checks = run_case(api)
            modes = {exchange[4].json().get("mode") for exchange in api.exchanges} - {None}
            checks[f"mode is {expected_mode}"] = modes == {expected_mode}
            failed = [name for name, ok in checks.items() if not ok]
            passed += not failed
            print(
                f"{'FAIL' if failed else 'PASS'}  {title}  {sorted(modes)}{'  failed: ' + '; '.join(failed) if failed else ''}"
            )
            document += [f"## {title}", f"Checks: {'FAILED' if failed else 'passed'}", *map(describe, api.exchanges)]

    print(f"\n{passed}/{len(CASES)} passed")
    if "--write" in sys.argv:
        OUTPUT.write_text("\n\n".join(document) + "\n", encoding="utf-8", newline="\n")
        print("Wrote docs/sample-requests.md")
    sys.exit(passed != len(CASES))


if __name__ == "__main__":
    main()
