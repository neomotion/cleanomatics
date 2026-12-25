# Architecture and API contract

One app: a React UI and an AI assistant over the same in-memory task service.

```
React UI ── src/api ──► Express routes ► controllers ─┐
                                                       ├─► taskService ► in-memory Map
Chat panel ─ src/api ─► /api/assistant/chat ► agent ► tools ┘
                                          └► retrieval (BM25 over backend/kb/*.md)
                                          └► llm (Claude | offline planner)
```

## Backend layout (Node >= 22.12, ESM, Express 5)

```
backend/
  kb/*.md                      8 policy docs, frontmatter: id, title
  openapi.json                 served by Swagger UI at /api/docs
  src/server.js                listen only
  src/app.js                   createApp({ llm? }) -> express app (llm injectable for tests)
  src/config.js                every env var is read here
  src/routes|controllers/      taskRoutes, assistantRoutes / taskController, assistantController
  src/middleware/errorHandler.js   notFound + the only place an error becomes HTTP
  src/middleware/idempotency.js    Idempotency-Key handling for POST
  src/services/taskService.js  the ONLY code that touches task data
  src/services/idempotencyService.js
  src/validation/taskSchemas.js    zod schemas shared by REST and assistant tools
  src/errors.js                AppError(status, code, message, details?)
  src/assistant/               agent, tools, retrieval, pendingActions, grounding, prompt, llm/
  test/*.test.js               node:test
```

## Task

`{ id:int, title:string(1..120), description:string(1..2000), status:pending|in_progress|completed, priority:low|medium|high, dueDate:"YYYY-MM-DD"|null, createdAt:ISO, updatedAt:ISO, createdBy:user|assistant }`

Defaults: status `pending`, priority `medium`, dueDate `null`. Strings are trimmed. Unknown body fields are rejected (400). Dates must be real calendar dates. Ids are incrementing integers and never reused.

### taskService (synchronous, throws AppError)

- `listTasks({status, priority, q, dueBefore, sort, order, page, limit})` -> `{tasks, total, page, limit}`. `q` = case-insensitive substring on title+description. `dueBefore` = strictly before; tasks without a due date never match. `sort` = createdAt (default) | priority | dueDate; `order` = desc (default) | asc; null due dates always last. No `limit` = everything.
- `getTask(id)`, `createTask(input, createdBy)`, `updateTask(id, fields)` (partial, at least one field), `deleteTask(id)` -> deleted task
- `resetTasks()` reseeds (tests)

Each function validates its own input with the zod schemas, so REST and tools cannot drift. Returned tasks are copies.

## REST

| Method | Path | Success | Errors |
|---|---|---|---|
| GET | /api/tasks?status&priority&q&dueBefore&sort&order&page&limit | 200 `{tasks,total,page,limit}` | 400 |
| GET | /api/tasks/:id | 200 task | 400 non-integer id, 404 |
| POST | /api/tasks | 201 task | 400 |
| PUT | /api/tasks/:id | 200 task | 400, 404 |
| DELETE | /api/tasks/:id | 200 deleted task | 404 |
| GET | /api/health | 200 `{status, llm: "anthropic"\|"offline", model}` | |
| POST | /api/assistant/chat | 200 (below) | 400 |

Every error: `{ "error": { "code": "VALIDATION_ERROR|NOT_FOUND|...", "message": "...", "details": [{ "field", "message" }] } }`

`Idempotency-Key` header (optional, max 200 chars) on POST /api/tasks and POST /api/assistant/chat: same key + same body replays the stored response with header `Idempotent-Replayed: true`; a request arriving while the first is still running waits for it; same key + different body = 409 `IDEMPOTENCY_KEY_REUSED`. Stored 10 minutes. Responses with status >= 400 are not stored. Keys are scoped per route.

## POST /api/assistant/chat

Request `{ message: string(<=2000), confirm?: boolean=false, pendingActionId?: string|null }`. Message may be empty only when `pendingActionId` is given.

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
2. Confirm / cancel path: code only.
3. Loop (max 5 model calls, one overall deadline): the model picks among `search_knowledge_base`, the five task tools, and `ask_user`. Code runs them.
4. Code guards, independent of the model:
   - retrieval below the threshold returns nothing to the model;
   - no evidence and no task tool call -> fixed "I can't verify that" answer, route `none`; `ask_user` is the only exception;
   - `delete_task` never deletes, it stores a pending action;
   - update/delete ids must come from the user's message or a single unambiguous lookup result this turn, otherwise AMBIGUOUS_REFERENCE / MISSING_ID with candidates;
   - identical writes within a turn run once; writes are never retried;
   - answers mentioning task ids, dates or document ids not present in evidence/tool results/user message are replaced by a deterministic rendering of the real results.
5. `route` is computed from what actually ran, never self-reported by the model.
6. LLM timeout/error: one short retry for 429, 5xx and dropped connections (never after a timeout), then circuit breaker, then `fallback` mode: KB answers and task reads only, writes refused honestly. If a write already ran before the failure, its real result is reported and it is not repeated.
