// NOT an LLM. A small rule-based planner with the same interface as the Claude client, so the app and its tests
// run without an API key, and reads keep working when the model is down.
// One rule keeps it honest: it recognises a few command shapes, and every meaningful word must fit the shape.
// If anything is left over, it asks instead of acting on the part it understood.
import { NAMED_DATE, addDays, parseNamedDate } from '../dates.js';
import { asksForChange, idsInMessage, looksLikeRead, withoutPoliteWords } from '../guards.js';
import { tokenize } from '../retrieval.js';

const DAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const DATE = String.raw`(\d{4}-\d{2}-\d{2}|today|tomorrow|(?:(?:next|this|on) )?(?:${DAY_NAMES.join('|')})|${NAMED_DATE})(?![-\w])`;
const PRIORITY = '(high|medium|low)';
const ASKS_ADVICE = /\b(what|which)\s+priority\b|\bpriority\s+(it|this)\s+should\b|\b(suggest|recommend|right|correct)\b.*\bpriority\b/i;
const ASKS_RULE =
  /\b(should|means?|difference|happens?|polic(y|ies)|rules?|how (do|to|can|long|often)|why|define|definition|explain|guidelines?|allowed|default)\b/i;

const NOT_UNDERSTOOD =
  'I am not sure I understood that, so nothing was changed. Please ask for one change to one task, for example "set task <id> to high" or "delete task <id>".';
const BAD_DATE = 'I did not understand the due date. Please write it as YYYY-MM-DD.';

const ask = (question) => ({ ask: question });
const call = (name, input) => ({ name, input });
const regex = (source) => new RegExp(source, 'i');

function resolveDate(text, today) {
  const word = text.toLowerCase().replace(/^(next|this|on) /, '');
  if (/^\d{4}-/.test(word)) return word; // the task service rejects impossible dates
  if (word === 'today') return today;
  if (word === 'tomorrow') return addDays(today, 1);
  const day = DAY_NAMES.indexOf(word);
  if (day >= 0) return addDays(today, (day - new Date(`${today}T00:00:00Z`).getUTCDay() + 7) % 7 || 7);
  const { year, monthDay } = parseNamedDate(word);
  const thisYear = Number(today.slice(0, 4));
  return (year || (`${thisYear}${monthDay}` >= today ? thisYear : thisYear + 1)) + monthDay;
}

/** Removes the first match from a text. Returns [match or null, remaining text]. */
function take(text, pattern) {
  const match = text.match(pattern);
  return [match, match ? text.replace(match[0], ' ') : text];
}

