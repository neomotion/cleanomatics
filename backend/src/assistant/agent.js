import { config } from '../config.js';
import { createAnthropicLlm } from './llm/anthropic.js';
import { offlinePlanner } from './llm/offline.js';
import { asksForChange, idsInMessage, looksLikeRead, mayWrite, userFilters } from './guards.js';
import { CANNOT_VERIFY, findGroundingProblem, openFailures, renderAnswer } from './grounding.js';
import { addPendingDelete, describe, findPending, removePending } from './pendingActions.js';
import { SYSTEM_PROMPT, buildUserTurn, today } from './prompt.js';
import { searchKnowledgeBase } from './retrieval.js';
import { WRITE_TOOLS, runTool, toolDefinitions } from './tools.js';

const MAX_LLM_CALLS = 5;
const STATUS_LABELS = {
  search_knowledge_base: 'Searching the task guides',
  list_tasks: 'Reading your tasks',
  get_task: 'Reading the task',
  create_task: 'Creating the task',
  update_task: 'Updating the task',
  delete_task: 'Preparing the deletion',
};

let anthropic; // shared by all requests so that its circuit breaker works
function defaultLlm() {
  if (config.llmProvider !== 'anthropic') return offlinePlanner;
  return (anthropic ??= createAnthropicLlm());
}

const fail = (code, message) => ({ error: { code, message } });

/** Everything that happened while answering one message. */
const newTurn = (message, { readOnlyBecause = null } = {}) => ({
  message,
  readOnlyBecause,
  step: 0, // which model call we are in
  toolCalls: [],
  evidence: [],
  retrieval: null,
  needsConfirmation: null,
  question: null,
  writeResults: new Map(),
  allowedIds: new Set(idsInMessage(message)),
  candidates: [],
});

// ---------- running tools ----------

function searchGuides(turn, { query }) {
  if (typeof query !== 'string' || !query.trim()) return fail('VALIDATION_ERROR', 'query must be a non-empty string.');
  const { results, topScore, threshold } = searchKnowledgeBase(query);
  if (!turn.retrieval || topScore > turn.retrieval.topScore) turn.retrieval = { query, topScore, threshold };
  for (const item of results) {
    if (!turn.evidence.some((known) => known.docId === item.docId)) turn.evidence.push(item);
  }
  turn.evidence.sort((a, b) => b.score - a.score);
  if (!results.length) return { result: { results: [], note: 'No guide is relevant enough. Do not answer this from memory.' } };
  return { result: { results: results.map(({ docId, title, text }) => ({ docId, title, text })) } };
}

/** The reasons a write is refused before it reaches the task service, or null when it may run. */
function refuseWrite(turn, name, { id }) {
  if (turn.readOnlyBecause) {
    return fail('WRITE_UNAVAILABLE', `${turn.readOnlyBecause}, so I am not changing any tasks. Nothing was changed. Please use the task form.`);
  }
  const sawTaskText = turn.toolCalls.some((call) => ['list_tasks', 'get_task'].includes(call.name) && call.result);
  if (!mayWrite(name, turn.message, sawTaskText)) {
    return fail('WRITE_NOT_REQUESTED', 'Your message did not clearly ask for this, so nothing was changed.');
  }
  if (name === 'create_task' || turn.allowedIds.has(Number(id))) return null;
  if (turn.candidates.length > 1) {
    const names = turn.candidates.slice(0, 10).map((task) => `task ${task.id} "${task.title}"`);
    return fail('AMBIGUOUS_REFERENCE', `More than one task could match: ${names.join(', ')}. Tell me the id of the one you mean.`);
  }
  return fail('MISSING_ID', 'I am not sure which task you mean. Tell me its id, for example "task 3".');
}

function prepareDelete(turn, args) {
  if (turn.needsConfirmation) return fail('ONE_DELETE_AT_A_TIME', 'Only one deletion can wait for confirmation at a time.');
  const found = runTool('get_task', args);
  if (found.error) return found;
  turn.needsConfirmation = addPendingDelete(found.result);
  return { result: { status: 'waiting_for_user_confirmation', deleted: false, task: found.result } };
}

/** Same write twice in one turn: same task title, or same id with the same fields. */
function writeKey(name, args) {
  if (name === 'create_task') return `create:${String(args.title).trim().toLowerCase()}`;
  return JSON.stringify([name, args.id, Object.entries(args.fields ?? {}).sort()]);
}

