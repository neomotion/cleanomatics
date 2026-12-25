import { randomUUID } from 'node:crypto';

const LIFETIME_MS = 5 * 60 * 1000;
const pending = new Map();

function dropExpired() {
  for (const [id, action] of pending) if (Date.now() >= action.expiresAt) pending.delete(id);
}

/** Remembers one exact deletion until the user confirms it. */
export function addPendingDelete(task) {
  dropExpired();
  const pendingActionId = randomUUID();
  pending.set(pendingActionId, { task, expiresAt: Date.now() + LIFETIME_MS });
  return describe(pendingActionId);
}

export function describe(pendingActionId) {
  const { task, expiresAt } = pending.get(pendingActionId);
  return { pendingActionId, action: 'delete_task', task, expiresAt: new Date(expiresAt).toISOString() };
}

/** The stored task, or null when the id is unknown, already used or expired. */
export function findPending(pendingActionId) {
  dropExpired();
  return pending.get(pendingActionId)?.task ?? null;
}

export function removePending(pendingActionId) {
  pending.delete(pendingActionId);
}
