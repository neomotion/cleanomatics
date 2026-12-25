import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import { createApp } from '../src/app.js';
import { run } from '../src/services/idempotencyService.js';
import { resetTasks } from '../src/services/taskService.js';

process.env.LLM_PROVIDER = 'offline';

let server;
let baseUrl;

before(async () => {
  server = createApp().listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://localhost:${server.address().port}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});
beforeEach(resetTasks);

async function post(path, body, key, headers = {}) {
  const res = await fetch(baseUrl + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(key && { 'Idempotency-Key': key }), ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const isJson = res.headers.get('content-type').includes('application/json');
  return {
    status: res.status,
    replayed: res.headers.get('idempotent-replayed'),
    type: res.headers.get('content-type'),
    body: isJson ? JSON.parse(text) : text,
  };
}

const countTasks = async () => (await (await fetch(`${baseUrl}/api/tasks`)).json()).total;
const valid = { title: 'Send the invoice', description: 'Invoice 104 for March.' };

describe('POST /api/tasks with Idempotency-Key', () => {
  test('replays the first response and creates one task', async () => {
    const key = randomUUID();
    const first = await post('/api/tasks', valid, key);
    const second = await post('/api/tasks', valid, key);
    assert.deepEqual([first.status, first.replayed], [201, null]);
    assert.deepEqual([second.status, second.replayed], [201, 'true']);
    assert.deepEqual(second.body, first.body);
    assert.equal(await countTasks(), 9);
  });

  test('concurrent duplicates create one task', async () => {
    const key = randomUUID();
    const results = await Promise.all(Array.from({ length: 10 }, () => post('/api/tasks', valid, key)));
    assert.equal(new Set(results.map((res) => res.body.id)).size, 1);
    assert.equal(results.filter((res) => res.replayed === null).length, 1);
    assert.equal(await countTasks(), 9);
  });

  test('409 when the key is reused with another body', async () => {
    const key = randomUUID();
    await post('/api/tasks', valid, key);
    const res = await post('/api/tasks', { ...valid, title: 'Other' }, key);
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'IDEMPOTENCY_KEY_REUSED');
    assert.equal(await countTasks(), 9);
  });

  test('a failed response is not stored, so the key can be used again', async () => {
    const key = randomUUID();
    assert.equal((await post('/api/tasks', { title: '' }, key)).status, 400);
    const retry = await post('/api/tasks', valid, key);
    assert.deepEqual([retry.status, retry.replayed], [201, null]);
  });

  test('without a key, or with different keys, every request creates a task', async () => {
    await post('/api/tasks', valid);
    await post('/api/tasks', valid);
    await post('/api/tasks', valid, randomUUID());
    await post('/api/tasks', valid, randomUUID());
    assert.equal(await countTasks(), 12);
  });

  test('accepts a 200 character key and rejects a longer one', async () => {
    const key = randomUUID().padEnd(200, 'x');
    assert.equal((await post('/api/tasks', valid, key)).status, 201);
    const res = await post('/api/tasks', valid, `${key}x`);
    assert.equal(res.status, 400);
    assert.equal(res.body.error.details[0].field, 'Idempotency-Key');
  });
});

describe('POST /api/assistant/chat', () => {
  const chat = { message: 'Show my high priority tasks' };
  const sse = { Accept: 'text/event-stream' };

  test('replays the same answer, for JSON and for the event stream', async () => {
    const key = randomUUID();
    const first = await post('/api/assistant/chat', chat, key);
    const second = await post('/api/assistant/chat', chat, key);
    assert.deepEqual([first.status, first.replayed], [200, null]);
    assert.equal(second.replayed, 'true');
    assert.deepEqual(second.body, first.body);

    const stream = await post('/api/assistant/chat', chat, key, sse);
    assert.equal(stream.replayed, 'true');
    assert.equal(stream.body, `event: final\ndata: ${JSON.stringify(first.body)}\n\n`);
  });

  test('concurrent streams with one key run the assistant once', async () => {
    const key = randomUUID();
    const streams = await Promise.all([1, 2, 3].map(() => post('/api/assistant/chat', chat, key, sse)));
    const finals = streams.map(({ type, body }) => {
      assert.match(type, /text\/event-stream/);
      assert.equal(body.match(/^event: final$/gm).length, 1);
      return JSON.parse(body.trim().split('\n').at(-1).slice('data: '.length));
    });
    assert.equal(new Set(finals.map((final) => final.requestId)).size, 1);
  });

  test('keys are separate per route', async () => {
    const key = randomUUID();
    assert.equal((await post('/api/tasks', valid, key)).status, 201);
    const res = await post('/api/assistant/chat', chat, key);
    assert.deepEqual([res.status, res.replayed], [200, null]);
  });

  test('409 on key reuse is a normal HTTP error, also for the event stream', async () => {
    const key = randomUUID();
    await post('/api/assistant/chat', chat, key);
    const res = await post('/api/assistant/chat', { message: 'Something else' }, key, sse);
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'IDEMPOTENCY_KEY_REUSED');
  });

  test('400 for invalid bodies, with a friendly message when empty', async () => {
    for (const body of [{}, { message: '   ' }]) {
      const res = await post('/api/assistant/chat', body);
      assert.equal(res.status, 400);
      assert.equal(res.body.error.message, 'Please type a message.');
    }
    for (const body of [{ message: 5 }, { message: 'x'.repeat(2001) }, { message: 'hi', confirm: 'yes' }, { message: 'hi', extra: 1 }]) {
      assert.equal((await post('/api/assistant/chat', body)).status, 400);
    }
  });
});

describe('idempotencyService.run', () => {
  const ok = () => ({ status: 200, body: 'ok' });

  test('a duplicate waits for the request that is still running', async () => {
    let finish;
    let calls = 0;
    const slow = () => {
      calls += 1;
      return new Promise((resolve) => { finish = resolve; });
    };
    const first = run('test', 'slow', {}, slow);
    const second = run('test', 'slow', {}, slow);
    finish({ status: 200, body: 'done' });
    assert.deepEqual(await first, { status: 200, body: 'done', replayed: false });
    assert.deepEqual(await second, { status: 200, body: 'done', replayed: true });
    assert.equal(calls, 1);
  });

  test('thrown errors and statuses from 400 are not stored', async () => {
    await assert.rejects(run('test', 'throws', {}, () => { throw new Error('boom'); }), /boom/);
    assert.equal((await run('test', 'throws', {}, ok)).replayed, false);
    await run('test', 'status', {}, () => ({ status: 500, body: null }));
    assert.equal((await run('test', 'status', {}, ok)).replayed, false);
  });

  test('stored responses expire after 10 minutes', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    await run('test', 'ttl', {}, ok);
    t.mock.timers.tick(10 * 60 * 1000 - 1);
    assert.equal((await run('test', 'ttl', {}, ok)).replayed, true);
    t.mock.timers.tick(1);
    assert.equal((await run('test', 'ttl', {}, ok)).replayed, false);
  });
});
