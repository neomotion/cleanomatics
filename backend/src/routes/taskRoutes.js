import { Router } from 'express';
import * as taskController from '../controllers/taskController.js';
import { idempotencyKey } from '../middleware/idempotency.js';

export const taskRoutes = Router();

taskRoutes.get('/', taskController.list);
taskRoutes.get('/:id', taskController.get);
taskRoutes.post('/', idempotencyKey, taskController.create);
taskRoutes.put('/:id', taskController.update);
taskRoutes.delete('/:id', taskController.remove);
