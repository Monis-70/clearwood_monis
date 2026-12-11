import type { Request, Response } from 'express';

import type {
  CloseAccountInput,
  CustomerChangePasswordInput,
  CustomerLoginInput,
  CustomerProfileUpdateInput,
  CustomerRegisterInput,
  CustomerSessionListQuery,
  OtpRequestInput,
  OtpVerifyInput,
  RefreshInput,
  ResetPasswordInput,
} from '@shared/schemas/auth';
import type { IdParam } from '@shared/schemas/common';
import type { CustomerSignInResponse } from '@shared/types/auth';

import { customerAuthService } from '../modules/auth/customer-auth.service';
import { ok, paginated } from '../utils/response';

/** BC-26: every sign-in answers the same shape, the cart-merge report included. */
function signedIn(result: Awaited<ReturnType<typeof customerAuthService.login>>) {
  return {
    customer: result.customer,
    tokens: { accessToken: result.accessToken, expiresIn: result.expiresIn, tokenType: 'Bearer' },
    mergeReport: result.mergeReport,
  } satisfies CustomerSignInResponse;
}

export const customerAuthController = {
  async register(req: Request, res: Response): Promise<void> {
    const result = await customerAuthService.register(req, res, req.body as CustomerRegisterInput);
    ok(res, signedIn(result), null, 201);
  },

  async login(req: Request, res: Response): Promise<void> {
    const result = await customerAuthService.login(req, res, req.body as CustomerLoginInput);
    ok(res, signedIn(result));
  },

  async requestOtp(req: Request, res: Response): Promise<void> {
    ok(res, await customerAuthService.requestOtp(req, req.body as OtpRequestInput));
  },

  async verifyOtp(req: Request, res: Response): Promise<void> {
    const result = await customerAuthService.verifyOtp(req, res, req.body as OtpVerifyInput);
    ok(res, {
      ...signedIn(result),
      isNewAccount: result.isNewAccount,
      claimed: result.claimed,
    } satisfies CustomerSignInResponse);
  },

  async refresh(req: Request, res: Response): Promise<void> {
    const { refreshToken } = (req.body ?? {}) as RefreshInput;
    const result = await customerAuthService.refresh(req, res, refreshToken);
    ok(res, {
      customer: result.customer,
      tokens: { accessToken: result.accessToken, expiresIn: result.expiresIn, tokenType: 'Bearer' },
    });
  },

  async logout(req: Request, res: Response): Promise<void> {
    await customerAuthService.logout(req, res);
    ok(res, { loggedOut: true });
  },

  async me(req: Request, res: Response): Promise<void> {
    ok(res, { customer: await customerAuthService.me(req.auth!.principalId) });
  },

  async updateProfile(req: Request, res: Response): Promise<void> {
    const customer = await customerAuthService.updateProfile(
      req,
      req.body as CustomerProfileUpdateInput,
    );
    ok(res, { customer });
  },

  async changePassword(req: Request, res: Response): Promise<void> {
    await customerAuthService.changePassword(req, req.body as CustomerChangePasswordInput);
    ok(res, { changed: true });
  },

  /** Always 200 — identical for known and unknown addresses. */
  async forgotPassword(req: Request, res: Response): Promise<void> {
    await customerAuthService.forgotPassword((req.body as { email: string }).email);
    ok(res, { sent: true });
  },

  async resetPassword(req: Request, res: Response): Promise<void> {
    await customerAuthService.resetPassword(req, req.body as ResetPasswordInput);
    ok(res, { reset: true });
  },

  async sendEmailVerification(req: Request, res: Response): Promise<void> {
    await customerAuthService.sendEmailVerification(req);
    ok(res, { sent: true });
  },

  async verifyEmail(req: Request, res: Response): Promise<void> {
    const customer = await customerAuthService.verifyEmail(
      req,
      (req.body as { token: string }).token,
    );
    ok(res, { customer });
  },

  /** BC-27 */
  async listSessions(req: Request, res: Response): Promise<void> {
    const query = req.query as unknown as CustomerSessionListQuery;
    const { items, total } = await customerAuthService.listSessions(
      req.auth!.principalId,
      req.auth!.sessionId,
      query,
    );
    paginated(res, items, { page: query.page, limit: query.limit, total });
  },

  async revokeSession(req: Request, res: Response): Promise<void> {
    await customerAuthService.revokeSession(req, res, (req.params as unknown as IdParam).id);
    ok(res, { revoked: true });
  },

  async revokeOtherSessions(req: Request, res: Response): Promise<void> {
    ok(res, await customerAuthService.revokeOtherSessions(req));
  },

  /** BC-29 */
  async closeAccount(req: Request, res: Response): Promise<void> {
    await customerAuthService.closeAccount(req, res, req.body as CloseAccountInput);
    ok(res, { closed: true });
  },
};
