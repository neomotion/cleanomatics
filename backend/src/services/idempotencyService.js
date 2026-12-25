import { AppError } from '../errors.js';

const TTL_MS = 10 * 60 * 1000;
const entries = new Map();

/**
 * Runs fn at most once per scope + key. fn returns { status, body }.
 * The promise itself is stored, so a duplicate that arrives while the first
 * request is still running waits for the same result instead of running again.
 */
export async function run(scope, key, requestBody, fn) {
  if (!key) return { ...(await fn()), replayed: false };

  removeExpired();
  const entryId = `${scope}:${key}`;
  const fingerprint = JSON.stringify(requestBody);

  const existing = entries.get(entryId);
  if (existing) {
    if (existing.fingerprint !== fingerprint) {
      throw new AppError(
        409,
        'IDEMPOTENCY_KEY_REUSED',
        'This Idempotency-Key was already used with a different request body.',
      );
    }
    return { ...(await existing.promise), replayed: true };
  }

  // The async wrapper turns a synchronous throw into a rejected promise.
  const entry = { fingerprint, promise: (async () => fn())(), expiresAt: Infinity };
  entries.set(entryId, entry);
  try {
    const result = await entry.promise;
    if (result.status >= 400) entries.delete(entryId);
    else entry.expiresAt = Date.now() + TTL_MS;
    return { ...result, replayed: false };
  } catch (error) {
    // A failed request must stay retryable with the same key.
    entries.delete(entryId);
    throw error;
  }
}

function removeExpired() {
  const now = Date.now();
  for (const [entryId, entry] of entries) {
    if (entry.expiresAt <= now) entries.delete(entryId);
  }
}
