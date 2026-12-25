import { WRITE_TOOLS } from './tools.js';
import { idsInMessage } from './guards.js';

export const CANNOT_VERIFY =
  "I can't verify that. I can only answer from the task guides and your task list, and neither of them covers it.";

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const CLAIMS_CHANGE =
  /\b(?:I|I've|I have|has been|have been|was|were|is now|successfully)\s+(?:(?:now|just|also|successfully|been)\s+)*(created|added|updated|changed|marked|set|moved|deleted|removed)\b|^\s*(created|added|updated|deleted|removed|done)\b|\b(is now (?:completed|done|pending|in progress|high|medium|low))\b/gim;

const succeeded = (turn, names) => turn.toolCalls.filter((call) => call.result && names.includes(call.name));
const writesDone = (turn) => succeeded(turn, ['create_task', 'update_task']);
const target = ({ arguments: args }) => args.id ?? args.title;

/** Failed calls that no later call made good. */
export function openFailures(turn) {
  return turn.toolCalls.filter(
    (call, index) =>
      call.error &&
      !turn.toolCalls
        .slice(index + 1)
        .some(
          (later) =>
            later.name === call.name && !later.error && (target(later) === target(call) || call.error.code === 'MISSING_ID'),
        ),
  );
}

function datesIn(text) {
  const iso = text.match(/\b\d{4}-\d{2}-\d{2}\b/g) ?? [];
  const month = `(${MONTHS.join('|')})[a-z]*`;
  const named = [
    ...[...text.matchAll(new RegExp(`\\b${month}\\.? (\\d{1,2})\\b`, 'gi'))].map((m) => [m[1], m[2]]),
    ...[...text.matchAll(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)? ${month}\\b`, 'gi'))].map((m) => [m[2], m[1]]),
  ].map(([name, day]) => {
    const number = MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1;
    return `-${String(number).padStart(2, '0')}-${day.padStart(2, '0')}`;
  });
  return [...iso, ...named];
}

/** Returns why the model's answer cannot be trusted, or null when every checkable fact has a source. */
export function findGroundingProblem(turn, answer, today) {
  const results = turn.toolCalls.filter((call) => call.result).map((call) => call.result);
  const tasks = results.flatMap((result) => result.tasks ?? [result]);
  const sources = [turn.message, today, JSON.stringify(tasks), ...turn.evidence.map((item) => item.text)].join('\n');

  const knownIds = new Set([...tasks.map((task) => task.id), ...idsInMessage(turn.message)]);
  if (idsInMessage(answer).some((id) => !knownIds.has(id))) return 'unknown_task_id';
  if (datesIn(answer).some((date) => !sources.includes(date))) return 'unknown_date';

  const cited = [...answer.matchAll(/\[([a-z][a-z0-9-]+)\]/g)].map((match) => match[1]);
  const knownDocs = turn.evidence.map((item) => item.docId);
  if (cited.some((docId) => !knownDocs.includes(docId))) return 'unknown_document';

  const writes = writesDone(turn);
  const claims = answer.replace(/\b(?:nothing|none|no \w+)\s+(?:has been|have been|was|were)\s+\w+/gi, '');
  for (const match of claims.matchAll(CLAIMS_CHANGE)) {
    const verb = (match[1] ?? match[2] ?? match[3]).toLowerCase();
    // A deletion never happens inside a model turn, so that claim is always false here.
    const possible = /delet|remov/.test(verb) ? [] : /creat|add/.test(verb) ? ['create_task'] : ['create_task', 'update_task'];
    if (!writes.some((call) => possible.includes(call.name))) return 'claimed_change_not_made';
  }
  const mentioned = idsInMessage(answer);
  if (writes.some((call) => !mentioned.includes(call.result.id))) return 'change_not_reported';

  if (!turn.toolCalls.length) {
    if (turn.evidence.length && !cited.length && !/can(?:'|’|no)t verify/i.test(answer)) return 'no_citation';
    // Only guide text is available here at most, so any other number ("within 24 hours") is made up.
    const numbers = answer.replace(/^\s*\d+[.)]\s/gm, '').match(/\d+/g) ?? [];
    const known = new Set(sources.match(/\d+/g));
    if (numbers.some((number) => !known.has(number))) return 'unknown_number';
  }
  return null;
}

const facts = (task) =>
  `${task.priority} priority, ${task.status.replace('_', ' ')}, ${task.dueDate ? `due ${task.dueDate}` : 'no due date'}`;

function renderLists(calls) {
  const tasks = [...new Map(calls.flatMap((call) => call.result.tasks).map((task) => [task.id, task])).values()];
  const total = calls.length === 1 ? calls[0].result.total : tasks.length;
  const values = (key) => [...new Set(calls.map((call) => call.arguments[key]).filter(Boolean))];
  const filters = [
    values('priority').length && `${values('priority').join(' or ')} priority`,
    values('status').join(' or ').replaceAll('_', ' '),
    values('dueBefore').length && `due before ${values('dueBefore').join(' or ')}`,
    values('q').length && `containing "${values('q').join('" or "')}"`,
  ].filter(Boolean);
  const suffix = filters.length ? ` (${filters.join(', ')})` : '';
  if (!tasks.length) return `No tasks found${suffix}.`;
  const heading = `Found ${total} ${total === 1 ? 'task' : 'tasks'}${suffix}`;
  const shown = tasks.length < total ? `, showing the first ${tasks.length}` : '';
  return [`${heading}${shown}:`, ...tasks.map((task) => `- Task ${task.id}: ${task.title} (${facts(task)})`)].join('\n');
}

const ACTION = {
  list_tasks: 'read the task list',
  get_task: 'read the task',
  create_task: 'create the task',
  update_task: 'update the task',
  delete_task: 'delete the task',
};

/** Builds the answer from the real results only. Used offline and whenever the model's text is not safe to show. */
export function renderAnswer(turn) {
  const parts = [];
  for (const { name, result } of writesDone(turn)) {
    parts.push(`${name === 'create_task' ? 'Created' : 'Updated'} task ${result.id}: "${result.title}" (${facts(result)}).`);
  }
  if (turn.needsConfirmation) {
    const { task } = turn.needsConfirmation;
    parts.push(
      `Do you want to delete task ${task.id}: "${task.title}" (${facts(task)})? This is permanent. Nothing has been deleted yet. Confirm to delete it, or cancel to keep it.`,
    );
  }
  for (const { name, error } of openFailures(turn)) parts.push(`I could not ${ACTION[name]}. ${error.message}`);

  // A list that only served to find the task to change is noise, unless the user asked to see it.
  const changing = turn.toolCalls.some((call) => WRITE_TOOLS.has(call.name));
  if (!changing || /\b(show|list|display)\b/i.test(turn.message)) {
    const lists = succeeded(turn, ['list_tasks']);
    if (lists.length) parts.push(renderLists(lists));
    for (const { result: task } of succeeded(turn, ['get_task'])) {
      parts.push(`Task ${task.id}: "${task.title}" (${facts(task)}).\n${task.description}`);
    }
  }

  const [best] = turn.evidence;
  if (best) parts.push(`From the guide "${best.title}":\n${best.passage} [${best.docId}]`);
  else if (turn.retrieval) parts.push('The task guides do not cover the rest of your question, so I can\'t verify that part.');
  return parts.join('\n\n');
}
