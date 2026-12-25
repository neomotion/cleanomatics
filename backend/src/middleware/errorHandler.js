import { AppError } from '../errors.js';

export function notFound(req) {
  throw new AppError(404, 'NOT_FOUND', `No route for ${req.method} ${req.path}.`);
}

// Express recognises an error handler by its four parameters.
export function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);
  const { status, body } = toErrorResponse(err);
  res.status(status).json(body);
}

/** The only place where an error becomes an HTTP status and body. Also used for SSE error events. */
export function toErrorResponse(err) {
  if (err instanceof AppError) {
    return response(err.status, err.code, err.message, err.details);
  }
  // The next two are raised by express.json().
  if (err.type === 'entity.parse.failed') {
    return response(400, 'INVALID_JSON', 'The request body is not valid JSON.');
  }
  if (err.type === 'entity.too.large') {
    return response(413, 'PAYLOAD_TOO_LARGE', 'The request body is too large.');
  }
  // Other client errors from Express, such as a badly encoded URL.
  if (err.status >= 400 && err.status < 500) {
    return response(err.status, 'BAD_REQUEST', 'The request could not be read.');
  }
  console.error(err);
  return response(500, 'INTERNAL_ERROR', 'Something went wrong on the server.');
}

function response(status, code, message, details = []) {
  return { status, body: { error: { code, message, details } } };
}
