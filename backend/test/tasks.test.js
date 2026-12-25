import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { createApp } from '../src/app.js';
import { resetTasks } from '../src/services/taskService.js';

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

async function call(method, path, body) {
  const res = await fetch(baseUrl + path, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: res.status, headers: res.headers, body: await res.json() };
}

function assertError(res, status, code, field) {
  assert.equal(res.status, status);
  assert.equal(res.body.error.code, code);
  assert.ok(res.body.error.message);
  assert.ok(Array.isArray(res.body.error.details));
  if (field) assert.ok(res.body.error.details.some((detail) => detail.field === field));
}

const valid = { title: 'Send the invoice', description: 'Invoice 104 for March.' };

describe('GET /api/tasks', () => {
  test('returns every seeded task, newest first', async () => {
    const { status, body } = await call('GET', '/api/tasks');
    assert.equal(status, 200);
    assert.deepEqual(body.tasks.map((task) => task.id), [8, 7, 6, 5, 4, 3, 2, 1]);
    assert.deepEqual([body.total, body.page, body.limit], [8, 1, null]);
  });

  test('filters combine', async () => {
    const { body } = await call('GET', '/api/tasks?status=pending&priority=high');
    assert.deepEqual(body.tasks.map((task) => task.id), [8, 3]);
  });

  test('q searches title and description without case', async () => {
    assert.deepEqual((await call('GET', '/api/tasks?q=LOGIN')).body.tasks.map((t) => t.id), [2, 1]);
    assert.deepEqual((await call('GET', '/api/tasks?q=renewal')).body.tasks.map((t) => t.id), [6]);
    assert.equal((await call('GET', '/api/tasks?q=nothing-here')).body.total, 0);
  });

  test('dueBefore is strict and skips tasks without a due date', async () => {
    const { dueDate } = (await call('GET', '/api/tasks/1')).body;
    const { tasks } = (await call('GET', `/api/tasks?dueBefore=${dueDate}`)).body;
    assert.deepEqual(tasks.map((task) => task.id), [8, 3]);
    assert.equal((await call('GET', '/api/tasks?dueBefore=9999-12-31')).body.total, 7);
  });

  test('sorts by priority by rank, not alphabetically', async () => {
    const { tasks } = (await call('GET', '/api/tasks?sort=priority&order=desc')).body;
    assert.deepEqual(tasks.map((t) => t.priority), ['high', 'high', 'high', 'high', 'medium', 'medium', 'low', 'low']);
  });

  test('sorts by due date with missing dates last in both directions', async () => {
    const asc = (await call('GET', '/api/tasks?sort=dueDate&order=asc')).body.tasks.map((t) => t.id);
    const desc = (await call('GET', '/api/tasks?sort=dueDate&order=desc')).body.tasks.map((t) => t.id);
    assert.deepEqual(asc, [3, 8, 1, 6, 5, 2, 7, 4]);
    assert.deepEqual(desc, [7, 2, 5, 6, 1, 8, 3, 4]);
  });

  test('paginates and reports the full total', async () => {
    const { body } = await call('GET', '/api/tasks?page=2&limit=3');
    assert.deepEqual(body.tasks.map((task) => task.id), [5, 4, 3]);
    assert.deepEqual([body.total, body.page, body.limit], [8, 2, 3]);
    assert.deepEqual((await call('GET', '/api/tasks?page=9&limit=3')).body.tasks, []);
  });

  for (const [query, field] of [
    ['status=done', 'status'],
    ['priority=urgent', 'priority'],
    ['sort=title', 'sort'],
    ['order=up', 'order'],
    ['page=0', 'page'],
    ['page=abc', 'page'],
    ['limit=1.5', 'limit'],
    ['limit=', 'limit'],
    ['limit=101', 'limit'],
    ['dueBefore=2026-02-30', 'dueBefore'],
    ['colour=red', 'colour'],
    ['status=pending&status=completed', 'status'],
  ]) {
    test(`400 for ?${query}`, async () => {
      assertError(await call('GET', `/api/tasks?${query}`), 400, 'VALIDATION_ERROR', field);
    });
  }
});

