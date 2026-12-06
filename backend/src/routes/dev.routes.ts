import { Router } from 'express';

import { API_PREFIX } from '@shared/constants';

import { devOutboxEnabled } from '../config/env';
import { devController } from '../controllers/dev.controller';
import {
  commonErrorResponses,
  jsonContent,
  registry,
  successBodySchema,
  z,
} from '../docs/registry';
import { asyncHandler, validate } from '../middleware';
import { devOutboxQuerySchema } from '../schemas/dev.schema';

/**
 * BC-28 - development tools. Mounted (and documented) only when `devOutboxEnabled`: never in
 * production, whatever DEV_OUTBOX_ENABLED says, and production refuses to start with it on.
 */

const outboxMessageSchema = z.object({
  id: z.string(),
  kind: z.enum(['MAIL', 'OTP']),
  to: z.string(),
  subject: z.string().nullable(),
  text: z.string(),
  token: z.string().nullable().openapi({ description: 'The reset, confirmation or invite token' }),
  code: z.string().nullable().openapi({ description: 'The one-time code' }),
  sentAt: z.string(),
});

if (devOutboxEnabled) {
  registry.registerPath({
    method: 'get',
    path: `${API_PREFIX}/dev/outbox`,
    tags: ['Development'],
    summary: 'DEVELOPMENT ONLY: what the log mail and OTP drivers sent',
    description:
      'BC-28: newest first; `to` (an email address or a phone number, however it is spelled) ' +
      'keeps only the messages to it, so `?to={email}&limit=1` is the latest reset or ' +
      'confirmation `token`, and `?to={phone}&limit=1` the latest one-time `code`. Paginated ' +
      '(R5). Held in memory, the last 200 messages; a restart empties it. Exists only when ' +
      'NODE_ENV is not production and DEV_OUTBOX_ENABLED=true. Cache-Control: no-store.',
    request: { query: devOutboxQuerySchema },
    responses: {
      200: jsonContent(successBodySchema(z.array(outboxMessageSchema)), 'Messages (paginated)'),
      ...commonErrorResponses,
    },
  });
}

export const devRouter: Router = Router();

devRouter.get(
  '/dev/outbox',
  validate({ query: devOutboxQuerySchema }),
  asyncHandler(devController.outbox),
);
