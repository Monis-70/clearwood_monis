import type { Request, Response } from 'express';

import type { IdParam } from '@shared/schemas/common';
import type { AdminJobCreateInput, AdminJobListQuery } from '@shared/schemas/jobs';

import { adminJobService } from '../modules/jobs/adminJob.service';
import { ok, paginated } from '../utils/response';

/** A-132 (D12) - the job form. R1: thin - parse, call the service, answer in the one envelope. */
export const adminJobController = {
  /** 202: queued (or the same work already queued or running); poll `GET /admin/jobs/{id}`. */
  async create(req: Request, res: Response): Promise<void> {
    ok(res, await adminJobService.request(req, req.body as AdminJobCreateInput), null, 202);
  },

  async get(req: Request, res: Response): Promise<void> {
    ok(res, await adminJobService.get(req, (req.params as unknown as IdParam).id));
  },

  async list(req: Request, res: Response): Promise<void> {
    const { items, ...page } = await adminJobService.list(
      req,
      req.query as unknown as AdminJobListQuery,
    );
    paginated(res, items, page);
  },
};