describe('GET /api/tasks/:id', () => {
  test('returns the task', async () => {
    const { status, body } = await call('GET', '/api/tasks/1');
    assert.equal(status, 200);
    assert.equal(body.title, 'Fix login button on mobile');
  });

  test('404 when missing', async () => {
    assertError(await call('GET', '/api/tasks/999'), 404, 'NOT_FOUND');
  });

  for (const id of ['abc', '1.5', '0', '-1', '1e2']) {
    test(`400 for id ${id}`, async () => {
      assertError(await call('GET', `/api/tasks/${id}`), 400, 'VALIDATION_ERROR');
    });
  }
});

describe('POST /api/tasks', () => {
  test('creates with defaults and trims text', async () => {
    const { status, body } = await call('POST', '/api/tasks', { ...valid, title: '  Send the invoice ' });
    assert.equal(status, 201);
    const { createdAt, updatedAt, ...rest } = body;
    assert.deepEqual(rest, { id: 9, ...valid, status: 'pending', priority: 'medium', dueDate: null, createdBy: 'user' });
    assert.equal(createdAt, new Date(createdAt).toISOString());
    assert.equal(updatedAt, createdAt);
    assert.deepEqual((await call('GET', '/api/tasks/9')).body, body);
  });

  test('accepts every field, including a leap day', async () => {
    const input = { ...valid, status: 'in_progress', priority: 'high', dueDate: '2028-02-29' };
    const { status, body } = await call('POST', '/api/tasks', input);
    assert.equal(status, 201);
    assert.deepEqual({ ...body, ...input }, body);
  });

  for (const [name, body, field] of [
    ['missing title', { description: 'x' }, 'title'],
    ['blank title', { ...valid, title: '   ' }, 'title'],
    ['long title', { ...valid, title: 'x'.repeat(121) }, 'title'],
    ['non-text title', { ...valid, title: 5 }, 'title'],
    ['missing description', { title: 'x' }, 'description'],
    ['long description', { ...valid, description: 'x'.repeat(2001) }, 'description'],
    ['unknown status', { ...valid, status: 'done' }, 'status'],
    ['unknown priority', { ...valid, priority: 'urgent' }, 'priority'],
    ['impossible date', { ...valid, dueDate: '2026-02-30' }, 'dueDate'],
    ['non-leap Feb 29', { ...valid, dueDate: '2027-02-29' }, 'dueDate'],
    ['wrong date format', { ...valid, dueDate: '30/01/2026' }, 'dueDate'],
    ['unknown field', { ...valid, owner: 'me' }, 'owner'],
    ['client-supplied createdBy', { ...valid, createdBy: 'assistant' }, 'createdBy'],
  ]) {
    test(`400 for ${name}`, async () => {
      assertError(await call('POST', '/api/tasks', body), 400, 'VALIDATION_ERROR', field);
      assert.equal((await call('GET', '/api/tasks')).body.total, 8);
    });
  }

  test('lists every problem at once', async () => {
    const res = await call('POST', '/api/tasks', { priority: 'urgent' });
    assert.deepEqual(res.body.error.details.map((d) => d.field).sort(), ['description', 'priority', 'title']);
  });

  test('400 for a missing or non-object body', async () => {
    assertError(await call('POST', '/api/tasks'), 400, 'VALIDATION_ERROR');
    assertError(await call('POST', '/api/tasks', []), 400, 'VALIDATION_ERROR');
  });

  test('400 for malformed JSON', async () => {
    assertError(await call('POST', '/api/tasks', '{"title": '), 400, 'INVALID_JSON');
  });

  test('413 for a body over the limit', async () => {
    assertError(await call('POST', '/api/tasks', { title: 'x'.repeat(200_000) }), 413, 'PAYLOAD_TOO_LARGE');
  });
});

