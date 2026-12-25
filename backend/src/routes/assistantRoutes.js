import { Router } from 'express';
import { createChatController } from '../controllers/assistantController.js';
import { idempotencyKey } from '../middleware/idempotency.js';

export function createAssistantRoutes({ llm } = {}) {
  const router = Router();
  router.post('/chat', idempotencyKey, createChatController({ llm }));
  return router;
}
