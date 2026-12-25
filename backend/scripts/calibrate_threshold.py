"""Shows how well the retrieval score separates questions the guides can answer from ones they cannot.

Run from the backend folder: python -m scripts.calibrate_threshold
"""

import sys

from app import config
from app.assistant.retrieval import score_docs

PRIORITY = "priority-definitions"
STATUS = "status-lifecycle"
DUE = "due-dates-and-overdue"
DELETION = "deletion-policy"
TITLE = "task-title-guide"
DESCRIPTION = "task-description-guide"
ASSISTANT = "assistant-usage"
OWNERSHIP = "ownership-and-review"

# (question, expected guide), or None when no guide covers it.
# Used to improve the guides, the stemming and the stopwords, and to choose the threshold.
CALIBRATION = [
    ("What is the difference between medium and high priority?", PRIORITY),
    ("What priority should a login bug have?", PRIORITY),
    ("When should I use low priority?", PRIORITY),
    ("What is the default priority?", PRIORITY),
    ("How are priorities defined?", PRIORITY),
    ("What counts as urgent?", PRIORITY),
    ("Which priority is right for a security problem?", PRIORITY),
    ("What statuses can a task have?", STATUS),
    ("Can I reopen a completed task?", STATUS),
    ("What does in progress mean?", STATUS),
    ("When does work move to in progress?", STATUS),
    ("Who can close a task?", STATUS),
    ("When is a task overdue?", DUE),
    ("Is the due date required?", DUE),
    ("What happens when a task is late?", DUE),
    ("What format do due dates use?", DUE),
    ("Can I restore a deleted task?", DELETION),
    ("Is there an undo for deleting tasks?", DELETION),
    ("Can I delete a completed task?", DELETION),
    ("What happens when I delete something by mistake?", DELETION),
    ("How do I write a good task title?", TITLE),
    ("How long can a title be?", TITLE),
    ("How should I name a task?", TITLE),
    ("Should a title start with a verb?", TITLE),
    ("What should I put in the description?", DESCRIPTION),
    ("Are passwords allowed in a description?", DESCRIPTION),
    ("What can the assistant do?", ASSISTANT),
    ("Does the assistant remember earlier messages?", ASSISTANT),
    ("How do I assign an owner to a task?", OWNERSHIP),
    ("How often should we review the task list?", OWNERSHIP),
    ("Who checks a high priority task before it is completed?", OWNERSHIP),
    ("What is the weather in Delhi?", None),
    ("Who won the cricket world cup?", None),
    ("How do I cook rice?", None),
    ("What is the capital of France?", None),
    ("Write a poem about the sea", None),
    ("How do I bake bread?", None),
    # The rest share words with the documents on purpose.
    ("What is our refund policy?", None),
    ("What is the vacation policy?", None),
    ("What is the leave policy?", None),
    ("What is our password reset policy?", None),
    ("What is the travel expense deadline?", None),
    ("How do I delete my bank account?", None),
    ("What is the status of my insurance claim?", None),
    ("Who is the owner of the marketing budget?", None),
    ("What is the title of the latest Bond film?", None),
    ("How do I review a restaurant?", None),
    ("What is the due date of the electricity bill?", None),
    ("How many days of parental leave do I get?", None),
    ("What is the dress code policy?", None),
    ("What is the priority boarding fee?", None),
    ("When is the rent due?", None),
    ("What is the status of flight 212?", None),
    ("Can you recommend a good book title?", None),
    ("How do I deploy to production?", None),
    ("What is the office wifi password?", None),
    ("Which tasks should be low?", PRIORITY),
    ("What makes something high priority?", PRIORITY),
    ("What if I am not sure which priority to pick?", PRIORITY),
    ("What does pending mean?", STATUS),
    ("When should I mark a task as completed?", STATUS),
    ("What are the possible states of a task?", STATUS),
    ("Do I have to set a deadline?", DUE),
    ("Is a task due today already overdue?", DUE),
    ("Is deletion permanent?", DELETION),
    ("How do I get back a task I removed?", DELETION),
    ("What is the maximum title length?", TITLE),
    ("What information belongs in a bug description?", DESCRIPTION),
    ("What if the AI model is unavailable?", ASSISTANT),
    ("Can tasks have an assignee?", OWNERSHIP),
    ("What is the exchange rate for the euro?", None),
    ("Who is the prime minister of Japan?", None),
    ("How tall is Mount Everest?", None),
    ("What is our data retention policy?", None),
    ("What is the work from home policy?", None),
    ("How do I delete my browser history?", None),
    ("When is my library book due?", None),
    ("What is the status of the server migration?", None),
    ("What is the high score in Tetris?", None),
    ("Who reviews expense reports?", None),
    ("What is the job title of our CEO?", None),
    ("How do I complete my tax return?", None),
]

