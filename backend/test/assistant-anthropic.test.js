// The Claude client against a local fake of the Messages API. No request leaves this machine.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, beforeEach, test } from 'node:test';
import { handleChat } from '../src/assistant/agent.js';
import { createAnthropicLlm } from '../src/assistant/llm/anthropic.js';
import { listTasks, resetTasks } from '../src/services/taskService.js';

process.env.NODE_ENV = 'test';
process.env.LLM_MODEL = 'claude-opus-5-6';

let server;
let baseURL;
let requests = [];
let replies = []; // the last one repeats

const message = (content, stop_reason) => ({
  status: 200,
  body: {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5-6',
    content,
    stop_reason,
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  },
});
const text = (value) => message([{ type: 'text', text: value }], 'end_turn');
const toolUse = (id, name, input) => ({ type: 'tool_use', id, name, input });
const failure = (status) => ({ status, body: { type: 'error', error: { type: 'api_error', message: 'fake failure' } } });

before(async () => {
  server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push({ url: req.url, body: JSON.parse(raw) });
    const reply = replies.length > 1 ? replies.shift() : replies[0];
    if (reply === 'hang') return;
    res.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers });
    res.end(JSON.stringify(reply.body));
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  baseURL = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});
beforeEach(() => {
  requests = [];
  resetTasks();
});

const client = (options = {}) => createAnthropicLlm({ baseURL, apiKey: 'fake-key-for-local-server', ...options });
const ask = (llm) =>
  llm.next({ system: 'S', messages: [{ role: 'user', content: 'hi' }], tools: [], signal: new AbortController().signal });

test('runs a whole turn: request shape, thinking blocks kept, all results in one message', async () => {
  const first = [
    { type: 'thinking', thinking: '', signature: 'abc' },
    toolUse('toolu_1', 'get_task', { id: 3 }),
    toolUse('toolu_2', 'get_task', { id: 9999 }),
  ];
  replies = [message(first, 'tool_use'), text('Task 3 exists.')];
  const response = await handleChat({ message: 'Show task 3 and 9999', llm: client(), requestId: 'r' });

  assert.equal(response.mode, 'llm');
  assert.match(response.answer, /9999 was not found/);
  assert.equal(requests.length, 2);
  const [{ url, body }, second] = requests;
  assert.match(url, /^\/v1\/messages/);
  assert.equal(body.model, 'claude-opus-5-6');
  assert.deepEqual(body.output_config, { effort: 'low' });
  for (const field of ['temperature', 'tool_choice', 'stream', 'thinking']) assert.equal(field in body, false, field);
  assert.equal(body.tools.length, 7);
  assert.ok(body.tools.every((tool) => tool.input_schema.additionalProperties === false));
  assert.doesNotMatch(body.system, /\b20\d{2}\b/, 'the date is not in the system prompt');
  assert.match(body.messages[0].content[0].text, /^Today is \d{4}-\d{2}-\d{2} \(\w+day\)/);

  assert.equal(second.body.messages.length, 3);
  assert.deepEqual(second.body.messages[1], { role: 'assistant', content: first });
  assert.deepEqual(
    second.body.messages[2].content.map((block) => [block.type, block.tool_use_id, block.is_error ?? false]),
    [
      ['tool_result', 'toolu_1', false],
      ['tool_result', 'toolu_2', true],
    ],
  );
});

test('retries a server error once', async () => {
  replies = [failure(500), text('hello')];
  assert.equal((await ask(client())).content[0].text, 'hello');
  assert.equal(requests.length, 2);
});

test('gives up after one retry, and the turn falls back to basic search', async () => {
  replies = [failure(529)];
  const response = await handleChat({ message: 'Show my high priority tasks', llm: client(), requestId: 'r' });
  assert.equal(requests.length, 2);
  assert.equal(response.mode, 'fallback');
  assert.equal(response.toolCalls[0].name, 'list_tasks');
});

test('tool calls in a reply that stopped early are never run', async () => {
  const count = listTasks().total;
  for (const reason of ['refusal', 'max_tokens', 'schema_enforcement_failed', 'pause_turn']) {
    replies = [message([toolUse('toolu_1', 'create_task', { title: 'Call the bank', description: 'x' })], reason)];
    await assert.rejects(ask(client()), { code: `LLM_${reason.toUpperCase()}` });
    const response = await handleChat({ message: 'Create a task to call the bank', llm: client(), requestId: 'r' });
    assert.equal(response.mode, 'fallback');
    assert.equal(listTasks().total, count, reason);
  }
});

test('a slow reply times out', async () => {
  replies = ['hang'];
  await assert.rejects(ask(client({ timeout: 50 })), { code: 'LLM_REQUEST_FAILED' });
});

test('a timeout is not retried, and two timeouts open the circuit', async () => {
  const llm = client({ timeout: 50 });
  replies = ['hang'];
  await assert.rejects(ask(llm), { code: 'LLM_REQUEST_FAILED' });
  assert.equal(requests.length, 1);
  await assert.rejects(ask(llm), { code: 'LLM_REQUEST_FAILED' });
  await assert.rejects(ask(llm), { code: 'CIRCUIT_OPEN' });
  assert.equal(requests.length, 2);
});

test('a long retry-after is not waited for, and a rejected key is not retried', async () => {
  const startedAt = Date.now();
  replies = [{ ...failure(429), headers: { 'retry-after': '20' } }, text('hello')];
  assert.equal((await ask(client())).content[0].text, 'hello');
  assert.ok(Date.now() - startedAt < 3000);

  requests = [];
  replies = [failure(401)];
  await assert.rejects(ask(client()), { code: 'LLM_REQUEST_FAILED' });
  assert.equal(requests.length, 1);
});

test('a refusal is not described as an outage', async () => {
  replies = [message([], 'refusal')];
  for (const question of ['What is the default priority?', 'Create a task to call the bank']) {
    const response = await handleChat({ message: question, llm: client(), requestId: 'r' });
    assert.match(response.answer, /declined this request/);
    assert.doesNotMatch(response.answer, /unavailable/);
  }
});

test('the turn deadline cancels a slow request', async () => {
  process.env.ASSISTANT_DEADLINE_MS = '200';
  replies = ['hang'];
  const startedAt = Date.now();
  const response = await handleChat({ message: 'Show task 3', llm: client(), requestId: 'r' });
  delete process.env.ASSISTANT_DEADLINE_MS;
  assert.equal(response.mode, 'fallback');
  assert.ok(Date.now() - startedAt < 3000);
  assert.equal(requests.length, 1);
});

test('the circuit opens after 3 failed calls, then a trial call closes it again', async (t) => {
  const llm = client();
  replies = [failure(500)];
  for (let i = 0; i < 3; i += 1) await assert.rejects(ask(llm), { code: 'LLM_REQUEST_FAILED' });
  await assert.rejects(ask(llm), { code: 'CIRCUIT_OPEN' });
  assert.equal(requests.length, 6, 'each call was retried once, and no request was sent while open');

  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 30_001 });
  replies = [text('back')];
  assert.equal((await ask(llm)).content[0].text, 'back');
  assert.equal((await ask(llm)).content[0].text, 'back');
});
