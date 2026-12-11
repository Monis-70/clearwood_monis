import type { Request, Response } from 'express';

import type { PublicSettingsQuery } from '../schemas/setting.schema';
import { publicSettingsService } from '../services/publicSettings.service';
import { ok } from '../utils/response';

export const settingController = {
  async listPublic(req: Request, res: Response): Promise<void> {
    const { group } = req.query as unknown as PublicSettingsQuery;
    ok(res, await publicSettingsService.read(group));
  },
};
