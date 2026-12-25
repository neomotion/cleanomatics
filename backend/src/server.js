import { createApp } from './app.js';
import { config } from './config.js';

const server = createApp().listen(config.port, (error) => {
  if (error) throw error;
  const { port } = server.address();
  console.log(`API on http://localhost:${port} (docs: /api/docs, assistant: ${config.llmProvider})`);
});
