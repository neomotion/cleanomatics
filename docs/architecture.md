# Architecture and API contract

One app: a React UI and an AI assistant over the same in-memory task service.

```
React UI ── src/api ──► /api/tasks ─────────────────────────┐
                                                            ├─► task_service ► in-memory dict
Chat panel ─ src/api ─► /api/assistant/chat ► agent ► tools ┘
                                          └► retrieval (BM25 over backend/kb/*.md)
                                          └► llm (Gemini | offline planner)
```

## Backend layout (Python >= 3.11, FastAPI)

```
backend/
  kb/*.md                        8 policy docs, frontmatter: id, title
  app/__main__.py                starts the server: python -m app
  app/main.py                    create_app(): CORS, body size limit, routers
  app/config.py                  every env var is read here
  app/schemas.py                 Pydantic models shared by REST and the assistant tools, and the error texts
  app/errors.py                  AppError, and the only place an error becomes HTTP
  app/routers/                   tasks, assistant (JSON and event stream)
  app/services/task_service.py   the ONLY code that touches task data
  app/services/idempotency.py    Idempotency-Key handling for POST
  app/assistant/agent.py         the LangGraph graph for one chat turn, running tools, choosing the answer
  app/assistant/memory.py        what a chat remembers, what "it" refers to, how old turns shrink
  app/assistant/                 turn, tools, guards, grounding, retrieval, pending_actions, dates, prompt
  app/assistant/llm/             gemini (official SDK), offline (rule-based planner)
  scripts/                       evaluate, calibrate_threshold
  tests/                         pytest
```

## Task

`{ id:int, title:string(1..120), description:string(1..2000), status:pending|in_progress|completed, priority:low|medium|high, dueDate:"YYYY-MM-DD"|null, createdAt:ISO, updatedAt:ISO, createdBy:user|assistant }`

Defaults: status `pending`, priority `medium`, dueDate `null`. Strings are trimmed. Unknown body fields are rejected (400). Dates must be real calendar dates. Ids are incrementing integers and never reused.

### task_service (synchronous, raises AppError)

- `list_tasks(TaskQuery)` with `status, priority, q, dueBefore, sort, order, page, limit` -> `{tasks, total, page, limit}`. `q` = case-insensitive substring on title+description. `dueBefore` = strictly before; tasks without a due date never match. `sort` = createdAt (default) | priority | dueDate; `order` = desc (default) | asc; null due dates always last. No `limit` = everything.
- `get_task(id)`, `create_task(TaskCreate, created_by)`, `update_task(id, TaskUpdate)` (partial, at least one field), `delete_task(id)` -> deleted task
- `reset_tasks()` reseeds (tests)

Input arrives as a validated Pydantic model from both REST and the tools, so they cannot drift. Returned tasks are copies.

The routes are `async def` and the service never awaits, so on the single event loop every change is atomic and needs no lock.

## REST

| Method | Path | Success | Errors |
|---|---|---|---|
| GET | /api/tasks?status&priority&q&dueBefore&sort&order&page&limit | 200 `{tasks,total,page,limit}` | 400 |
| GET | /api/tasks/:id | 200 task | 400 non-integer id, 404 |
| POST | /api/tasks | 201 task | 400 |
| PUT | /api/tasks/:id | 200 task | 400, 404 |
| DELETE | /api/tasks/:id | 200 deleted task | 404 |
| GET | /api/health | 200 `{status, llm: "gemini"\|"offline", model}` | |
| POST | /api/assistant/chat | 200 (below) | 400 |

Every error: `{ "error": { "code": "VALIDATION_ERROR|NOT_FOUND|...", "message": "...", "details": [{ "field", "message" }] } }`

`Idempotency-Key` header (optional, max 200 chars) on POST /api/tasks and POST /api/assistant/chat: same key + same body replays the stored response with header `Idempotent-Replayed: true`; a request arriving while the first is still running waits for it; same key + different body = 409 `IDEMPOTENCY_KEY_REUSED`. Stored 10 minutes. Responses with status >= 400 are not stored. Keys are scoped per route.

## POST /api/assistant/chat

Request `{ message: string(<=2000), confirm?: boolean=false, pendingActionId?: string|null, conversationId?: string(<=100)|null }`. Messages with the same `conversationId` share one memory; without it a message stands alone. Message may be empty only when `pendingActionId` is given.

Response 200:

```
{
  answer: string,
  route: "kb" | "tool" | "both" | "none",
  evidence: [{ docId, title, score, snippet }],
  toolCalls: [{ name, arguments, result?, error?: { code, message } }],
  needsConfirmation: null | { pendingActionId, action: "delete_task", task, expiresAt },
  tasksChanged: boolean,
  retrieval: null | { query, topScore, threshold },
  mode: "llm" | "offline" | "fallback",
  requestId
}
```

- `pendingActionId` + `confirm:true` runs exactly that stored action, with no LLM involved. `pendingActionId` + `confirm:false` cancels it. An unknown, used or expired id gives a clear 200 answer and does nothing.
- With `Accept: text/event-stream` the same endpoint streams `event: status` `{stage, label}` while it works, then one `event: final` with the JSON above (or `event: error` with the error body). Text is not streamed token by token because the grounding check must run on the whole answer first.

## Agent flow

1. Validate, idempotency lookup.
2. `recall`: load the earlier turns of this `conversationId` and work out what the message refers to. Confirm / cancel then goes to code only.
3. Loop between the `model` and `tools` nodes (max 5 model calls, one overall deadline): the model picks among `search_knowledge_base`, the five task tools, and `ask_user`. Code runs them.
4. Code guards, independent of the model:
   - retrieval below the threshold returns nothing to the model;
   - no evidence and no task tool call -> fixed "I can't verify that" answer, route `none`; `ask_user` is the only exception;
   - `delete_task` never deletes, it stores a pending action;
   - update/delete ids must come from the user's message, the open question it replies to, the task just shown ("it"), or a single unambiguous lookup result this turn, otherwise AMBIGUOUS_REFERENCE / MISSING_ID with candidates;
   - identical writes within a turn run once; writes are never retried;
   - answers mentioning task ids, dates or document ids not present in evidence/tool results/user message are replaced by a deterministic rendering of the real results.
5. `route` is computed from what actually ran, never self-reported by the model.
6. LLM timeout/error: one short retry for 5xx and dropped connections (never after a timeout or a rate limit), then circuit breaker, then `fallback` mode: KB answers and task reads only, writes refused honestly. If a write already ran before the failure, its real result is reported and it is not repeated.
