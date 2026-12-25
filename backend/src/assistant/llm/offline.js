// NOT an LLM. A small rule-based planner with the same interface as the Claude client, so the app and its tests
// run without an API key, and reads keep working when the model is down. It only understands common phrasings.
// It chooses tools; the agent runs them, applies the guards and writes the answer from the results.
import { idsInMessage } from '../guards.js';
import { tokenize } from '../retrieval.js';

const DAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const DATE = String.raw`(\d{4}-\d{2}-\d{2}|today|tomorrow|(?:next |this |on )?(?:${DAY_NAMES.join('|')}))`;
const POLITE = /^(?:(?:please|hey|hi|hello|ok|can you|could you|would you|will you|i want to|i want you to|i need to|i need you to|i'd like to|i would like to|let's)[\s,]+)+/i;
const ASKS_ADVICE = /\b(what|which)\s+priority\b|\bpriority\s+(it|this)\s+should\b|\b(suggest|recommend|right|correct)\b.*\bpriority\b/i;
const ASKS_RULE =
  /\b(should|means?|difference|happens?|polic(y|ies)|rules?|how (do|to|can|long|often)|why|define|definition|explain|guidelines?|allowed|default)\b/i;
const FILLER = new Set(
  `a an the all any every my our me i we you is are was do does have has there to of in on at by for with and or that this
  it its one ones show list display find search see view get give tell check look up open what which how many task tasks todo
  todos item items status priority priorities due date dates please currently now right still not yet only just
  about containing mentioning matching called named titled everything first`.split(/\s+/),
);

// ---------- dates ----------