function runTaskTool(turn, name, args) {
  const isWrite = WRITE_TOOLS.has(name);
  const key = isWrite && writeKey(name, args);
  if (turn.writeResults.has(key)) return turn.writeResults.get(key);

  let outcome = isWrite ? refuseWrite(turn, name, args) : null;
  if (!outcome) {
    outcome = name === 'delete_task' ? prepareDelete(turn, args) : runTool(name, args);
    // A write that broke is remembered too: its outcome is unknown, so it must not run again. Bad input may be corrected.
    if (isWrite && outcome.error?.code !== 'VALIDATION_ERROR') turn.writeResults.set(key, outcome);
  }
  turn.toolCalls.push({ name, arguments: args, step: turn.step, ...outcome });

  if (name === 'create_task' && outcome.result) turn.allowedIds.add(outcome.result.id);
  if (name === 'list_tasks' && outcome.result) {
    if (outcome.result.total > 1) turn.candidates = outcome.result.tasks;
    // The match counts only if the user's own words are enough to find it.
    const { tasks, total } = runTool('list_tasks', userFilters(args, turn.message)).result ?? {};
    if (total === 1) turn.allowedIds.add(tasks[0].id);
  }
  return outcome;
}

function runToolUse(turn, { name, input }) {
  const args = input && typeof input === 'object' ? input : {};
  if (name === 'ask_user') {
    turn.question = String(args.question ?? '').trim();
    return { result: 'asked' };
  }
  if (name === 'search_knowledge_base') return searchGuides(turn, args);
  if (toolDefinitions.some((tool) => tool.name === name)) return runTaskTool(turn, name, args);
  return fail('UNKNOWN_TOOL', `There is no tool called ${name}.`);
}

// ---------- the model loop ----------

/** Rejects when the deadline passes, even if the model client ignores its signal. */
function withDeadline(promise, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error('Assistant deadline exceeded'));
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/** Lets the model pick tools until it answers, asks the user something, or uses up its calls. */
async function runLoop({ llm, turn, signal, onStatus, stats }) {
  const messages = [buildUserTurn(turn.message)];
  for (let call = 0; call < MAX_LLM_CALLS; call += 1) {
    onStatus({ stage: 'thinking', label: 'Thinking' });
    turn.step = call;
    if (llm.mode === 'llm') stats.llmCalls += 1; // the offline planner is not a model
    const { content } = await withDeadline(llm.next({ system: SYSTEM_PROMPT, messages, tools: toolDefinitions, signal }), signal);
    const toolUses = content.filter((block) => block.type === 'tool_use');
    if (!toolUses.length) {
      return content.filter((block) => block.type === 'text').map((block) => block.text).join('\n').trim();
    }
    const toolResults = toolUses.map((toolUse) => {
      if (STATUS_LABELS[toolUse.name]) onStatus({ stage: toolUse.name, label: STATUS_LABELS[toolUse.name] });
      const outcome = runToolUse(turn, toolUse);
      return {
        type: 'tool_result',
        tool_use_id: toolUse.id,
        content: JSON.stringify(outcome.result ?? outcome),
        ...(outcome.error && { is_error: true }),
      };
    });
    if (turn.question) return turn.question;
    // The whole reply goes back unchanged, because the API needs its thinking blocks.
    messages.push({ role: 'assistant', content }, { role: 'user', content: toolResults });
  }
  return ''; // out of calls: the answer is built from the results so far
}

// ---------- the answer ----------

const ASK_WHAT_TO_DO = 'What would you like to do with your tasks? To change one, give its id and what to change.';

/** The model asked something in plain text, or the message needs a question back. Its own words have no source. */
function needsClarification(message, text) {
  const onlyAQuestion = /^[^.!?]+\?$/.test(text);
  const isGreeting = /^\W*(?:hello|hi|hey|thanks|thank you|good (?:morning|afternoon|evening))\b/i.test(message);
  return onlyAQuestion || (!looksLikeRead(message) && (isGreeting || asksForChange(message) || text.endsWith('?')));
}

function chooseAnswer(turn, text) {
  if (!turn.toolCalls.length && !turn.evidence.length && !turn.question) {
    const answer = needsClarification(turn.message, text) ? ASK_WHAT_TO_DO : CANNOT_VERIFY;
    return { answer, groundingCheck: 'no_evidence' };
  }
  if (turn.needsConfirmation || openFailures(turn).length) {
    return { answer: renderAnswer(turn), groundingCheck: 'rendered' };
  }
  if (!text) return { answer: renderAnswer(turn) || CANNOT_VERIFY, groundingCheck: 'rendered' };
  const problem = findGroundingProblem(turn, text, today());
  if (!problem) return { answer: text, groundingCheck: 'passed' };
  const rendered = renderAnswer(turn);
  return { answer: rendered || ASK_WHAT_TO_DO, groundingCheck: problem };
}

function routeOf(turn) {
  const usedTools = turn.toolCalls.length > 0;
  const usedGuides = turn.evidence.length > 0;
  if (usedTools && usedGuides) return 'both';
  if (usedTools) return 'tool';
  return usedGuides ? 'kb' : 'none';
}

