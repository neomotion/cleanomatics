# AI-powered task management system

A task manager with a normal React UI and an AI assistant. The assistant answers policy questions only from a small local knowledge base, reads and changes tasks only through tools, and says so when it cannot verify something.

![Dashboard and assistant](docs/screenshots/05-assistant-both.png)

| Part | Stack |
|---|---|
| Frontend | React 19, Vite, plain CSS, self-hosted Geist font |
| Backend | Python, FastAPI, Pydantic |
| Data | In memory only, reset to 8 sample tasks on every restart |
| Agent | LangGraph |
| LLM | Gemini (`gemini-3.5-flash-lite`) through the official Google Gen AI Python SDK |

## Run it

You need Python 3.11 or newer for the backend and Node.js 22.12 or newer for the frontend. Use two terminals.

**Backend**, on http://localhost:4000

```bash
cd backend
python -m venv .venv
source .venv/bin/activate      # Windows: .venv\Scripts\activate
pip install -r requirements.txt
cp .env.example .env
python -m app
```

Add `--reload` to restart on code changes.

**Frontend**, on http://localhost:5173

```bash
cd frontend
npm install
npm run dev
```

Open http://localhost:5173. The API docs (Swagger UI) are at http://localhost:4000/api/docs.

### Set the LLM key

Create a free key in [Google AI Studio](https://aistudio.google.com/apikey), put it in `backend/.env` as `GEMINI_API_KEY=...`, and restart the backend. `GET /api/health` shows which provider is active.

**Without a key the app still runs**, using a small rule-based planner in place of the model. It is not an LLM: it understands common phrasings only, and the chat panel labels it "Offline mode". It exists so the app starts on a clean machine and the tests are repeatable.

### Environment variables (`backend/.env`)

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `4000` | API port |
| `CORS_ORIGIN` | `http://localhost:5173` | Allowed browser origins, comma-separated |
| `GEMINI_API_KEY` | empty | Gemini key. Empty means offline mode |
| `LLM_MODEL` | `gemini-3.5-flash-lite` | Gemini model id |
| `LLM_PROVIDER` | empty | `offline` turns the model off even when a key is set |
| `LLM_TIMEOUT_MS` | `10000` | Limit for one model call |
| `ASSISTANT_DEADLINE_MS` | `25000` | Limit for the model work in one message |
| `RELEVANCE_THRESHOLD` | `0.35` | Lowest score that counts as evidence |
| `FORCE_TOOL_FAILURE` | `false` | `true` makes every assistant task tool fail |

The frontend has one optional variable, `VITE_API_URL` (see `frontend/.env.example`).

### Checks

Run these in `backend/`, with the virtual environment active:

| Command | What it does |
|---|---|
| `python -m pytest` | Automated tests for the API, routing, threshold, guards and idempotency. No network needed |
| `python -m scripts.evaluate` | Runs the 8 required cases through the HTTP API and prints pass or fail. With a key it uses the live model and takes about 3 minutes, because it stays under the free limit |
| `python -m scripts.evaluate --write` | Also regenerates `docs/sample-requests.md` |
| `python -m scripts.calibrate_threshold` | Prints retrieval scores and the threshold table |

## How it is built

```
React UI ── src/api ──► routers/tasks ────────┐
                                              ├─► task_service ─► in-memory dict
Chat panel ─ src/api ─► agent ─► tools ───────┘
                          ├─► retrieval over backend/kb/*.md
                          └─► Gemini, or the offline planner
```

`task_service` is the only code that touches task data. The REST routes and the assistant tools both call it, and both validate with the same Pydantic models, so the two cannot drift apart. Full contract: [docs/architecture.md](docs/architecture.md).

### The agent graph

The agent is a LangGraph graph in `backend/app/assistant/agent.py`:

```mermaid
graph TD
  start([message]) --> recall
  recall --> model
  recall -->|Confirm or Cancel pressed| confirm
  model -->|asks for tools| tools
  tools -->|results| model
  model -->|has an answer| answer
  tools -->|question for the user, or 5 calls used| answer
  model -->|failed| fallback
  tools -->|crashed| fallback
  fallback -->|read-only basic search| model
  fallback -->|a change already ran| answer
  answer --> remember
  confirm --> remember
  remember --> done([reply])
```

### Chat memory

The chat panel sends a `conversationId`, and LangGraph's checkpointer keeps the earlier turns under it, in memory. So "set it to high", "and low?" or "2" after "which task?" work.

- **What is kept:** what the user wrote and what they were shown, not the tool results. Tasks change, so the model must look facts up again, and the code rejects task facts taken from memory.
- **Limit:** 12,000 characters. Over that, older answers are shortened first, then the oldest turns are dropped. The newest 4 answers are never shortened.
- **Safety:** "it" only unlocks the one task that was just shown. An old request is never run again: a change needs matching words in the new message, or in the open question it replies to. Typing "yes" never deletes; only the Confirm button does.
- **Reset:** a page reload starts a new chat. A backend restart forgets all chats.

### How the assistant decides

The model sees seven tools: `search_knowledge_base`, the five task tools, and `ask_user`. It picks one or more, code runs them, and the results go back to it, for at most five model calls. `route` is worked out from what actually ran, not from what the model says it did.

| What ran | `route` |
|---|---|
| A search that found evidence | `kb` |
| A task tool | `tool` |
| Both | `both` |
| Neither | `none` |

The model proposes and the code decides. These rules hold whatever the model writes:

- **No evidence, no answer.** With no passage and no tool result, the reply is a fixed "I can't verify that".
- **Deletes wait.** `delete_task` only stores a pending action. A second request with that exact `pendingActionId` runs it, without the model.
- **No guessed ids.** Updates and deletes need an id the user typed, or a lookup with exactly one match. "Delete the login task" matches two, so it lists both and stops.
- **Answers are checked.** Task ids, dates, titles, statuses, citations and claims such as "I deleted it" must match real results. If they do not, the reply is rebuilt from those results.
- **Writes run once.** An `Idempotency-Key` covers double clicks and client retries, and a repeated write inside one turn is ignored.
- **Failures stay honest.** Model calls have a timeout, at most one retry and a circuit breaker. If the model is down, policy answers and reads still work and writes are refused.

### How retrieval works

The knowledge base is eight short policy documents. Search is a hand-written BM25 in [retrieval.py](backend/app/assistant/retrieval.py), with light stemming and a few synonyms. At this size embeddings would add a network call, a second key and scores that are harder to explain, for little gain. The cost is that BM25 matches words, not meaning, so a paraphrase with entirely different words can be missed.

Raw BM25 scores have no fixed range, so each score is divided by the highest score that query could reach. That gives 0 to 1. A word found in no document still counts towards the maximum, so unknown words pull the score down. This is why "What is our refund policy?" fails even though "policy" is in the documents.

### How the threshold was chosen

`python -m scripts.calibrate_threshold` scores labelled questions, some covered by the documents and some not, including near misses.

| Question | Best score | Covered? |
|---|---|---|
| What is the difference between medium and high priority? | 0.852 | Yes |
| How are priorities defined? | 0.671 | Yes |
| Can I delete many tasks in bulk? | 0.622 | Yes |
| What is the status of my pizza order? | 0.292 | No |
| What is our refund policy? | 0.244 | No |
| What is the weather in Delhi? | 0.000 | No |

The bulk-delete and pizza questions come from the held-out set described below.

On the 82 calibration questions, the highest uncovered one scored 0.282 and the lowest covered one 0.447. **0.35** sits in that gap. I then tested it on 26 held-out questions that were not used for tuning:

| Threshold | Wrongly accepted (of 12) | Wrongly refused (of 14) |
|---|---|---|
| 0.25 | 2 | 0 |
| 0.30 | 1 | 0 |
| **0.35** | **0** | **1** |
| 0.50 | 0 | 1 |

The one miss is "What should a bug description include?" at 0.333, just below an uncovered question at 0.330, so the margin on new questions is thin. When unsure I prefer "I can't verify that" to a wrong policy answer.

A second cut-off drops any document scoring under 60% of the best one, so weak extra matches never reach the model.

## Documents

- [Sample requests and responses](docs/sample-requests.md) for the 8 required cases
- [Design note](docs/design-note.md) for Part C
- [Architecture and API contract](docs/architecture.md)
- API docs: Swagger UI at `/api/docs`, OpenAPI file at `/api/openapi.json`, both generated from the code. The Swagger page loads its scripts from a CDN, so it needs internet access
- [Screenshots](docs/screenshots)

## Assumptions and trade-offs

- **The free Gemini tier is small.** It allowed 15 model calls a minute when I tested, and one message uses two or three. Past that, the assistant says the limit was reached, still answers policy questions and reads, and refuses writes. I chose Flash-Lite because the larger free models often took 10 to 50 seconds to reply. Google's pricing page says free-tier content is used to improve its products, so do not enter private data.
- **`conversationId` is an addition to the brief's request body.** It is optional, and a request without it stands alone. The offline planner reads only the newest message, so follow-ups need the live model. "The second one" is not accepted for a change; the assistant asks for the id.
- **Streaming shows progress, not words.** The panel streams steps such as "Searching the task guides". The answer arrives whole because it must be checked before anyone sees it.
- **One delete per message**, so each confirmation covers exactly one task.
- **Cautious writes.** A question never changes anything. Once the model has read task text, a change also needs matching words in the user's own message, because a task could contain hidden instructions. Offline mode acts only on commands it understands completely, and otherwise asks.
- **The answer check has limits.** It verifies ids, dates, task fields, citations and claimed actions. It cannot prove that every sentence follows from the passage.
- **`PUT` accepts partial updates**, and past due dates are allowed so that overdue tasks can still be edited.
- **"Overdue" and "this week" use the server's local date.**
- **One process, no login.** Tasks, idempotency keys and pending deletes live in memory and are lost on restart. There are no user accounts, so "my tasks" means all tasks.
- **No automated browser tests in the repository.** The UI was checked with a scripted browser run and by eye in Edge only.
- **AI tools.** Built with Claude Code, as the brief allows.
