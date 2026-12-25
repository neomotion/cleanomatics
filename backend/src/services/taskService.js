import { AppError } from '../errors.js';
import { parse } from '../validation/parse.js';
import {
  PRIORITIES,
  createTaskSchema,
  idSchema,
  listQuerySchema,
  updateTaskSchema,
} from '../validation/taskSchemas.js';

const tasks = new Map();
let nextId = 1;

resetTasks();

export function listTasks(query = {}) {
  const { status, priority, q, dueBefore, sort, order, page, limit } = parse(listQuerySchema, query);
  const search = q?.toLowerCase();

  const matches = [...tasks.values()]
    .filter(
      (task) =>
        (!status || task.status === status) &&
        (!priority || task.priority === priority) &&
        (!search || `${task.title}\n${task.description}`.toLowerCase().includes(search)) &&
        // ISO dates compare correctly as plain strings.
        (!dueBefore || (task.dueDate !== null && task.dueDate < dueBefore)),
    )
    .sort(comparator(sort, order));

  const start = limit ? (page - 1) * limit : 0;
  return {
    tasks: matches.slice(start, limit ? start + limit : undefined).map(copy),
    total: matches.length,
    page: limit ? page : 1,
    limit: limit ?? null,
  };
}

export function getTask(id) {
  return copy(findTask(parse(idSchema, id)));
}

export function createTask(input, createdBy = 'user') {
  const fields = parse(createTaskSchema, input);
  const now = new Date().toISOString();
  const task = { id: nextId++, ...fields, createdAt: now, updatedAt: now, createdBy };
  tasks.set(task.id, task);
  return copy(task);
}

export function updateTask(id, input) {
  const taskId = parse(idSchema, id);
  const fields = parse(updateTaskSchema, input);
  const task = findTask(taskId);
  Object.assign(task, fields, { updatedAt: new Date().toISOString() });
  return copy(task);
}

export function deleteTask(id) {
  const task = findTask(parse(idSchema, id));
  tasks.delete(task.id);
  return copy(task);
}

/** Replaces all data with the sample tasks. Used at startup and by tests. */
export function resetTasks() {
  tasks.clear();
  const seeds = seedTasks();
  seeds.forEach((seed, index) => {
    const createdAt = new Date(Date.now() - (seeds.length - index) * 6 * 3_600_000).toISOString();
    tasks.set(index + 1, { id: index + 1, ...seed, createdAt, updatedAt: createdAt, createdBy: seed.createdBy ?? 'user' });
  });
  nextId = seeds.length + 1;
}

function findTask(id) {
  const task = tasks.get(id);
  if (!task) throw new AppError(404, 'NOT_FOUND', `Task ${id} was not found.`);
  return task;
}

function copy(task) {
  return { ...task };
}

function comparator(sort, order) {
  const direction = order === 'asc' ? 1 : -1;
  const valueOf = (task) => (sort === 'priority' ? PRIORITIES.indexOf(task.priority) : task[sort]);

  return (a, b) => {
    const left = valueOf(a);
    const right = valueOf(b);
    if (left === right) return (a.id - b.id) * direction;
    // Tasks without a due date go last in both directions.
    if (left === null) return 1;
    if (right === null) return -1;
    return (left < right ? -1 : 1) * direction;
  };
}

function daysFromToday(days) {
  const date = new Date();
  date.setDate(date.getDate() + days);
  // The en-CA locale formats a local date as YYYY-MM-DD.
  return date.toLocaleDateString('en-CA');
}

function seedTasks() {
  return [
    {
      title: 'Fix login button on mobile',
      description: 'The button does not respond to taps on small screens. Reproduce on a 375px viewport first.',
      status: 'in_progress',
      priority: 'high',
      dueDate: daysFromToday(1),
    },
    {
      title: 'Write login page tests',
      description: 'Cover valid credentials, a wrong password and the locked account message.',
      status: 'pending',
      priority: 'medium',
      dueDate: daysFromToday(4),
    },
    {
      title: 'Prepare the monthly client report',
      description: 'Collect the numbers from each project lead and send the draft for review.',
      status: 'pending',
      priority: 'high',
      dueDate: daysFromToday(-2),
    },
    {
      title: 'Update the onboarding guide',
      description: 'Replace the old screenshots and add the new laptop setup steps.',
      status: 'pending',
      priority: 'low',
      dueDate: null,
    },
    {
      title: 'Back up the staging database',
      description: 'Take a full snapshot before the schema migration starts.',
      status: 'completed',
      priority: 'high',
      dueDate: daysFromToday(3),
    },
    {
      title: 'Review the vendor contract',
      description: 'Check the renewal terms and the notice period with the finance team.',
      status: 'in_progress',
      priority: 'medium',
      dueDate: daysFromToday(2),
    },
    {
      title: 'Plan the sprint retrospective',
      description: 'Book a room and collect discussion topics from the team.',
      status: 'pending',
      priority: 'low',
      dueDate: daysFromToday(9),
    },
    {
      title: 'Follow up on the payment gateway alerts',
      description: 'Find out why timeouts increased overnight and share the cause with the team.',
      status: 'pending',
      priority: 'high',
      dueDate: daysFromToday(0),
      createdBy: 'assistant',
    },
  ];
}
