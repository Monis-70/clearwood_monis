import type { Request, Response } from 'express';

import type {
  AdminCustomerAddressListQuery,
  AdminCustomerGroupListQuery,
  AdminCustomerListQuery,
  AdminCustomerStatusHistoryQuery,
  AdminCustomerWishlistListQuery,
  CustomerStatusChangeInput,
  SignInThrottleListQuery,
} from '@shared/schemas/auth';
import type { IdParam } from '@shared/schemas/common';

import { adminCustomerService } from '../modules/customers/adminCustomer.service';
import { ok, paginated } from '../utils/response';

/** AG-1. R1 - thin: parse, call the service, answer through the one envelope. */
export const adminCustomerController = {
  async list(req: Request, res: Response): Promise<void> {
    const { items, ...page } = await adminCustomerService.list(
      req.query as unknown as AdminCustomerListQuery,
    );
    paginated(res, items, page);
  },

  async get(req: Request, res: Response): Promise<void> {
    ok(res, await adminCustomerService.get((req.params as unknown as IdParam).id));
  },

  /** BC-45. */
  async statusHistory(req: Request, res: Response): Promise<void> {
    const { items, ...page } = await adminCustomerService.statusHistory(
      (req.params as unknown as IdParam).id,
      req.query as unknown as AdminCustomerStatusHistoryQuery,
    );
    paginated(res, items, page);
  },

  /** BC-45. */
  async addresses(req: Request, res: Response): Promise<void> {
    const { items, ...page } = await adminCustomerService.addresses(
      (req.params as unknown as IdParam).id,
      req.query as unknown as AdminCustomerAddressListQuery,
    );
    paginated(res, items, page);
  },

  /** BC-45. */
  async groups(req: Request, res: Response): Promise<void> {
    const { items, ...page } = await adminCustomerService.groups(
      (req.params as unknown as IdParam).id,
      req.query as unknown as AdminCustomerGroupListQuery,
    );
    paginated(res, items, page);
  },

  /** BC-45. */
  async wishlists(req: Request, res: Response): Promise<void> {
    const { items, ...page } = await adminCustomerService.wishlists(
      (req.params as unknown as IdParam).id,
      req.query as unknown as AdminCustomerWishlistListQuery,
    );
    paginated(res, items, page);
  },

  /** A-020 (ADM-45). */
  async listSignInThrottles(req: Request, res: Response): Promise<void> {
    const { items, ...page } = await adminCustomerService.signInThrottles(
      (req.params as unknown as IdParam).id,
      req.query as unknown as SignInThrottleListQuery,
    );
    paginated(res, items, page);
  },

  /** A-020 (ADM-45). */
  async clearSignInThrottles(req: Request, res: Response): Promise<void> {
    const cleared = await adminCustomerService.clearSignInThrottles(
      req,
      (req.params as unknown as IdParam).id,
    );
    ok(res, { cleared });
  },

  async setStatus(req: Request, res: Response): Promise<void> {
    ok(
      res,
      await adminCustomerService.setStatus(
        req,
        (req.params as unknown as IdParam).id,
        req.body as CustomerStatusChangeInput,
      ),
    );
  },
};
