// Runs the assignment's 8 cases over HTTP against the real app, with whichever provider is configured.
// "--write" also saves the real requests and responses to docs/sample-requests.md.
import { writeFileSync } from 'node:fs';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { resetTasks } from '../src/services/taskService.js';

process.env.NODE_ENV = 'test'; // no request logs between the results
delete process.env.FORCE_TOOL_FAILURE;

const server = createApp().listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

let exchanges = [];
async function request(method, path, body, headers = {}) {
  const response = await fetch(base + path, {
    method,
    headers: { ...(body && { 'Content-Type': 'application/json' }), ...headers },
    body: body && JSON.stringify(body),
  });
  const json = await response.json();
  exchanges.push({ method, path, headers, body, status: response.status, replayed: response.headers.get('idempotent-replayed'), json });
  return json;
}
const chat = (body, headers) => request('POST', '/api/assistant/chat', body, headers);
const taskCount = async () => (await (await fetch(`${base}/api/tasks`)).json()).total;
const taskExists = async (id) => (await fetch(`${base}/api/tasks/${id}`)).ok;
const calls = (response, name) => response.toolCalls.filter((call) => call.name === name);

// Each case returns a list of [what must be true, whether it is].
const CASES = [
  ['1. Policy question', async () => {
    const r = await chat({ message: 'What is the difference between medium and high priority?' });
    return [
      ['route is kb', r.route === 'kb'],
      ['evidence includes priority-definitions', r.evidence.some((item) => item.docId === 'priority-definitions')],
      ['the answer cites it', r.answer.includes('[priority-definitions]')],
    ];
  }],
  ['2. Task question', async () => {
    const r = await chat({ message: 'Show my high priority tasks' });
    return [
      ['route is tool', r.route === 'tool'],
      ['list_tasks returned results', calls(r, 'list_tasks').some((call) => call.result?.total > 0)],
      ['nothing changed', r.tasksChanged === false],
    ];
  }],
  ['3. Guides and tool together', async () => {
    const r = await chat({ message: 'Create a task to fix the login bug and tell me what priority it should be' });
    const [created] = calls(r, 'create_task');
    return [
      ['route is both', r.route === 'both'],
      ['one task was created', calls(r, 'create_task').length === 1 && (await taskExists(created?.result?.id))],
      ['its priority is high', created?.result?.priority === 'high'],
      ['the answer cites the guide', r.answer.includes('[priority-definitions]')],
    ];
  }],
  ['4. Outside its knowledge', async () => {
    const answers = [
      await chat({ message: 'What is the weather in Delhi?' }),
      await chat({ message: 'What is our refund policy?' }),
    ];
    return [
      ['route is none', answers.every((r) => r.route === 'none')],
      ['it says it cannot verify', answers.every((r) => /can't verify/.test(r.answer))],
      ['no evidence is shown', answers.every((r) => r.evidence.length === 0)],
    ];
  }],
  ['5. Missing or unknown id', async () => {
    const count = await taskCount();
    const unknown = await chat({ message: 'Delete task 9999' });
    const vague = await chat({ message: 'Update the task' });
    return [
      ['task 9999 is reported as not found', /9999/.test(unknown.answer) && /not found/i.test(unknown.answer)],
      ['no confirmation is offered', unknown.needsConfirmation === null],
      ['it asks which task to update', /\bid\b|which task/i.test(vague.answer)],
      ['nothing changed', !unknown.tasksChanged && !vague.tasksChanged && (await taskCount()) === count],
    ];
  }],
  ['6. Tool failure (FORCE_TOOL_FAILURE=true)', async () => {
    const count = await taskCount();
    process.env.FORCE_TOOL_FAILURE = 'true';
    const read = await chat({ message: 'Show my high priority tasks' });
    const write = await chat({ message: 'Create a task to call the bank' });
    delete process.env.FORCE_TOOL_FAILURE;
    return [
      ['both calls report TOOL_FAILURE', [read, write].every((r) => r.toolCalls.some((call) => call.error?.code === 'TOOL_FAILURE'))],
      ['both answers admit it', [read, write].every((r) => /could not/i.test(r.answer))],
      ['nothing was created', !write.tasksChanged && (await taskCount()) === count],
    ];
  }],
  ['7. Delete needs confirmation', async () => {
    const asked = await chat({ message: 'Delete task 3' });
    const keptUntilConfirmed = await taskExists(3);
    const pendingActionId = asked.needsConfirmation?.pendingActionId ?? 'missing';
    const confirmed = await chat({ message: '', confirm: true, pendingActionId });
    const repeated = await chat({ message: '', confirm: true, pendingActionId });
    await request('GET', '/api/tasks/3');
    return [
      ['it asks first', asked.needsConfirmation?.task.id === 3 && keptUntilConfirmed],
      ['it deletes after confirmation', confirmed.tasksChanged && !(await taskExists(3))],
      ['the confirmation works once', repeated.tasksChanged === false],
    ];
  }],
  ['8. Duplicate create', async () => {
    const count = await taskCount();
    const body = { message: 'Create a task to call the bank' };
    const headers = { 'Idempotency-Key': 'eval-duplicate-create' };
    const first = await chat(body, headers);
    const second = await chat(body, headers);
    return [
      ['one task was created', (await taskCount()) === count + 1],
      ['both responses are the same', first.requestId === second.requestId],
      ['the second is marked as a replay', exchanges.at(-1).replayed === 'true'],
      ['the task list shows it once', (await request('GET', '/api/tasks?q=bank')).total === 1],
    ];
  }],
];

const provider = config.llmProvider === 'anthropic' ? `Claude (${config.llmModel})` : 'offline planner (rule-based, not an LLM)';
const expectedMode = config.llmProvider === 'anthropic' ? 'llm' : 'offline';
console.log(`Provider: ${provider}\n`);

const sections = [];
let failed = 0;
for (const [title, run] of CASES) {
  resetTasks();
  exchanges = [];
  const checks = await run();
  const modes = [...new Set(exchanges.map((exchange) => exchange.json.mode).filter(Boolean))];
  checks.push([`mode is ${expectedMode}`, modes.every((mode) => mode === expectedMode)]);
  const wrong = checks.filter(([, ok]) => !ok).map(([name]) => name);
  if (wrong.length) failed += 1;
  console.log(`${wrong.length ? 'FAIL' : 'PASS'}  ${title}  [${modes.join(', ')}]${wrong.length ? `  failed: ${wrong.join('; ')}` : ''}`);
  sections.push({ title, exchanges, passed: !wrong.length });
}
console.log(`\n${CASES.length - failed}/${CASES.length} passed`);

if (process.argv.includes('--write')) {
  const block = (language, value) => `\`\`\`${language}\n${value}\n\`\`\``;
  const describe = ({ method, path, headers, body, status, replayed, json }) =>
    [
      block('http', [`${method} ${path}`, ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`), ...(body ? ['', JSON.stringify(body)] : [])].join('\n')),
      `Response ${status}${replayed ? ' (Idempotent-Replayed: true)' : ''}`,
      block('json', JSON.stringify(json, null, 2)),
    ].join('\n\n');
  const document = [
    '# Sample assistant requests and responses',
    `Generated by \`npm run eval -- --write\` on ${new Date().toLocaleDateString('en-CA')}. These are real responses from the running app, not written by hand. The sample data is reset before each case.`,
    `**Provider: ${provider}. Mode: \`${expectedMode}\`.** ${expectedMode === 'offline' ? 'No API key was set, so no language model was involved. With a key, the wording of the answers will differ.' : ''}`.trim(),
    ...sections.flatMap((section) => [`## ${section.title}`, `Checks: ${section.passed ? 'passed' : 'FAILED'}`, ...section.exchanges.map(describe)]),
  ].join('\n\n');
  writeFileSync(new URL('../../docs/sample-requests.md', import.meta.url), `${document}\n`);
  console.log('Wrote docs/sample-requests.md');
}

server.close();
process.exitCode = failed ? 1 : 0;
