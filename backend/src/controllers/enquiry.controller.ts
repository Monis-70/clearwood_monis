import type { Request, Response } from 'express';

import type { IdParam } from '@shared/schemas/common';
import type {
  EnquiryCreateInput,
  EnquiryListQuery,
  EnquiryUpdateInput,
} from '@shared/schemas/enquiry';

import { staffActor } from '../modules/auth/audit.service';
import { enquiryService } from '../modules/leads/enquiry.service';
import { requestContext } from '../utils/requestContext';
import { ok, paginated } from '../utils/response';

export const publicEnquiryController = {
  async submit(req: Request, res: Response): Promise<void> {
    const { ip, userAgent } = requestContext(req);
    const receipt = await enquiryService.submit(req.body as EnquiryCreateInput, {
      customerId: req.auth?.realm === 'CUSTOMER' ? req.auth.principalId : null,
      ip,
      userAgent,
    });
    ok(res, receipt, null, 201);
  },
};

export const adminEnquiryController = {
  async list(req: Request, res: Response): Promise<void> {
    const page = await enquiryService.list(req.query as unknown as EnquiryListQuery);
    paginated(res, page.items, { page: page.page, limit: page.limit, total: page.total });
  },

  async get(req: Request, res: Response): Promise<void> {
    ok(res, await enquiryService.get((req.params as unknown as IdParam).id));
  },

  async assignees(_req: Request, res: Response): Promise<void> {
    ok(res, await enquiryService.listAssignees());
  },

  /** A-128: the change commits with its audit row (the service writes it in the transaction). */
  async update(req: Request, res: Response): Promise<void> {
    const { id } = req.params as unknown as IdParam;
    ok(
      res,
      await enquiryService.update(
        id,
        req.body as EnquiryUpdateInput,
        req.auth?.permissions.includes('lead.enquiry.assign') ?? false,
        staffActor(req),
      ),
    );
  },
};
