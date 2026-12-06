import { z } from 'zod';

import { paginationQuerySchema } from '@shared/schemas/common';

/** BC-28: `to` is an email address or a phone number; paginated (R5), newest first. */
export const devOutboxQuerySchema = paginationQuerySchema.extend({
  to: z.string().trim().min(3).max(200).optional(),
});

export type DevOutboxQuery = z.infer<typeof devOutboxQuerySchema>;