const unquote = (text) => text.trim().match(/^["“]([^"“”]+)["”]$/)?.[1] ?? text.trim();

// ---------- create ----------

const CREATE = /^(?:(?:create|add|make|log|open|new|set up|i need|i want)\s+)(?:me\s+)?(?:an?\s+|another\s+)?(?:new\s+)?(?:(high|medium|low)[- ]priority\s+)?(?:task|to-?do|reminder)\b(?!\s*#?\d)\s*(?:(?:to|for|called|named|titled|about)\b|:)?\s*(.*)$/is;
const ADVICE_CLAUSE = /[\s,;.]*\b(?:(?:and|then|also)\s+)*(?:tell|let|explain|suggest|recommend|advise|what|which|decide)\b[^.]*\bpriority\b.*$/is;

function planCreate(command, message, today) {
  const match = command.replace(/^remind me (?:to|about)\b/i, 'create a task to').match(CREATE);
  if (!match) return null;
  let title = match[2];
  const wantsAdvice = ASKS_ADVICE.test(command);
  if (wantsAdvice) title = title.replace(ADVICE_CLAUSE, '');
  if (/(^|\s)(?:and|then)\s+(?:(?:create|add|delete|remove|update|mark|set|close|show|list)\b.*\btasks?\b|an?other\b)/i.test(title)) {
    return ask('I can do one thing per message. Which part should I do first?');
  }

  // Details are read only from the end of the message, so "review low priority bugs" stays a title.
  const fields = {};
  const endings = [
    [regex(String.raw`(?:,\s*|\s+)(?:and\s+)?with (?:the )?description\s*:?\s*["“]([^"”]+)["”]$`), (m) => ({ description: m[1] })],
    [regex(String.raw`(?:,\s*|\s+)(?:and\s+)?(?:due(?:\s+(?:date|on|by))*\s*:?|by)\s*${DATE}$`), (m) => ({ dueDate: resolveDate(m[1], today) })],
    [regex(String.raw`(?:,\s*(?:and\s+)?(?:with\s+|as\s+|at\s+)?|\s+(?:and\s+)?(?:with|as|at)\s+)(?:an?\s+)?${PRIORITY}[- ]priority$`), (m) => ({ priority: m[1].toLowerCase() })],
    [regex(String.raw`(?:,\s*|\s+)(?:and\s+|with\s+)?priority\s*(?:is|of|to|:|=)?\s*${PRIORITY}$`), (m) => ({ priority: m[1].toLowerCase() })],
  ];
  for (let found = true; found; ) {
    title = title.replace(/[\s.,;!?]+$/, '');
    found = false;
    for (const [pattern, read] of endings) {
      const ending = title.match(pattern);
      if (!ending) continue;
      Object.assign(fields, read(ending));
      title = title.slice(0, ending.index);
      found = true;
    }
  }
  if (match[1]) fields.priority = match[1].toLowerCase();

  title = unquote(title);
  if (!title) return ask('What should the new task be about?');
  if (/\bdue\s+(?:on|by|next|in|this|the|end|\d)/i.test(title)) return ask(BAD_DATE);
  if (/\b(?:high|medium|low)[- ]priority$/i.test(title)) return ask('Is that priority part of the title? If not, write it after a comma, for example ", high priority".');
  if (/["“”]/.test(title)) return ask('I am not sure where the title ends. Please send it without extra text around the quotes.');
  const description = `Requested through the assistant: "${message.trim()}"`;
  return { create: { title: title[0].toUpperCase() + title.slice(1), description, ...fields }, wantsAdvice };
}

// ---------- update and delete ----------

const STATUS_VERBS = [
  [/^(?:complete|finish|close|resolve)\s+/i, 'completed'],
  [/^(?:start|begin)\s+/i, 'in_progress'],
  [/^re-?open\s+/i, 'pending'],
];
const STATUS_WORDS = [
  [/\bin[ _-]?progress\b/i, 'in_progress'],
  [/\b(?:completed?|done|finished|closed)\b/i, 'completed'],
  [/\bpending\b/i, 'pending'],
];
const SET_VERB = /^(?:set|change|update|mark|make|move|put|bump|raise|lower|upgrade|downgrade|reschedule|push|postpone)\s+/i;
const DELETE_VERB = /^(?:delete|remove|erase|trash|get rid of)\s+/i;
const CLEAR_DUE_DATE = /^(?:delete|remove|clear|drop|unset|erase|get rid of)\s+(?:the\s+)?due date\s+(?:of|from|on|for)\s+(.+)$/i;
const CLEAR_ITS_DUE_DATE = /^(?:delete|remove|clear|drop|unset|erase|get rid of)\s+(.+?)['’]s\s+due date$/i;
const SET_TEXT = /^(?:set|change|update)\s+(?:the\s+)?(title|description)\s+(?:of|for)\s+(.+?)\s+to\s+(.+)$/is;
const RENAME = /^(rename)\s+(.+?)\s+to\s+(.+)$/is;
const IS_NOW = /^(.+?)\s+is\s+(?:now\s+)?(.+)$/i;
const I_FINISHED = /^i(?:['’]ve|\s+have)?\s+(?:finished|completed|closed)\s+(.+)$/i;

/** "task 3" -> { id }, "the vendor task" -> { words }, or null when it is not clearly one task. */
function parseTarget(text) {
  const reference = text.trim();
  const id = reference.match(/^(?:the\s+)?(?:task\s*)?(?:(?:number|id)\s*)?#?(\d+)$/i)?.[1];
  if (id) return { id: Number(id) };
  const [spelled] = idsInMessage(reference);
  if (spelled && /^(?:the\s+)?task\s+[a-z]+$/i.test(reference)) return { id: spelled };
  const words = reference
    .toLowerCase()
    .replace(/^(?:the|my|a|this|that)\b\s*/, '')
    .replace(/^task\s+(?:about|called|named)\b\s*|\s*\btask$|^task$/g, '')
    .trim();
  // Several tasks, a description by state, or a second instruction is not a name to search for.
  const unclear = /[^\w\s-]|\d|\b(?:tasks?|all|every(?:thing)?|both|it|high|medium|low|pending|completed|overdue|and|then|or|if|not|to|as|is)\b/;
  return words && !unclear.test(words) ? { words } : null;
}

/** "high priority and completed" -> fields. Returns null when any word is left over or two values compete. */
function parseValues(text, today) {
  let rest = ` ${text} `.replace(regex(String.raw`\bfrom\s+(?:${PRIORITY}|pending|completed|in[ _-]progress)\b(?=.*\bto\b)`), ' ');
  const fields = {};
  let found;
  [found, rest] = take(rest, regex(String.raw`\b${PRIORITY}\b`));
  if (found) fields.priority = found[1].toLowerCase();
  for (const [pattern, status] of STATUS_WORDS) {
    if (fields.status) break;
    [found, rest] = take(rest, pattern);
    if (found) fields.status = status;
  }
  [found, rest] = take(rest, regex(String.raw`\b${DATE}`));
  if (found) fields.dueDate = resolveDate(found[1], today);
  const leftover = rest.replace(/\b(?:priority|status|due(?: date)?|the|its|to|as|be|is|and|by|on|for|with|of)\b|[,\s]+/gi, '');
  return leftover || !Object.keys(fields).length ? null : fields;
}

/** Splits a "set" command into the task and its new values. */
function parseSet(command, today) {
  const rest = command.replace(SET_VERB, '');
  // "task 4 to high", "4 high priority", "task 4 priority from low to high"
  const byId = rest.match(/^((?:the\s+)?(?:task\s*)?(?:number\s*)?#?\d+)(?![\d./-])['’]?s?\b[\s:]*(.*)$/i);
  // "the priority of task 4 to high", "priority for the vendor task to low"
  const byField = rest.match(/^(?:the\s+)?(priority|status|due date)\s+(?:of|for|on)\s+(.+?)\s+(?:to|as)\s+(.+)$/i);
  // "the vendor task to high", "the login task as completed"
  const byName = rest.match(/^(.+?)\s+(?:to|as)\s+(.+)$/i);
  const [target, values] = byField ? [byField[2], byField[3]] : byId ? [byId[1], byId[2]] : byName ? [byName[1], byName[2]] : [rest, ''];
  return { target: parseTarget(target), named: target, hasValues: Boolean(values.trim()), fields: parseValues(values, today) };
}

function parseChange(command, today) {
  const text = command.match(SET_TEXT) ?? command.match(RENAME);
  if (text) {
    const value = unquote(text[3]);
    // An unquoted text that goes on with another instruction cannot be split safely.
    const unclear = /["“”]/.test(value) || (value === text[3].trim() && /\band\b.*\b(?:priority|status|due|title|description|task|mark|set|close)\b/i.test(value));
    if (unclear) return null;
    return { target: parseTarget(text[2]), fields: { [text[1].toLowerCase() === 'description' ? 'description' : 'title']: value } };
  }
  const clear = command.match(CLEAR_DUE_DATE) ?? command.match(CLEAR_ITS_DUE_DATE);
  if (clear) return { target: parseTarget(clear[1]), fields: { dueDate: null } };
  if (DELETE_VERB.test(command)) return { target: parseTarget(command.replace(DELETE_VERB, '')), remove: true };
  for (const [verb, status] of STATUS_VERBS) {
    if (verb.test(command)) return { target: parseTarget(command.replace(verb, '')), fields: { status } };
  }
  if (SET_VERB.test(command)) return parseSet(command, today);
  const finished = command.match(I_FINISHED);
  if (finished) return { target: parseTarget(finished[1]), fields: { status: 'completed' } };
  const isNow = command.match(IS_NOW);
  if (isNow) return { target: parseTarget(isNow[1]), fields: parseValues(isNow[2], today) };
  return null;
}

function planChange(command, today) {
  const change = parseChange(command, today);
  if (/^\w+(?:\s+(?:it|the task|task|my task))?$/i.test(command) && change) {
    return ask('Which task do you mean? Please give its id and what you want to do with it.');
  }
  if (change?.target && 'id' in change.target && change.named && !change.hasValues) {
    return ask('What should I change: title, description, status, priority or due date? Please repeat the task id with it.');
  }
  if (!change?.target || (!change.remove && !change.fields)) return ask(NOT_UNDERSTOOD);
  const { target, fields, remove } = change;
  const act = (id) => (remove ? call('delete_task', { id }) : call('update_task', { id, fields }));
  return 'id' in target ? { calls: [act(target.id)] } : { find: target.words, act, action: remove ? 'delete' : 'update' };
}

// ---------- lists ----------

const LIST_FILLER =
  /\b(?:show|list|display|find|search|see|view|give|get|me|what|what's|whats|which|any|anything|how|many|do|i|we|have|has|are|is|there|that|the|a|an|all|every|my|our|of|for|in|with|and|or|still|currently|now|right now|please|tasks?|priority|priorities|status|due|work)\b/g;

function planList(command, today) {
  const text = command
    .toLowerCase()
    .replace(/\s+and\s+(?:explain|tell|what|how|why)\b.*$/, '') // answered from the guides
    .replace(/\bto-?dos?\b/g, 'tasks')
    .replace(/\b(high|medium|low)-priority\b/g, '$1 priority');
  const starts = /^(?:show|list|display|find|search|see|view|give me|get|what|what's|whats|which|any|anything|how many|do i have|are there|is there|my|all|high|medium|low|pending|completed|overdue|unfinished|open|tasks)\b/;
  const isList = starts.test(text) && /\b(?:tasks|overdue|late|due)\b/.test(text) && !/^\w+\s+(?:me\s+)?(?:how|what|the \w+ polic)/.test(text);
  if (!isList) return null;

  const filters = {};
  let [found, rest] = take(text, /\b(?:about|containing|mentioning|matching)\s+["“]?([\w -]+?)["”]?$/);
  if (found) filters.q = found[1];
  if (ASKS_RULE.test(rest)) return null;

  const priorities = [];
  while (([found, rest] = take(rest, /\b(high|medium|low)\b/))[0]) priorities.push(found[1]);
  let statuses = [];
  [found, rest] = take(rest, /\b(?:unfinished|incomplete|open|(?:not|except|excluding|without|other than)(?: the)? (?:completed|done|finished)(?: ones| tasks)?)\b/);
  if (found) statuses = ['pending', 'in_progress'];
  for (const [pattern, status] of STATUS_WORDS) {
    [found, rest] = take(rest, pattern);
    if (found) statuses.push(status);
  }

  const nextMonday = resolveDate('monday', today);
  const limits = [
    [/\b(?:overdue|late)\b/, () => today],
    [/\b(?:due )?this week\b/, () => nextMonday],
    [/\b(?:due )?next week\b/, () => addDays(nextMonday, 7)],
    [regex(String.raw`\b(?:due )?before ${DATE}`), (m) => resolveDate(m[1], today)],
    [regex(String.raw`\b(?:due|by)(?: (?:on|by|until))? ${DATE}`), (m) => addDays(resolveDate(m[1], today), 1)],
  ];
  for (const [pattern, limit] of limits) {
    if (filters.dueBefore) break;
    [found, rest] = take(rest, pattern);
    if (found) filters.dueBefore = limit(found);
  }
  if (/\bdue\b/.test(rest) && !filters.dueBefore) {
    return ask('I can only list tasks due before a date. Try "due this week", "overdue" or "due before" with a date written as YYYY-MM-DD.');
  }

  // A word right before "tasks" is probably a search word: "show my login tasks".
  const leftover = (value) => value.replace(LIST_FILLER, ' ').replace(/[\s,.!?]+/g, ' ').trim();
  const guess = !filters.q && rest.match(/\b([a-z][\w-]*)\s+tasks\b/)?.[1];
  let guessed = false;
  if (guess && leftover(guess)) {
    filters.q = guess;
    guessed = true;
    rest = rest.replace(regex(String.raw`\b${guess}\s+tasks\b`), 'tasks');
  }
  if (leftover(rest)) {
    return ask(`I did not understand "${leftover(rest)}". I can filter tasks by status, priority, due date and words in their text.`);
  }

  // A due date filter is about work still to do. list_tasks takes one status and one priority per call.
  if (!statuses.length && filters.dueBefore) statuses = ['pending', 'in_progress'];
  const calls = (priorities.length ? priorities : [null]).flatMap((priority) =>
    (statuses.length ? statuses : [null]).map((status) =>
      call('list_tasks', { ...(priority && { priority }), ...(status && { status }), ...filters }),
    ),
  );
  return { calls, guessed: guessed ? filters.q : null };
}

// ---------- the whole message ----------

function planMessage(message, today) {
  // "Can you delete task 3?" is a request, "mark task 3 as done?" is not.
  const isPoliteRequest = /^\W*(?:please\s+)?(?:can|could|would|will) you\b/i.test(message);
  const command = withoutPoliteWords(message).replace(isPoliteRequest ? /[\s.!?]+$/ : /[\s.!]+$/, '');
  const search = call('search_knowledge_base', { query: message });
  if (!command || /^(?:hi|hello|hey|thanks|thank you|help)\W*$/i.test(command)) return ask('What would you like to do with your tasks?');
  if (/^what can you do\b/i.test(command)) return { calls: [call('search_knowledge_base', { query: 'What can the assistant do?' })] };
  if (/^(?:yes|confirm|ok|sure|(?:ok )?do it)\W*$/i.test(command)) {
    return ask('There is nothing to confirm in this message. To confirm a deletion, use the Confirm button next to it. What would you like to do?');
  }

  const create = planCreate(command, message, today);
  if (create) return create;
  if (asksForChange(command) || (!looksLikeRead(command) && parseChange(command, today))) return planChange(command, today);

  const ids = idsInMessage(command);
  if (ids.length) {
    const reads = ids.slice(0, 5).map((id) => call('get_task', { id }));
    return { calls: ASKS_RULE.test(command) ? [search, ...reads] : reads };
  }
  const list = planList(command, today);
  if (list?.calls && ASKS_RULE.test(command)) return { ...list, calls: [search, ...list.calls] };
  return list ?? { calls: [search] };
}

// ---------- steps that depend on earlier results ----------

/** Picks the level whose line in the priority guide shares the most words with the title; medium on a tie. */
function priorityFromGuide(title, results) {
  const guide = results.find((item) => item.docId === 'priority-definitions');
  const words = new Set(tokenize(title).filter((word) => word !== 'fix')); // starts most titles, says nothing about urgency
  const scores = { high: 0, medium: 0, low: 0 };
  for (const [, level, text] of (guide?.text ?? '').matchAll(/^- (High|Medium|Low): (.+)$/gm)) {
    scores[level.toLowerCase()] = new Set(tokenize(text).filter((word) => words.has(word))).size;
  }
  const best = Math.max(...Object.values(scores));
  const winners = Object.keys(scores).filter((level) => scores[level] === best);
  return winners.length === 1 ? winners[0] : 'medium';
}

/** Results of the tools called so far, oldest first. */
function resultsSoFar(messages) {
  return messages
    .filter((entry) => entry.role === 'user')
    .slice(1)
    .flatMap((entry) => entry.content.map((block) => ({ failed: Boolean(block.is_error), output: JSON.parse(block.content) })));
}

function nextStep(message, today, done) {
  const plan = planMessage(message, today);
  const last = done.at(-1);
  if (plan.ask) return [call('ask_user', { question: plan.ask })];
  if (last?.failed) return [];
  if (plan.calls) {
    if (!done.length) return plan.calls;
    if (plan.guessed && done.length === plan.calls.length && done.every((item) => item.output.total === 0)) {
      return [call('ask_user', { question: `No matching task contains "${plan.guessed}". If that was not a search word, please rephrase the request.` })];
    }
    return [];
  }

  if (plan.create) {
    if (last && !last.output.results) return []; // the task was created
    if (!plan.wantsAdvice) return [call('create_task', plan.create)];
    if (!last) return [call('search_knowledge_base', { query: `${plan.create.title} priority high medium low` })];
    if (!last.output.results.length && done.length === 1) {
      return [call('search_knowledge_base', { query: 'high medium low priority' })];
    }
    const priority = plan.create.priority ?? priorityFromGuide(plan.create.title, last.output.results);
    return [call('create_task', { ...plan.create, priority })];
  }

  // plan.find: look the task up by its words, then act only on a single match.
  if (!last) return [call('list_tasks', { q: plan.find })];
  if (done.length > 1) return [];
  const { tasks, total } = last.output;
  if (total === 1) return [plan.act(tasks[0].id)];
  if (!total) return [call('ask_user', { question: `I found no task containing "${plan.find}". Which task id should I ${plan.action}?` })];
  const options = tasks.slice(0, 10).map((task) => `- Task ${task.id}: ${task.title} (${task.status.replace('_', ' ')})`);
  return [
    call('ask_user', {
      question: `${total} tasks contain "${plan.find}":\n${options.join('\n')}\nNothing was changed. Which task id should I ${plan.action}?`,
    }),
  ];
}

export const offlinePlanner = {
  mode: 'offline',
  async next({ messages }) {
    const [dateBlock, messageBlock] = messages[0].content;
    const today = dateBlock.text.match(/\d{4}-\d{2}-\d{2}/)[0];
    const step = nextStep(messageBlock.text, today, resultsSoFar(messages));
    return {
      content: step.map(({ name, input }, index) => ({ type: 'tool_use', id: `offline_${messages.length}_${index}`, name, input })),
    };
  },
};