function addDays(iso, days) {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function resolveDate(text, today) {
  const word = text.toLowerCase().replace(/^(next|this|on) /, '');
  if (word === 'today') return today;
  if (word === 'tomorrow') return addDays(today, 1);
  const day = DAY_NAMES.indexOf(word);
  if (day < 0) return text; // already a date; the task service rejects impossible ones
  const current = new Date(`${today}T00:00:00Z`).getUTCDay();
  return addDays(today, (day - current + 7) % 7 || 7);
}

// ---------- understanding the message ----------

const ask = (question) => ({ ask: question });
const call = (name, input) => ({ name, input });

function planCreate(command, message, today) {
  const match = command.match(/^(?:create|add|make|log|open|new)\s+(?:me\s+)?(?:an?\s+|the\s+|another\s+)?(?:new\s+)?(?:(high|medium|low)[- ]priority\s+)?(?:task|to-?do|reminder)\b(?!\s*#?\d)\s*(?:to\b|for\b|called\b|named\b|titled\b|about\b|:)?\s*(.*)$/is);
  if (!match) return null;
  let rest = match[2];
  if (/\band\s+(?:(?:create|add|delete|remove|update|show|list)\s+)?(?:an?other\s+|an?\s+|the\s+|my\s+)?(?:\w+\s+)?tasks?\b/i.test(rest)) {
    return ask('I can do one thing per message. Which part should I do first?');
  }
  const wantsAdvice = ASKS_ADVICE.test(message);
  rest = rest.replace(/[\s,;.]*\b(?:and|then|also)?\s*(?:tell|let|explain|suggest|recommend|advise|what|which|decide)\b[^.]*\bpriority\b.*$/is, '');

  const fields = {};
  let priority = match[1]?.toLowerCase();
  rest = rest.replace(/[\s,;]*\b(?:and\s+)?(?:with\s+|as\s+|at\s+)?(?:an?\s+)?(?:(high|medium|low)[- ]priority|priority\s*(?:is|of|to|:|=)?\s*(high|medium|low))\b/i, (_, a, b) => {
    priority = (a ?? b).toLowerCase();
    return '';
  });
  rest = rest.replace(new RegExp(String.raw`[\s,;]*\b(?:and\s+)?(?:due(?:\s+date)?|by)\s*(?:is\s+|on\s+|by\s+|:\s*)?${DATE}\b`, 'i'), (_, date) => {
    fields.dueDate = resolveDate(date, today);
    return '';
  });
  if (/\bdue\b/i.test(rest)) return ask('I did not understand the due date. Please write it as YYYY-MM-DD.');
  if (priority) fields.priority = priority;

  const title = rest.trim().replace(/^["'“]+|["'”.,;!]+$/g, '').trim();
  if (!title) return ask('What should the new task be about?');
  return {
    create: {
      title: title[0].toUpperCase() + title.slice(1),
      description: `Requested through the assistant: "${message.trim()}"`,
      ...fields,
    },
    wantsAdvice,
  };
}

/** Works out which fields an update should change. Returns { fields } or { ask }. */
function parseChanges(command, today) {
  const text = command.match(/\b(title|description)\b.*?\bto\b\s*:?\s*(.+)$/is) ?? command.match(/^(rename)\b.*?\bto\b\s*:?\s*(.+)$/is);
  if (text) {
    const field = text[1].toLowerCase() === 'description' ? 'description' : 'title';
    return { fields: { [field]: text[2].trim().replace(/^["'“]+|["'”]+$/g, '') } };
  }
  if (/^(remove|clear|delete)\b.*\bdue date\b/i.test(command)) return { fields: { dueDate: null } };

  // Only the words after the task reference describe the new values: "mark the login task as completed".
  const [, afterId] = command.match(/(?:tasks?|id)?\s*#?\d+\b(?![-/.]\d)(.*)$/is) ?? [];
  const [, afterTo] = command.match(/\b(?:to|as|for)\b(.*)$/is) ?? [];
  const values = (afterId?.trim() ? afterId : (afterTo ?? '')).replace(/\bfrom\s+(?:in[ _-]progress|\w+)/i, '');

  const fields = {};
  const priorities = [...new Set(values.toLowerCase().match(/\b(high|medium|low)\b/g) ?? [])];
  if (priorities.length > 1) return ask('Which priority do you want: high, medium or low?');
  if (priorities.length) [fields.priority] = priorities;

  const statuses = [];
  if (/\b(completed?|done|finished|closed)\b/i.test(values) || /^(complete|finish|close)\b/i.test(command)) statuses.push('completed');
  if (/\b(in[ _-]?progress|started)\b/i.test(values) || /^start\b/i.test(command)) statuses.push('in_progress');
  if (/\bpending\b/i.test(values) || (/^re-?open\b/i.test(command) && !statuses.length)) statuses.push('pending');
  if (/\bnot\b/i.test(values) || statuses.length > 1) return ask('Which status do you want: pending, in progress or completed?');
  if (statuses.length) [fields.status] = statuses;

  const date = values.match(new RegExp(String.raw`\b${DATE}(?![-\d])`, 'i'));
  if (date) fields.dueDate = resolveDate(date[1], today);
  else if (/\bdue\b/i.test(values)) return ask('I did not understand the due date. Please write it as YYYY-MM-DD.');
  return { fields };
}

/** "delete the login task" -> "login". Empty when the message names no task. */
function targetWords(command) {
  return command
    .replace(/^\S+\s+/, '')
    .replace(/\b(?:to|as)\b.*$/is, '')
    .toLowerCase()
    .replace(/[^\w\s-]/g, ' ')
    .split(/\s+/)
    .filter((word) => word && !FILLER.has(word))
    .join(' ');
}

function planChange(command, today) {
  const isDelete = /^(delete|remove|erase|get rid of|trash)\b/i.test(command) && !/\b(due date|priority|description|title)\b|\bfrom\s+(the\s+)?(\w+\s+)?task\b/i.test(command);
  const isUpdate = /^(update|change|set|mark|move|rename|edit|complete|finish|close|start|re-?open|raise|lower|reschedule|make|remove|clear|delete|postpone|push)\b/i.test(command);
  if (!isDelete && !isUpdate) return null;
  const action = isDelete ? 'delete' : 'update';

  const ids = idsInMessage(command);
  if (ids.length > 1) return ask(`I can ${action} one task per message. Which one should I start with?`);
  const changes = isDelete ? {} : parseChanges(command, today);
  const words = ids.length ? '' : targetWords(command);
  if (!ids.length && !words) return ask(`Which task should I ${action}? Please give its id${isDelete ? '' : ' and what to change'}.`);
  if (changes.ask) return changes;
  if (!isDelete && !Object.keys(changes.fields).length) {
    return ask('What should I change: title, description, status, priority or due date? Please repeat the task id with it.');
  }
  const act = (id) => (isDelete ? call('delete_task', { id }) : call('update_task', { id, fields: changes.fields }));
  return ids.length ? { calls: [act(ids[0])] } : { find: words, act, action };
}

function planList(text, today) {
  // "show my tasks and explain ...": the second part is answered from the guides.
  const lower = text.toLowerCase().replace(/\s+and\s+(explain|tell|what|how|why)\b.*$/, '');
  const asksToShow = /^(show|list|display|find|search|see|view|give me|get)\s+(?:me\s+)?(?!how|what|.*\bpolic)/.test(lower) && /\b(tasks?|to-?dos?|overdue|due)\b/.test(lower);
  const asksWhich =
    /^(what|which|any|anything|how many|do i have|are there|is there|what's|my)\b/.test(lower) &&
    /\b(tasks|overdue|due|to-?dos?)\b/.test(lower) &&
    !ASKS_RULE.test(lower);
  if (!asksToShow && !asksWhich) return null;

  let rest = lower;
  const take = (pattern) => {
    const match = rest.match(pattern);
    if (match) rest = rest.replace(match[0], ' ');
    return match;
  };
  const filters = {};
  let unfinished = false;
  const priority = take(/\b(high|medium|low)\b/);
  if (priority) filters.priority = priority[1];
  if (take(/\b(unfinished|incomplete|open|not (completed|done|finished))\b/)) unfinished = true;
  else if (take(/\b(completed|done|finished)\b/)) filters.status = 'completed';
  else if (take(/\bin[ _-]progress\b/)) filters.status = 'in_progress';
  else if (take(/\bpending\b/)) filters.status = 'pending';

  if (take(/\b(overdue|late)\b/)) filters.dueBefore = today;
  else if (take(/\bthis week\b/)) filters.dueBefore = resolveDate('monday', today);
  else if (take(/\bnext week\b/)) filters.dueBefore = addDays(resolveDate('monday', today), 7);
  else {
    const before = take(new RegExp(String.raw`\bbefore ${DATE}`));
    const until = !before && take(new RegExp(String.raw`\b(?:due|by)\b.*?${DATE}`));
    if (before) filters.dueBefore = resolveDate(before[1], today);
    else if (until) filters.dueBefore = addDays(resolveDate(until[1], today), 1);
    else if (/\bdue\b/.test(rest) && !/\bdue dates?\b/.test(rest)) {
      return ask('Which due date do you mean? For example "due this week" or a date written as YYYY-MM-DD.');
    }
  }
  const words = rest
    .replace(/[^\w\s-]/g, ' ')
    .split(/\s+/)
    .filter((word) => word && !FILLER.has(word));
  if (words.length) filters.q = words.join(' ');

  // A due filter is about work that is still to do, and list_tasks takes one status per call.
  if (!filters.status && (unfinished || filters.dueBefore)) {
    return { calls: ['pending', 'in_progress'].map((status) => call('list_tasks', { ...filters, status })) };
  }
  return { calls: [call('list_tasks', filters)] };
}

function planMessage(message, today) {
  const command = message
    .trim()
    .replace(POLITE, '')
    .replace(/^(?:the\s+)?task\s+#?(\d+)\s+is\s+(?:now\s+)?(?:done|completed?|finished)[.!]*$/i, 'mark task $1 as completed');
  const search = call('search_knowledge_base', { query: message });
  if (!command || /^(hi|hello|hey|thanks|thank you|help)\W*$/i.test(command)) return ask('What would you like to do with your tasks?');
  if (/^what can you do\b/i.test(command)) return { calls: [call('search_knowledge_base', { query: 'What can the assistant do?' })] };
  if (/^(yes|confirm|ok|sure|do it)\W*$/i.test(command)) {
    return ask('There is nothing to confirm in this message. To confirm a deletion, use the Confirm button next to it. What would you like to do?');
  }
  const change = planCreate(command, message, today) ?? planChange(command, today);
  if (change) return change;

  const ids = idsInMessage(command);
  if (ids.length) {
    const reads = ids.slice(0, 5).map((id) => call('get_task', { id }));
    return { calls: ASKS_RULE.test(command) ? [search, ...reads] : reads };
  }
  const list = planList(command, today);
  if (list?.calls && ASKS_RULE.test(command)) return { calls: [search, ...list.calls] };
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
  if (plan.calls) return done.length ? [] : plan.calls;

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
