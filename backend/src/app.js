import cors from 'cors';
import express from 'express';
import swaggerUi from 'swagger-ui-express';
import openapi from '../openapi.json' with { type: 'json' };
import { config } from './config.js';
import { errorHandler, notFound } from './middleware/errorHandler.js';
import { createAssistantRoutes } from './routes/assistantRoutes.js';
import { taskRoutes } from './routes/taskRoutes.js';

export function createApp({ llm } = {}) {
  const app = express();
  app.disable('x-powered-by');

  app.use(
    cors({
      origin: config.corsOrigins,
      allowedHeaders: ['Content-Type', 'Accept', 'Idempotency-Key'],
      exposedHeaders: ['Idempotent-Replayed'],
    }),
  );
  app.use(express.json());

  app.get('/api/health', (req, res) => {
    const llmProvider = config.llmProvider;
    res.json({
      status: 'ok',
      llm: llmProvider,
      model: llmProvider === 'anthropic' ? config.llmModel : null,
    });
  });
  app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(openapi));
  app.use('/api/tasks', taskRoutes);
  app.use('/api/assistant', createAssistantRoutes({ llm }));

  app.use(notFound);
  app.use(errorHandler);
  return app;
}
