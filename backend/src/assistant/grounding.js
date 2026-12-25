import { WRITE_TOOLS } from './tools.js';
import { addDays, datesIn } from './dates.js';
import { asksForChange, digitsForWords, idsInMessage } from './guards.js';

export const CANNOT_VERIFY =
  "I can't verify that. I can only answer from the task guides and your task list, and neither of them covers it.";

const CHANGED = '(created|added|updated|changed|marked|set|moved|renamed|closed|completed|reopened|deleted|removed)';
const ADVERBS = String.raw`(?:(?:now|just|also|successfully)\s+)*`;
// "I have updated task 3", or a sentence that starts with "Updated ..." or "Done".
const SAYS_IT_CHANGED = new RegExp(
  String.raw`\b(?:I|we)(?:['’]ve|\s+have)?\s+${ADVERBS}${CHANGED}\b(?!\s+(?:nothing|no)\b)|^\W*(created|added|updated|deleted|removed|renamed|marked|done)\b(?!:|\s+(?:by|on|at)\b)`,
  'i',
);
// "Task 3 was updated" can also be history or a rule from a guide, so it counts only after a request for a change.
const SAYS_IT_WAS_CHANGED = new RegExp(String.raw`\b(?:has been|have been|was|were)\s+${ADVERBS}${CHANGED}\b`, 'i');
const STATED_STATUS = /\b(?:is|marked(?: as)?)\s+(?:(?:now|already|still|currently)\s+)*(?:marked\s+(?:as\s+)?)?(completed|pending|in progress)\b/i;
const STATED_PRIORITY = /\bis\s+(?:(?:now|already|still|currently)\s+)*(high|medium|low) priority\b/i;

const succeeded = (turn, names) => turn.toolCalls.filter((call) => call.result && names.includes(call.name));
const writesDone = (turn) => succeeded(turn, ['create_task', 'update_task']);
const target = ({ arguments: args }) => args.id ?? args.title;

/** Failed calls that no later call made good. A corrected call may differ, but only if the model saw the error first. */
export function openFailures(turn) {
  const corrected = (failed, later) =>
    target(later) === target(failed) ||
    (later.step > failed.step && ['MISSING_ID', 'VALIDATION_ERROR'].includes(failed.error.code));
  return turn.toolCalls.filter(
    (call, index) =>
      call.error &&
      !turn.toolCalls.slice(index + 1).some((later) => later.name === call.name && !later.error && corrected(call, later)),
  );
}

/** Dates the answer may mention: from the results, the guides, the user, the model's own filters, and around today. */
function hasUnknownDate(turn, answer, today, sources) {
  const limits = turn.toolCalls.flatMap((call) => datesIn(String(call.arguments.dueBefore)));
  const known = new Set([
    ...datesIn(sources, { anyCase: true }),
    ...[-1, 0, 1].map((days) => addDays(today, days)),
    ...limits.flatMap((date) => (Number.isNaN(Date.parse(date)) ? [] : [date, addDays(date, -1)])),
  ]);
  const thisYear = Number(today.slice(0, 4));
  return datesIn(answer).some((date) => {
    if (date.startsWith('-')) return ![...known].some((item) => item.endsWith(date));
    const userGaveNoYear = known.has(date.slice(4)) && [thisYear, thisYear + 1].includes(Number(date.slice(0, 4)));
    return !known.has(date) && !userGaveNoYear;
  });
}

