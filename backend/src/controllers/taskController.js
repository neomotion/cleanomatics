import * as idempotency from '../services/idempotencyService.js';
import * as taskService from '../services/taskService.js';

export function list(req, res) {
  res.json(taskService.listTasks(req.query));
}

export function get(req, res) {
  res.json(taskService.getTask(req.params.id));
}

export async function create(req, res) {
  const { status, body, replayed } = await idempotency.run('tasks', req.idempotencyKey, req.body, () => ({
    status: 201,
    body: taskService.createTask(req.body, 'user'),
  }));
  if (replayed) res.set('Idempotent-Replayed', 'true');
  res.status(status).json(body);
}

export function update(req, res) {
  res.json(taskService.updateTask(req.params.id, req.body));
}

export function remove(req, res) {
  res.json(taskService.deleteTask(req.params.id));
}
