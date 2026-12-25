import { AppError } from '../errors.js';

const MAX_KEY_LENGTH = 200;

/** Validates the optional Idempotency-Key header. idempotencyService does the actual work. */
export function idempotencyKey(req, res, next) {
  const key = req.get('Idempotency-Key')?.trim();
  if (key?.length > MAX_KEY_LENGTH) {
    const message = `Idempotency-Key must be at most ${MAX_KEY_LENGTH} characters.`;
    throw new AppError(400, 'VALIDATION_ERROR', message, [{ field: 'Idempotency-Key', message }]);
  }
  req.idempotencyKey = key || null;
  next();
}