const respond = (turn, answer, mode, requestId) => ({
  answer,
  route: routeOf(turn),
  evidence: turn.evidence.map(({ docId, title, score, snippet }) => ({ docId, title, score, snippet })),
  toolCalls: turn.toolCalls.map(({ step, ...call }) => call),
  needsConfirmation: turn.needsConfirmation,
  tasksChanged: turn.toolCalls.some((call) => WRITE_TOOLS.has(call.name) && call.result && call.result.deleted !== false),
  retrieval: turn.retrieval,
  mode,
  requestId,
});

// What to tell the user when the model gave no usable reply. Anything not listed is an outage.
const MODEL_PROBLEMS = {
  LLM_REFUSAL: 'The AI model declined this request',
  LLM_MAX_TOKENS: 'The AI model did not finish its reply',
};

async function answerMessage({ llm, message, requestId, onStatus, stats }) {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), config.assistantDeadlineMs);
  let turn = newTurn(message);
  let mode = llm.mode;
  let text = '';
  let notice = '';
  try {
    text = await runLoop({ llm, turn, signal: deadline.signal, onStatus, stats });
  } catch (error) {
    stats.llmError = error.message; // for example "Model request failed: AuthenticationError" for a wrong key
    mode = 'fallback';
    const problem = MODEL_PROBLEMS[error.code] ?? 'The AI model is unavailable';
    onStatus({ stage: 'fallback', label: `${problem}, using basic search` });
    if (turn.toolCalls.some((call) => WRITE_TOOLS.has(call.name))) {
      // Something may already have changed, so report it and do not plan again.
      notice = 'The AI model stopped before it finished. This is what was done:\n\n';
    } else {
      notice = `${problem}, so I used basic search.\n\n`;
      turn = newTurn(message, { readOnlyBecause: problem });
      text = await runLoop({ llm: offlinePlanner, turn, signal: new AbortController().signal, onStatus, stats });
    }
  } finally {
    clearTimeout(timer);
  }
  onStatus({ stage: 'checking', label: 'Checking the answer' });
  const { answer, groundingCheck } = chooseAnswer(turn, text);
  stats.groundingCheck = groundingCheck;
  return respond(turn, notice + answer, mode, requestId);
}

/** Confirm or cancel a stored deletion. No model is involved. */
function resolvePending({ pendingActionId, confirm, mode, requestId }) {
  const turn = newTurn('');
  const reply = (answer) => respond(turn, answer, mode, requestId);
  const task = findPending(pendingActionId);
  if (!task) return reply('That confirmation is unknown, already used or expired. Nothing was deleted. Ask me to delete the task again.');
  if (!confirm) {
    removePending(pendingActionId);
    return reply(`Cancelled. Task ${task.id}: "${task.title}" was not deleted.`);
  }
  const outcome = runTool('delete_task', { id: task.id });
  turn.toolCalls.push({ name: 'delete_task', arguments: { id: task.id }, ...outcome });
  if (outcome.error?.code === 'TOOL_FAILURE') {
    turn.needsConfirmation = describe(pendingActionId); // still stored, so the user can try again
    return reply(`I could not delete task ${task.id}. ${outcome.error.message} You can confirm again to retry.`);
  }
  removePending(pendingActionId);
  if (outcome.error) return reply(`I could not delete task ${task.id}. ${outcome.error.message}`);
  return reply(`Deleted task ${task.id}: "${task.title}".`);
}

function logRequest(response, stats, startedAt) {
  if (process.env.NODE_ENV === 'test') return;
  const { requestId, route, mode, retrieval, toolCalls } = response;
  console.log(
    JSON.stringify({
      event: 'assistant_request',
      requestId,
      route,
      mode,
      latencyMs: Date.now() - startedAt,
      llmCalls: stats.llmCalls,
      llmError: stats.llmError,
      topScore: retrieval?.topScore ?? null,
      threshold: retrieval?.threshold ?? null,
      tools: toolCalls.map((call) => ({ name: call.name, outcome: call.error?.code ?? 'ok' })),
      groundingCheck: stats.groundingCheck ?? null,
    }),
  );
}

export async function handleChat({ message = '', confirm = false, pendingActionId = null, requestId, llm = defaultLlm(), onStatus = () => {} }) {
  const startedAt = Date.now();
  const stats = { llmCalls: 0 };
  const response = pendingActionId
    ? resolvePending({ pendingActionId, confirm, mode: llm.mode, requestId })
    : await answerMessage({ llm, message, requestId, onStatus, stats });
  logRequest(response, stats, startedAt);
  return response;
}
