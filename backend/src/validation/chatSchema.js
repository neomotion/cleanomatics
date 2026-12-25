import { z } from 'zod';

export const chatSchema = z
  .strictObject(
    {
      message: z
        .string('Message must be text.')
        .trim()
        .max(2000, 'Message must be at most 2000 characters.')
        .default(''),
      confirm: z.boolean('Confirm must be true or false.').default(false),
      pendingActionId: z.string('pendingActionId must be text.').max(200, 'pendingActionId is too long.').nullable().default(null),
    },
    { error: 'The request must be a JSON object.' },
  )
  .refine((body) => body.message || body.pendingActionId, {
    path: ['message'],
    error: 'Please type a message.',
  });
