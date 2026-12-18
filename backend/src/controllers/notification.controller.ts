import type { Request, Response } from 'express';

import type { NotificationLogQuery, NotificationTemplateInput } from '@shared/schemas/fulfilment';

import { staffActor } from '../modules/auth/audit.service';
import { notificationAdminService } from '../modules/notifications/notificationAdmin.service';
import { ok, paginated } from '../utils/response';

/** R1 — thin: parse, call the service, answer through the one envelope. */
export const adminNotificationController = {
  async listTemplates(_req: Request, res: Response): Promise<void> {
    ok(res, await notificationAdminService.listTemplates());
  },

  /** A-128: the save commits with its audit row (the service writes it in the transaction). */
  async upsertTemplate(req: Request, res: Response): Promise<void> {
    const input = req.body as NotificationTemplateInput;
    ok(res, await notificationAdminService.upsertTemplate(input, staffActor(req)));
  },

  async listLogs(req: Request, res: Response): Promise<void> {
    const query = req.query as unknown as NotificationLogQuery;
    const page = await notificationAdminService.listLogs(query);

    paginated(res, page.items, page);
  },
};
