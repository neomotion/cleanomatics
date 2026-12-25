import Anthropic from '@anthropic-ai/sdk';
import { config } from '../../config.js';

const MAX_TOKENS = 4096;
const RETRY_WAIT_MS = 500; // short on purpose: a long retry-after does not fit in a chat turn
const FAILURES_TO_OPEN = 3; // a timeout counts as 2, so two timeouts are enough
const OPEN_MS = 30_000;

export class LlmError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'LlmError';
    this.code = code;
  }
}

const isTimeout = (error) => error instanceof Anthropic.APIConnectionTimeoutError;

/** Rate limits, server errors and dropped connections can pass quickly. A second long wait after a timeout rarely helps. */
function isWorthRetrying(error) {
  if (isTimeout(error) || error instanceof Anthropic.APIUserAbortError) return false;
  return error instanceof Anthropic.APIConnectionError || error.status === 429 || error.status >= 500;
}

/** Claude through the official SDK. `clientOptions` lets tests point it at a local server. */
export function createAnthropicLlm(clientOptions = {}) {
  const client = new Anthropic({ timeout: config.llmTimeoutMs, maxRetries: 0, ...clientOptions });
  let failures = 0;
  let openUntil = 0;

  return {
    mode: 'llm',
    /** One model call. Returns { content } or throws LlmError. */
    async next({ system, messages, tools, signal }) {
      if (Date.now() < openUntil) throw new LlmError('CIRCUIT_OPEN', 'Recent model calls failed, waiting before trying again');
      const send = () =>
        client.messages.create(
          { model: config.llmModel, max_tokens: MAX_TOKENS, output_config: { effort: 'low' }, system, messages, tools },
          { signal },
        );
      let response;
      try {
        response = await send().catch(async (error) => {
          if (!isWorthRetrying(error)) throw error;
          await new Promise((resolve) => setTimeout(resolve, RETRY_WAIT_MS));
          return send();
        });
      } catch (error) {
        failures += isTimeout(error) ? 2 : 1;
        if (failures >= FAILURES_TO_OPEN) openUntil = Date.now() + OPEN_MS;
        throw new LlmError('LLM_REQUEST_FAILED', `Model request failed: ${error.name}`, { cause: error });
      }
      failures = 0;
      // refusal, max_tokens and schema_enforcement_failed can leave half-written tool calls, which must not run.
      if (!['end_turn', 'tool_use'].includes(response.stop_reason)) {
        throw new LlmError(`LLM_${String(response.stop_reason).toUpperCase()}`, 'The model stopped early');
      }
      return { content: response.content };
    },
  };
}
