import { config } from '../config.js';
import { AppError } from '../errors.js';
import * as taskService from '../services/taskService.js';

export const WRITE_TOOLS = new Set(['create_task', 'update_task', 'delete_task']);
const LIST_LIMIT = 50;

const id = { type: 'integer', description: 'Task id, for example 3.' };
const title = { type: 'string', description: 'Short task title, 1 to 120 characters.' };
const description = { type: 'string', description: 'What the task is about, 1 to 2000 characters.' };
const status = { type: 'string', enum: ['pending', 'in_progress', 'completed'] };
const priority = { type: 'string', enum: ['low', 'medium', 'high'] };
const dueDate = { type: ['string', 'null'], description: 'Calendar date as YYYY-MM-DD, or null for no due date.' };

const object = (properties, required = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

export const toolDefinitions = [
  {
    name: 'search_knowledge_base',
    description:
      'Search the task guides: priority, status, due dates, deletion, titles, descriptions, ownership, what the assistant can do. Call this before answering any question about a policy, rule, definition or recommendation. An empty result means the guides do not cover it.',
    input_schema: object(
      { query: { type: 'string', description: "The user's question, in the user's own words." } },
      ['query'],
    ),
  },
  {
    name: 'list_tasks',
    description:
      'List or search live tasks. Call this when the user asks which tasks exist or match something, or when they refer to a task without giving its id. All filters are optional and combine with AND. For overdue tasks set dueBefore to today and ignore completed ones.',
    input_schema: object({
      status,
      priority,
      dueBefore: { type: 'string', description: 'Only tasks due strictly before this date, YYYY-MM-DD.' },
      q: { type: 'string', description: 'Text to find in the title or description. Use only words the user wrote.' },
    }),
  },
  {
    name: 'get_task',
    description: 'Get one task by id. Call this when the user asks about a specific task id.',
    input_schema: object({ id }, ['id']),
  },
  {
    name: 'create_task',
    description:
      'Create one task. Call this only when the user asks for a new task. If the user gave no details, the description restates their request and adds no new facts. Omitted fields default to priority medium, status pending, no due date.',
    input_schema: object({ title, description, priority, dueDate, status }, ['title', 'description']),
  },
  {
    name: 'update_task',
    description:
      'Change fields of one existing task. Call this only when the user asks for the change. The id must come from the user or from a search that found exactly one task. If several tasks match, use ask_user instead.',
    input_schema: object(
      {
        id,
        fields: {
          ...object({ title, description, status, priority, dueDate }),
          description: 'Only the fields to change, at least one.',
        },
      },
      ['id', 'fields'],
    ),
  },
  {
    name: 'delete_task',
    description:
      'Ask to delete one task. This does NOT delete it: the app shows the task and waits for the user to confirm. Never say that it has been deleted. The id rules are the same as for update_task.',
    input_schema: object({ id }, ['id']),
  },
  {
    name: 'ask_user',
    description:
      'Ask the user one short question and stop. Call this when a request is unclear, when a task id is missing, when several tasks match, or to reply to a greeting by asking what they need.',
    input_schema: object({ question: { type: 'string' } }, ['question']),
  },
];

// taskService validates every input with the same zod schemas the REST API uses.
const handlers = {
  list_tasks(args) {
    const byDueDate = args.dueBefore ? { sort: 'dueDate', order: 'asc' } : {};
    const { tasks, total } = taskService.listTasks({ ...args, ...byDueDate, limit: LIST_LIMIT });
    return { tasks, total };
  },
  get_task: (args) => taskService.getTask(args.id),
  create_task: (args) => taskService.createTask(args, 'assistant'),
  update_task: (args) => taskService.updateTask(args.id, args.fields),
  delete_task: (args) => taskService.deleteTask(args.id),
};

function rejectUnknownArguments(name, args) {
  const { properties } = toolDefinitions.find((tool) => tool.name === name).input_schema;
  const unknown = Object.keys(args).filter((key) => !(key in properties));
  if (unknown.length) throw new AppError(400, 'VALIDATION_ERROR', `Unknown argument: ${unknown.join(', ')}`);
}

/** Runs a task tool. Always returns { result } or { error: { code, message } }, never throws. */
export function runTool(name, args) {
  if (config.forceToolFailure) {
    return {
      error: { code: 'TOOL_FAILURE', message: 'The task tool is not working right now, so nothing was read or changed.' },
    };
  }
  try {
    rejectUnknownArguments(name, args);
    return { result: handlers[name](args) };
  } catch (error) {
    if (!(error instanceof AppError)) {
      return { error: { code: 'INTERNAL_ERROR', message: 'The task tool failed unexpectedly.' } };
    }
    return { error: { code: error.code, message: error.message } };
  }
}
