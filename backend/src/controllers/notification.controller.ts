import type { Request, Response } from 'express';

import type { NotificationLogQuery, NotificationTemplateInput } from '@shared/schemas/fulfilment';

import { notificationAdminService } from '../modules/notifications/notificationAdmin.service';
import { ok, paginated } from '../utils/response';

/** R1 — thin: parse, call the service, answer through the one envelope. */
export const adminNotificationController = {
  async listTemplates(_req: Request, res: Response): Promise<void> {
    ok(res, await notificationAdminService.listTemplates());
  },

  async upsertTemplate(req: Request, res: Response): Promise<void> {
    const input = req.body as NotificationTemplateInput;
    ok(res, await notificationAdminService.upsertTemplate(req, input));
  },

  async listLogs(req: Request, res: Response): Promise<void> {
    const query = req.query as unknown as NotificationLogQuery;
    const page = await notificationAdminService.listLogs(query);

    paginated(res, page.items, page);
  },
};