/** A sentence about one task must agree with that task's real title, status and priority. */
function contradictsTask(sentence, tasks) {
  const ids = idsInMessage(sentence);
  const seen = tasks.filter((task) => task.id === ids[0]);
  if (ids.length !== 1 || !seen.length) return false;
  const task = seen.at(-1);
  const title = sentence.match(/\btask\s+#?\d+[\s:(-]*["“]([^"”]+)["”]/i)?.[1];
  const status = sentence.match(STATED_STATUS)?.[1].toLowerCase().replace(' ', '_');
  const priority = sentence.match(STATED_PRIORITY)?.[1].toLowerCase();
  return (
    (title && !seen.some((item) => item.title.toLowerCase().includes(title.toLowerCase().replace(/[.,]$/, '')))) ||
    (status && status !== task.status) ||
    (priority && priority !== task.priority)
  );
}

function claimsFalseChange(turn, sentence, writes) {
  const passive = sentence.match(SAYS_IT_WAS_CHANGED);
  const aboutThisTurn = asksForChange(turn.message) && !/\[[a-z-]+\]/.test(sentence);
  const aboutATask = idsInMessage(sentence).length > 0;
  const active = sentence.match(SAYS_IT_CHANGED);
  const verb = (active?.[1] ?? active?.[2] ?? passive?.[1])?.toLowerCase();
  if (!verb || /\b(?:nothing|none|no \w+)\s+(?:has been|have been|was|were)\b/i.test(sentence)) return false;
  const isDelete = /delet|remov/.test(verb);
  if (!active && !aboutThisTurn && !(isDelete && aboutATask)) return false;
  if (isDelete) return true; // nothing is ever deleted while the model is running
  return !writes.some((call) => call.name === 'create_task' || !/creat|add/.test(verb));
}

/** Returns why the model's answer cannot be trusted, or null when every checkable fact has a source. */
export function findGroundingProblem(turn, text, today) {
  // An example in a question ('for example "set task 4 to high"') is not a fact.
  const answer = turn.question ? text.replace(/\b(?:for example|e\.g\.|such as|like),?\s*["“][^"”]*["”]/gi, '') : text;
  const tasks = turn.toolCalls.flatMap(({ result }) => (result ? (result.tasks ?? [result.task ?? result]) : []));
  const sources = [turn.message, today, JSON.stringify(tasks), ...turn.evidence.map((item) => item.text)].join('\n');

  const mentioned = idsInMessage(answer);
  const knownIds = new Set([...tasks.map((task) => task.id), ...idsInMessage(turn.message)]);
  if (mentioned.some((id) => !knownIds.has(id))) return 'unknown_task_id';
  if (hasUnknownDate(turn, answer, today, sources)) return 'unknown_date';

  const knownDocs = turn.evidence.map((item) => item.docId);
  const cited = [...answer.matchAll(/\[([a-z0-9, -]+)\]/g)].flatMap((match) => match[1].split(/,\s*/)).filter((id) => id.includes('-'));
  if (cited.some((docId) => !knownDocs.includes(docId))) return 'unknown_document';

  const writes = writesDone(turn);
  const sentences = answer.split(/(?<=[.!?])\s+|\n/);
  if (sentences.some((sentence) => contradictsTask(sentence, tasks))) return 'contradicts_task';
  if (sentences.some((sentence) => claimsFalseChange(turn, sentence, writes))) return 'claimed_change_not_made';
  if (writes.some(({ result }) => !mentioned.includes(result.id) && !answer.includes(result.title))) return 'change_not_reported';

  if (!turn.toolCalls.length) {
    const namesGuide = knownDocs.some((docId) => answer.includes(docId));
    const declines = /\b(?:can(?:'|’|no)t|unable to|not able to) (?:verify|confirm)\b/i.test(answer);
    if (knownDocs.length && !turn.question && !namesGuide && !declines) return 'no_citation';
    // Only guide text is available here at most, so any other number ("within 24 hours") is made up.
    const numbers = answer.replace(/(^|\s)\d+[.)]\s/g, ' ').match(/\d+/g) ?? [];
    const known = new Set([...(sources.match(/\d+/g) ?? []), ...digitsForWords(sources)]);
    const fromDates = datesIn(answer).join(' ');
    if (numbers.some((number) => !known.has(number) && !fromDates.includes(number))) return 'unknown_number';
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
      const created = `Created ${task.createdAt.slice(0, 10)} by ${task.createdBy === 'assistant' ? 'the assistant' : 'a user'}.`;
      parts.push(`Task ${task.id}: "${task.title}" (${facts(task)}).\n${task.description}\n${created}`);
    }
  }

  const [best] = turn.evidence;
  if (best) parts.push(`From the guide "${best.title}":\n${best.passage} [${best.docId}]`);
  else if (turn.retrieval) parts.push('The task guides do not cover the rest of your question, so I can\'t verify that part.');
  return parts.join('\n\n');
}
