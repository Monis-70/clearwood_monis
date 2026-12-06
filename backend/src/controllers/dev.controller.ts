import type { Request, Response } from 'express';

import { devOutbox } from '../modules/dev/devOutbox';
import type { DevOutboxQuery } from '../schemas/dev.schema';
import { paginated } from '../utils/response';

/** BC-28: development and test only; the router is never mounted in production. */
export const devController = {
  outbox(req: Request, res: Response): void {
    const query = req.query as unknown as DevOutboxQuery;
    const messages = devOutbox.list(query.to);

    // Tokens and codes: no cache may keep a copy.
    res.setHeader('Cache-Control', 'no-store');
    paginated(res, messages.slice((query.page - 1) * query.limit, query.page * query.limit), {
      page: query.page,
      limit: query.limit,
      total: messages.length,
    });
  },
};
