import { AppError } from '../errors.js';

/** Validates data with a zod schema and returns the clean value, or throws a 400 AppError. */
export function parse(schema, data) {
  const result = schema.safeParse(data);
  if (result.success) return result.data;

  const details = result.error.issues.flatMap((issue) =>
    issue.code === 'unrecognized_keys'
      ? issue.keys.map((key) => ({ field: key, message: `Unknown field "${key}".` }))
      : [{ field: issue.path.join('.'), message: issue.message }],
  );
  const message = details.map((detail) => detail.message).join(' ');
  throw new AppError(400, 'VALIDATION_ERROR', message, details);
}
