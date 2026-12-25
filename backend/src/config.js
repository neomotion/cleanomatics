// The only file that reads process.env. Getters keep it live so tests can change the env.
const env = (name) => process.env[name]?.trim() ?? '';

function number(name, fallback) {
  const value = Number(env(name));
  return env(name) === '' || Number.isNaN(value) ? fallback : value;
}

export const config = {
  get port() {
    return number('PORT', 4000);
  },
  get corsOrigins() {
    const origins = env('CORS_ORIGIN') || 'http://localhost:5173';
    return origins.split(',').map((origin) => origin.trim()).filter(Boolean);
  },
  get llmProvider() {
    const explicit = env('LLM_PROVIDER').toLowerCase();
    if (explicit === 'anthropic' || explicit === 'offline') return explicit;
    return env('ANTHROPIC_API_KEY') ? 'anthropic' : 'offline';
  },
  get llmModel() {
    return env('LLM_MODEL') || 'claude-opus-5-6';
  },
  get llmTimeoutMs() {
    return number('LLM_TIMEOUT_MS', 10_000);
  },
  get assistantDeadlineMs() {
    return number('ASSISTANT_DEADLINE_MS', 25_000);
  },
  get relevanceThreshold() {
    return number('RELEVANCE_THRESHOLD', 0.35);
  },
  get forceToolFailure() {
    return env('FORCE_TOOL_FAILURE').toLowerCase() === 'true';
  },
};
