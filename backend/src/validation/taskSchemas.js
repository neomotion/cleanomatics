import { z } from 'zod';

export const STATUSES = ['pending', 'in_progress', 'completed'];
export const PRIORITIES = ['low', 'medium', 'high'];

const oneOf = (label, values) =>
  z.enum(values, { error: `${label} must be one of: ${values.join(', ')}.` });

const text = (label, max) =>
  z
    .string({ error: (issue) => `${label} ${issue.input === undefined ? 'is required' : 'must be text'}.` })
    .trim()
    .min(1, `${label} is required.`)
    .max(max, `${label} must be at most ${max} characters.`);

const date = (label) =>
  z.iso.date({ error: `${label} must be a real calendar date in YYYY-MM-DD format.` });

// REST sends numbers as strings. Only plain digits are converted, so "1.5", "abc" and "" stay invalid.
const positiveInt = (label) => {
  const error = `${label} must be a positive whole number.`;
  return z.preprocess(
    (value) => (typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value),
    z.number({ error }).int(error).positive(error),
  );
};

const NOT_AN_OBJECT = 'The request must be a JSON object.';

const taskFields = {
  title: text('Title', 120),
  description: text('Description', 2000),
  status: oneOf('Status', STATUSES),
  priority: oneOf('Priority', PRIORITIES),
  dueDate: date('Due date').nullable(),
};

export const idSchema = positiveInt('Task id');

export const createTaskSchema = z.strictObject(
  {
    ...taskFields,
    status: taskFields.status.default('pending'),
    priority: taskFields.priority.default('medium'),
    dueDate: taskFields.dueDate.default(null),
  },
  { error: NOT_AN_OBJECT },
);

// Built from taskFields, not createTaskSchema.partial(): partial() keeps the defaults,
// so updating only the title would silently reset the status and priority.
export const updateTaskSchema = z
  .strictObject(taskFields, { error: NOT_AN_OBJECT })
  .partial()
  .refine((fields) => Object.keys(fields).length > 0, 'Provide at least one field to update.');

export const listQuerySchema = z.strictObject({
  status: taskFields.status.optional(),
  priority: taskFields.priority.optional(),
  q: z.string('Search text must be text.').trim().max(200, 'Search text must be at most 200 characters.').optional(),
  dueBefore: date('dueBefore').optional(),
  sort: oneOf('Sort', ['createdAt', 'priority', 'dueDate']).default('createdAt'),
  order: oneOf('Order', ['asc', 'desc']).default('desc'),
  page: positiveInt('Page').default(1),
  limit: positiveInt('Limit').refine((limit) => limit <= 100, 'Limit must be at most 100.').optional(),
});