describe('PUT /api/tasks/:id', () => {
  test('changes only the given fields and never applies create defaults', async () => {
    const original = (await call('GET', '/api/tasks/1')).body;
    const { status, body } = await call('PUT', '/api/tasks/1', { title: 'New title' });
    assert.equal(status, 200);
    assert.deepEqual(body, { ...original, title: 'New title', updatedAt: body.updatedAt });
    assert.ok(body.updatedAt > original.updatedAt);
  });

  test('dueDate null clears the date', async () => {
    assert.equal((await call('PUT', '/api/tasks/1', { dueDate: null })).body.dueDate, null);
  });

  for (const [name, body] of [
    ['empty object', {}],
    ['unknown field', { id: 5 }],
    ['blank title', { title: ' ' }],
    ['bad status', { status: 'done' }],
    ['impossible date', { dueDate: '2026-02-30' }],
    ['null status', { status: null }],
  ]) {
    test(`400 for ${name}, and the task is unchanged`, async () => {
      const original = (await call('GET', '/api/tasks/1')).body;
      assertError(await call('PUT', '/api/tasks/1', body), 400, 'VALIDATION_ERROR');
      assert.deepEqual((await call('GET', '/api/tasks/1')).body, original);
    });
  }

  test('400 for a bad id, 404 for a missing task', async () => {
    assertError(await call('PUT', '/api/tasks/abc', { title: 'x' }), 400, 'VALIDATION_ERROR');
    assertError(await call('PUT', '/api/tasks/999', { title: 'x' }), 404, 'NOT_FOUND');
  });
});

describe('DELETE /api/tasks/:id', () => {
  test('returns the deleted task, then 404, and never reuses the id', async () => {
    const created = (await call('POST', '/api/tasks', valid)).body;
    const deleted = await call('DELETE', `/api/tasks/${created.id}`);
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.body, created);
    assertError(await call('DELETE', `/api/tasks/${created.id}`), 404, 'NOT_FOUND');
    assert.equal((await call('POST', '/api/tasks', valid)).body.id, created.id + 1);
  });

  test('400 for a bad id', async () => {
    assertError(await call('DELETE', '/api/tasks/1.5'), 400, 'VALIDATION_ERROR');
  });
});

describe('app', () => {
  test('health reports the assistant mode without leaking the key', async (t) => {
    const saved = { ...process.env };
    t.after(() => Object.assign(process.env, { LLM_PROVIDER: '', LLM_MODEL: '', ANTHROPIC_API_KEY: '' }, saved));

    Object.assign(process.env, { LLM_PROVIDER: '', LLM_MODEL: '', ANTHROPIC_API_KEY: '' });
    assert.deepEqual((await call('GET', '/api/health')).body, { status: 'ok', llm: 'offline', model: null });

    process.env.ANTHROPIC_API_KEY = 'test-value';
    assert.deepEqual((await call('GET', '/api/health')).body, {
      status: 'ok',
      llm: 'anthropic',
      model: 'claude-opus-5-6',
    });
  });

  test('unknown routes and badly encoded URLs give JSON errors', async () => {
    assertError(await call('GET', '/api/nope'), 404, 'NOT_FOUND');
    assertError(await call('PATCH', '/api/tasks/1', {}), 404, 'NOT_FOUND');
    assertError(await call('GET', '/api/tasks/%E0%A4%A'), 400, 'BAD_REQUEST');
  });

  test('serves the API docs', async () => {
    const res = await fetch(`${baseUrl}/api/docs/`);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /swagger-ui/);
  });

  test('CORS allows and exposes the idempotency headers for the frontend only', async () => {
    const preflight = (origin) =>
      fetch(`${baseUrl}/api/tasks`, {
        method: 'OPTIONS',
        headers: { Origin: origin, 'Access-Control-Request-Method': 'POST' },
      });
    const allowed = await preflight('http://localhost:5173');
    assert.equal(allowed.headers.get('access-control-allow-origin'), 'http://localhost:5173');
    assert.match(allowed.headers.get('access-control-allow-headers'), /Idempotency-Key/);
    const blocked = await preflight('http://evil.example');
    assert.equal(blocked.headers.get('access-control-allow-origin'), null);

    const res = await fetch(`${baseUrl}/api/tasks`, { headers: { Origin: 'http://localhost:5173' } });
    assert.match(res.headers.get('access-control-expose-headers'), /Idempotent-Replayed/);
  });
});