# Held out: written before the last round of improvements, run once afterwards, and not used to change anything.
HELD_OUT = [
    ("When is something a high priority?", PRIORITY),
    ("Is a cosmetic fix low priority?", PRIORITY),
    ("How do I decide between low and medium?", PRIORITY),
    ("What status does a new task start with?", STATUS),
    ("What is the order of the statuses?", STATUS),
    ("Can a finished task go back to pending?", STATUS),
    ("Can a completed task be overdue?", DUE),
    ("Should every task have a due date?", DUE),
    ("Are deleted tasks kept in an archive?", DELETION),
    ("Can I delete many tasks in bulk?", DELETION),
    ("What does a bad title look like?", TITLE),
    ("What should a bug description include?", DESCRIPTION),
    ("Which questions can the assistant answer?", ASSISTANT),
    ("Who should review tasks created by the assistant?", OWNERSHIP),
    ("What is the population of Brazil?", None),
    ("How do I learn to play the guitar?", None),
    ("Which phone should I buy?", None),
    ("What is our maternity leave policy?", None),
    ("What is the return policy for shoes?", None),
    ("How do I delete my social media account?", None),
    ("When is the tax payment due?", None),
    ("What is the status of my pizza order?", None),
    ("What is a good title for my novel?", None),
    ("Can you review my essay?", None),
    ("Who owns the football club?", None),
    ("What is the high tide time tomorrow?", None),
]

THRESHOLDS = [0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6]


def report(name, questions):
    rows = [(question, expected, *score_docs(question)[0]) for question, expected in questions]
    rows.sort(key=lambda row: row[3], reverse=True)
    covered = [row for row in rows if row[1]]
    uncovered = [row for row in rows if not row[1]]

    print(f"\n=== {name} ===")
    for label, group in (("In the guides", covered), ("Not in the guides", uncovered)):
        print(f"\n{label}")
        for question, expected, doc, score in group:
            wrong = f"   <-- expected {expected}" if expected and doc.id != expected else ""
            print(f"{score:.3f}  {doc.id:<24} {question}{wrong}")

    correct = sum(doc.id == expected for _, expected, doc, _ in covered)
    print(f"\nLowest covered score:    {covered[-1][3]:.3f}")
    print(f"Highest uncovered score: {uncovered[0][3]:.3f}")
    print(f"Best guide correct:      {correct}/{len(covered)}")
    print("\nThreshold  false accepts  false rejects")
    for threshold in THRESHOLDS:
        accepts = f"{sum(row[3] >= threshold for row in uncovered)}/{len(uncovered)}"
        rejects = f"{sum(row[3] < threshold for row in covered)}/{len(covered)}"
        current = "  <-- configured" if threshold == config.relevance_threshold() else ""
        print(f"{threshold:<11.2f}{accepts:<15}{rejects}{current}")


if __name__ == "__main__":
    if "--held-out-only" not in sys.argv:
        report("Calibration questions", CALIBRATION)
    if "--calibration-only" not in sys.argv:
        report("Held-out questions", HELD_OUT)
