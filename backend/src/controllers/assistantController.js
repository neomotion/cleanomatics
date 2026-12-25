import { randomUUID } from 'node:crypto';
import { handleChat } from '../assistant/agent.js';
import { toErrorResponse } from '../middleware/errorHandler.js';
import * as idempotency from '../services/idempotencyService.js';
import { chatSchema } from '../validation/chatSchema.js';
import { parse } from '../validation/parse.js';

/** llm is only passed by tests. Without it the agent picks the configured provider. */
export function createChatController({ llm } = {}) {
  return async function chat(req, res) {
    const input = parse(chatSchema, req.body);
    const runChat = (onStatus) =>
      idempotency.run('chat', req.idempotencyKey, input, async () => ({
        status: 200,
        body: await handleChat({ ...input, requestId: randomUUID(), llm, onStatus }),
      }));

    if (req.get('Accept')?.includes('text/event-stream')) return streamChat(res, runChat);

    const { status, body, replayed } = await runChat(() => {});
    if (replayed) res.set('Idempotent-Replayed', 'true');
    res.status(status).json(body);
  };
}

async function streamChat(res, runChat) {
  // Headers go out with the first event, so an error before that still gets its real HTTP status.
  const send = (event, data) => {
    if (res.destroyed) return;
    if (!res.headersSent) {
      res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    }
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  try {
    const { body, replayed } = await runChat((status) => send('status', status));
    if (replayed) res.set('Idempotent-Replayed', 'true');
    send('final', body);
  } catch (error) {
    if (!res.headersSent) throw error;
    send('error', toErrorResponse(error).body);
  }
  res.end();
}
