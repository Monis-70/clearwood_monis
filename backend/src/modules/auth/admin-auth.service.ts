import { randomBytes } from 'node:crypto';

import type { Request, Response } from 'express';

import type { AdminUserStatus, AuthRealm, PrincipalType } from '@shared/enums';
import type { AdminSessionListQuery } from '@shared/schemas/auth';
import type { AdminMeDto, AdminUserDto, SessionDto } from '@shared/types/auth';

import { isProduction } from '../../config/env';
import { logger } from '../../config/logger';
import { mailer } from '../../container';
import { runInTransaction } from '../../events/outbox';
import {
  adminUserRepository,
  type AdminUserWithRoles,
} from '../../repositories/adminUser.repository';
import { loginAttemptRepository } from '../../repositories/loginAttempt.repository';
import { refreshTokenRepository } from '../../repositories/refreshToken.repository';
import { verificationTokenRepository } from '../../repositories/otpChallenge.repository';
import { AppError } from '../../utils/AppError';
import { deviceLabelFrom } from '../../utils/deviceLabel';
import { requestContext, type RequestContext } from '../../utils/requestContext';
import { maskRecipient } from '../notifications/maskRecipient';

import { auditService } from './audit.service';
import { cookieService } from './cookie.service';
import { passwordService } from './password.service';
import { rbacService } from './rbac.service';
import { auditedIdentifier, maskedIdentifier } from './signInIdentifier';
import { signInThrottleService, type SignInAttempt } from './signInThrottle.service';
import { tokenService } from './token.service';

const REALM: AuthRealm = 'ADMIN';
const PRINCIPAL: PrincipalType = 'ADMIN_USER';
const RESET_TTL_MS = 60 * 60 * 1000;

/** Where a sign-in comes from (`requestContext`, A-023), and the name the client gave its device. */
export interface AuthRequestContext extends RequestContext {
  deviceLabel?: string | null;
}

export function toAdminUserDto(user: AdminUserWithRoles): AdminUserDto {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    phone: user.phone,
    status: user.status as AdminUserStatus,
    avatarMediaId: user.avatarMediaId,
    mustChangePassword: user.mustChangePassword,
    lastLoginAt: user.lastLoginAt?.toISOString() ?? null,
    createdAt: user.createdAt.toISOString(),
    roles: user.roles.map((assignment) => ({
      id: assignment.role.id,
      code: assignment.role.code,
      name: assignment.role.name,
    })),
  };
}

function newOpaqueToken(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * A-019, A-020: a wrong current password on change-password counts in the sign-in throttle of the
 * account and this client, so a hijacked session guesses no faster than the sign-in form - and,
 * like every sign-in failure, never ends a session or locks the account.
 */
async function countWrongCurrentPassword(
  req: Request,
  user: { id: string; email: string },
  attempt: SignInAttempt,
): Promise<void> {
  const context = requestContext(req);
  await loginAttemptRepository.record({
    realm: REALM,
    identifier: user.email,
    success: false,
    reason: attempt.startedCooldown ? 'CHANGE_PASSWORD_COOLDOWN' : 'CHANGE_PASSWORD_BAD_CURRENT',
    ip: context.ip,
    userAgent: context.userAgent,
  });
  await signInThrottleService.failed(req, attempt);
}

/**
 * The refresh token is written to an httpOnly cookie and NEVER returned in the response body.
 * Browser clients therefore have no way to read, store or leak it.
 */
async function establishSession(
  res: Response,
  user: AdminUserWithRoles,
  context: AuthRequestContext,
): Promise<AdminMeDto & { accessToken: string; sessionId: string }> {
  const resolved = await rbacService.resolvePermissions(user);
  const refresh = await tokenService.issueRefreshToken(REALM, user.id, context);

  const accessToken = tokenService.signAccessToken(
    REALM,
    { id: user.id, permissionVersion: user.permissionVersion },
    { sessionId: refresh.familyId, permissions: resolved.permissions },
  );

  cookieService.setAuthCookies(res, REALM, {
    accessToken,
    refreshToken: refresh.token,
    csrfToken: cookieService.newCsrfToken(),
    accessTtlMs: cookieService.accessTtlMs(REALM),
    refreshExpiresAt: refresh.expiresAt,
  });

  return {
    user: toAdminUserDto(user),
    roles: resolved.roles,
    permissions: resolved.permissions,
    mustChangePassword: user.mustChangePassword,
    accessToken,
    sessionId: refresh.familyId,
  };
}

export const adminAuthService = {
  toAdminUserDto,

  async login(
    req: Request,
    res: Response,
    input: { email: string; password: string; deviceLabel?: string },
  ): Promise<AdminMeDto & { accessToken: string; expiresIn: number }> {
    const context = { ...requestContext(req), deviceLabel: input.deviceLabel ?? null };
    const user = await adminUserRepository.findByEmail(input.email);

    // A-020: counted before anything is checked, per account and client; while this client cools
    // down the attempt is refused (429 SIGN_IN_COOLDOWN), whether or not the account exists.
    const attempt = await signInThrottleService.claim(req, {
      realm: REALM,
      accountId: user?.id ?? null,
      identifier: input.email,
    });

    const fail = async (reason: string): Promise<never> => {
      await loginAttemptRepository.record({
        realm: REALM,
        identifier: input.email,
        success: false,
        reason,
        ip: context.ip,
        userAgent: context.userAgent,
      });
      // A-342 (A-231): the address typed is kept masked, and nothing of what is not an address.
      const typed = auditedIdentifier(input.email);
      void auditService.record({
        action: 'LOGIN_FAILED',
        entity: 'AdminUser',
        entityId: user?.id ?? null,
        actorType: PRINCIPAL,
        actorEmail: typed.actorEmail,
        realm: REALM,
        requestId: context.requestId,
        ip: context.ip,
        userAgent: context.userAgent,
        meta: { reason, ...typed.meta },
      });
      await signInThrottleService.failed(req, attempt);
      // Identical message for every failure — never reveal whether the account exists.
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect');
    };

    if (!user) {
      await passwordService.verifyDummy(input.password);
      return fail('NO_SUCH_ACCOUNT');
    }

    // ACTIVE only. INVITED has no usable password until the invite is accepted.
    if (user.status !== 'ACTIVE') {
      await passwordService.verifyDummy(input.password);
      return fail(user.status === 'INVITED' ? 'ACCOUNT_INVITED' : 'ACCOUNT_DISABLED');
    }

    if (!(await passwordService.verify(user.passwordHash, input.password))) {
      return fail(attempt.startedCooldown ? 'COOLDOWN_STARTED' : 'BAD_PASSWORD');
    }

    /*
     * The development placeholder is published in this repository, so it may open a development
     * database and never a production one - including an account that was seeded with it before
     * production refused to boot on it. The caller sees the ordinary failure; the operator sees why.
     */
    if (isProduction && passwordService.isPublishedPlaceholder(input.password)) {
      logger.warn(
        { adminUserId: user.id },
        'sign-in refused: this account still uses the published placeholder password — reset it with `npm run admin:reset-password`',
      );
      return fail('PUBLISHED_PASSWORD');
    }

    if (passwordService.needsRehash(user.passwordHash)) {
      // BC-76 class: only over the hash just proved - a change that landed meanwhile stands.
      await adminUserRepository.rehashPassword(
        user.id,
        user.passwordHash,
        await passwordService.hash(input.password),
      );
    }

    const fresh = (await adminUserRepository.findById(user.id))!;
    await signInThrottleService.succeeded(attempt);
    await adminUserRepository.registerSuccessfulLogin(user.id, context.ip);
    await loginAttemptRepository.record({
      realm: REALM,
      identifier: input.email,
      success: true,
      ip: context.ip,
      userAgent: context.userAgent,
    });

    const session = await establishSession(res, fresh, context);

    void auditService.record({
      action: 'LOGIN',
      entity: 'AdminUser',
      entityId: user.id,
      actorType: PRINCIPAL,
      actorId: user.id,
      actorName: user.name,
      actorEmail: user.email,
      realm: REALM,
      requestId: context.requestId,
      ip: context.ip,
      userAgent: context.userAgent,
      meta: { sessionId: session.sessionId },
    });

    return {
      user: session.user,
      roles: session.roles,
      permissions: session.permissions,
      mustChangePassword: session.mustChangePassword,
      accessToken: session.accessToken,
      expiresIn: tokenService.accessTokenTtlSeconds(REALM),
    };
  },

  /**
   * Browsers always present the refresh token through the httpOnly cookie. The body field is a
   * development/testing affordance for REST Client and the test suite and is refused in production.
   */
  async refresh(
    req: Request,
    res: Response,
    bodyToken?: string,
  ): Promise<AdminMeDto & { accessToken: string; expiresIn: number }> {
    const cookieToken = cookieService.readRefreshToken(req, REALM);

    if (!cookieToken && bodyToken && isProduction) {
      throw new AppError(
        400,
        'REFRESH_TOKEN_IN_BODY_NOT_ALLOWED',
        'Refresh tokens must be presented through the httpOnly cookie',
      );
    }

    const presented = cookieToken ?? bodyToken;
    if (!presented) throw new AppError(401, 'NOT_AUTHENTICATED', 'No refresh token supplied');

    const context = requestContext(req);

    let rotated;
    try {
      rotated = await tokenService.rotateRefreshToken(REALM, presented, context);
    } catch (error) {
      if (error instanceof AppError && error.code === 'TOKEN_REUSE') {
        const family = (error.details as { familyId?: string } | null)?.familyId ?? null;
        void auditService.record({
          action: 'TOKEN_REUSE_DETECTED',
          entity: 'RefreshToken',
          entityId: family,
          actorType: PRINCIPAL,
          realm: REALM,
          severity: 'CRITICAL',
          requestId: context.requestId,
          ip: context.ip,
          userAgent: context.userAgent,
        });
        cookieService.clearAuthCookies(res, REALM);
      }
      throw error;
    }

    const user = await adminUserRepository.findById(rotated.principalId);
    // ACTIVE only: a SUSPENDED or DISABLED admin must not be able to mint fresh access tokens.
    if (!user || user.status !== 'ACTIVE') {
      await tokenService.revokeFamily(rotated.issued.familyId, 'ACCOUNT_DISABLED');
      cookieService.clearAuthCookies(res, REALM);
      throw new AppError(401, 'ACCOUNT_DISABLED', 'This account is not active');
    }

    const resolved = await rbacService.resolvePermissions(user);
    const accessToken = tokenService.signAccessToken(
      REALM,
      { id: user.id, permissionVersion: user.permissionVersion },
      { sessionId: rotated.issued.familyId, permissions: resolved.permissions },
    );

    cookieService.setAuthCookies(res, REALM, {
      accessToken,
      refreshToken: rotated.issued.token,
      csrfToken: cookieService.readCsrfCookie(req, REALM) ?? cookieService.newCsrfToken(),
      accessTtlMs: cookieService.accessTtlMs(REALM),
      refreshExpiresAt: rotated.issued.expiresAt,
    });

    return {
      user: toAdminUserDto(user),
      roles: resolved.roles,
      permissions: resolved.permissions,
      mustChangePassword: user.mustChangePassword,
      accessToken,
      expiresIn: tokenService.accessTokenTtlSeconds(REALM),
    };
  },

  /** A-128: the session ends with its LOGOUT row (a signed-in caller's), in one transaction. */
  async logout(req: Request, res: Response): Promise<void> {
    const presented = cookieService.readRefreshToken(req, REALM);
    const family = presented
      ? ((await tokenService.resolveFamily(REALM, presented))?.familyId ?? null)
      : (req.auth?.sessionId ?? null);

    await runInTransaction(async (tx) => {
      if (family) await tokenService.revokeFamily(family, 'LOGOUT', tx);
      if (req.auth) {
        await auditService.recordIn(tx, req, {
          action: 'LOGOUT',
          entity: 'AdminUser',
          entityId: req.auth.principalId,
          entityLabel: req.auth.email ? maskRecipient(req.auth.email) : null,
        });
      }
    });

    cookieService.clearAuthCookies(res, REALM);
  },

  /** A-128: every session ends with its SESSION_REVOKED row, in one transaction. */
  async logoutAll(req: Request, res: Response): Promise<number> {
    const auth = req.auth!;
    const revoked = await runInTransaction(async (tx) => {
      const ended = await tokenService.revokeAllForPrincipal(
        PRINCIPAL,
        auth.principalId,
        'LOGOUT_ALL',
        undefined,
        tx,
      );
      await auditService.recordIn(tx, req, {
        action: 'SESSION_REVOKED',
        entity: 'AdminUser',
        entityId: auth.principalId,
        entityLabel: auth.email ? maskRecipient(auth.email) : null,
        meta: { revoked: ended, scope: 'ALL' },
      });
      return ended;
    });
    cookieService.clearAuthCookies(res, REALM);

    return revoked;
  },

  async me(adminUserId: string): Promise<AdminMeDto> {
    const user = await adminUserRepository.findById(adminUserId);
    if (!user) throw AppError.notFound('Account not found');

    const resolved = await rbacService.resolvePermissions(user);
    return {
      user: toAdminUserDto(user),
      roles: resolved.roles,
      permissions: resolved.permissions,
      mustChangePassword: user.mustChangePassword,
    };
  },

  async changePassword(
    req: Request,
    res: Response,
    input: { currentPassword: string; newPassword: string },
  ): Promise<void> {
    const auth = req.auth!;
    const user = await adminUserRepository.findById(auth.principalId);
    if (!user) throw AppError.notFound('Account not found');

    const attempt = await signInThrottleService.claim(req, {
      realm: REALM,
      accountId: user.id,
      identifier: user.email,
    });
    if (!(await passwordService.verify(user.passwordHash, input.currentPassword))) {
      await countWrongCurrentPassword(req, user, attempt);
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Your current password is incorrect', {
        field: 'currentPassword',
      });
    }
    await signInThrottleService.succeeded(attempt);

    // Clearing mustChangePassword while keeping the same secret would make the flag cosmetic.
    if (input.newPassword === input.currentPassword) {
      throw AppError.validation('Password must be different from your current password', {
        field: 'newPassword',
      });
    }

    passwordService.assertPolicy(
      input.newPassword,
      { email: user.email, phone: user.phone },
      'newPassword',
    );

    // BC-76 sibling (S3): only over the password just proven; one changed meanwhile is not a guess.
    // A-223: every other device is signed out with the change itself; this session keeps working.
    // A-128: and its audit row commits with it (never the password, A-231).
    const changed = await adminUserRepository.replacePassword(
      user.id,
      user.passwordHash,
      {
        passwordHash: await passwordService.hash(input.newPassword),
        passwordChangedAt: new Date(),
        mustChangePassword: false,
        // Proving the current password clears the failures, as a sign-in does.
        failedLoginCount: 0,
        lockedUntil: null,
      },
      { reason: 'PASSWORD_CHANGED', exceptFamilyId: auth.sessionId },
      async (tx) => {
        await auditService.recordIn(tx, req, {
          action: 'PASSWORD_CHANGE',
          entity: 'AdminUser',
          entityId: user.id,
          entityLabel: maskRecipient(user.email),
        });
        // A-020, A-361: every count on the account was about the old password.
        await signInThrottleService.forgetAccount(tx, REALM, user.id);
      },
    );
    if (!changed) {
      throw new AppError(
        401,
        'INVALID_CREDENTIALS',
        'Your password has just been changed. Enter your current password to change it.',
        { field: 'currentPassword' },
      );
    }

    res.locals.passwordChanged = true;
  },

  /** Always resolves the same way so the endpoint cannot be used to enumerate accounts. */
  async forgotPassword(req: Request, email: string): Promise<void> {
    const user = await adminUserRepository.findByEmail(email);
    const context = requestContext(req);

    if (!user || user.status === 'DISABLED') {
      // A-342: an address nobody has is logged masked, as the audit log shows people.
      logger.debug(
        { email: maskedIdentifier(email) },
        'password reset requested for an unknown admin account',
      );
      return;
    }

    // A-128: the new link replaces the old ones with its audit row, in one transaction (the
    // token is never in it, A-231).
    const token = newOpaqueToken();
    await runInTransaction(async (tx) => {
      await verificationTokenRepository.invalidateOutstanding(
        PRINCIPAL,
        user.id,
        'PASSWORD_RESET',
        tx,
      );
      await verificationTokenRepository.create(
        {
          purpose: 'PASSWORD_RESET',
          principalType: PRINCIPAL,
          principalId: user.id,
          tokenHash: tokenService.hashToken(token),
          expiresAt: new Date(Date.now() + RESET_TTL_MS),
        },
        tx,
      );
      await auditService.recordIn(tx, req, {
        action: 'PASSWORD_RESET',
        entity: 'AdminUser',
        entityId: user.id,
        entityLabel: maskRecipient(user.email),
        actorType: PRINCIPAL,
        actorId: user.id,
        actorEmail: user.email,
        realm: REALM,
        requestId: context.requestId,
        ip: context.ip,
        meta: { stage: 'REQUESTED' },
      });
    });

    await mailer.send({
      to: user.email,
      subject: 'Reset your ClearWood admin password',
      text: [
        `Hello ${user.name},`,
        '',
        'Use this token to set a new password. It expires in one hour.',
        '',
        token,
        '',
        'If you did not ask for this, you can ignore this email.',
      ].join('\n'),
      devToken: token,
    });
  },

  /**
   * Completes both a password reset and an invite: `adminUserService.create` issues ADMIN_INVITE
   * tokens and tells the invitee to use them here. An invite is only good while the account is
   * still INVITED, so an old invite cannot be replayed as a reset later. A-212 sibling (S3): the
   * token is spent by compare-and-set before anything is written, and an invited account becomes
   * ACTIVE only while it is still INVITED.
   */
  async resetPassword(req: Request, input: { token: string; newPassword: string }): Promise<void> {
    const record = await verificationTokenRepository.findByHash(
      tokenService.hashToken(input.token),
    );

    if (
      !record ||
      (record.purpose !== 'PASSWORD_RESET' && record.purpose !== 'ADMIN_INVITE') ||
      record.principalType !== PRINCIPAL ||
      record.consumedAt ||
      record.expiresAt.getTime() <= Date.now()
    ) {
      throw new AppError(400, 'RESET_TOKEN_INVALID', 'This reset link is invalid or has expired');
    }

    const user = await adminUserRepository.findById(record.principalId);
    if (!user || (record.purpose === 'ADMIN_INVITE' && user.status !== 'INVITED')) {
      throw new AppError(400, 'RESET_TOKEN_INVALID', 'This reset link is no longer valid');
    }

    passwordService.assertPolicy(
      input.newPassword,
      { email: user.email, phone: user.phone },
      'newPassword',
    );
    const changed = {
      passwordHash: await passwordService.hash(input.newPassword),
      passwordChangedAt: new Date(),
      mustChangePassword: false,
      failedLoginCount: 0,
      lockedUntil: null,
    };

    // A-212 sibling (S3): the link is spent before it sets anything, so it sets one password once.
    // A-223: the new password and the end of every session commit together. A-212 class: an
    // account deleted (or, for an invite, moved on from INVITED) since the link was read gets
    // nothing. A-128: the link, the password and the audit row are one transaction, so a reset
    // that cannot be recorded spends nothing.
    await runInTransaction(async (tx) => {
      if (!(await verificationTokenRepository.claim(record.id, tx))) {
        throw new AppError(400, 'RESET_TOKEN_INVALID', 'This reset link is invalid or has expired');
      }
      const applied =
        user.status !== 'INVITED'
          ? await adminUserRepository.resetPassword(user.id, changed, 'PASSWORD_RESET', tx)
          : await adminUserRepository.activateInvited(user.id, changed, 'PASSWORD_RESET', tx);
      if (!applied) {
        throw new AppError(400, 'RESET_TOKEN_INVALID', 'This reset link is no longer valid');
      }
      await auditService.recordIn(tx, req, {
        action: 'PASSWORD_RESET',
        entity: 'AdminUser',
        entityId: user.id,
        entityLabel: maskRecipient(user.email),
        actorType: PRINCIPAL,
        actorId: user.id,
        actorEmail: user.email,
        realm: REALM,
        meta: { stage: 'COMPLETED', purpose: record.purpose },
      });
      // A-020, A-361: a new password lifts every sign-in cooldown on the account.
      await signInThrottleService.forgetAccount(tx, REALM, user.id);
    });
  },

  /**
   * A-178, BC-27: the admin's sessions read the way the customer's do - one per family, the oldest
   * token on record its sign-in, the newest its latest renewal ("last used"; null until it renews),
   * newest renewal first. A session signed in before devices were recorded is named from its
   * User-Agent (UX-77). A-115 (AG-6): paged as the customer's list is, with how many there are.
   */
  async listSessions(
    adminUserId: string,
    currentSessionId: string,
    query: AdminSessionListQuery,
  ): Promise<{ items: SessionDto[]; total: number }> {
    const sessions = await refreshTokenRepository.listSessions(
      PRINCIPAL,
      adminUserId,
      query.includeExpired,
    );

    const at = (session: (typeof sessions)[number]) =>
      (query.sort === 'createdAt' ? session.signIn : session.latest).createdAt.getTime();
    const direction = query.order === 'asc' ? 1 : -1;
    const page = [...sessions]
      .sort((a, b) => direction * (at(a) - at(b)))
      .slice((query.page - 1) * query.limit, query.page * query.limit);

    return {
      total: sessions.length,
      items: page.map(({ signIn, latest }) => ({
        id: latest.familyId,
        familyId: latest.familyId,
        deviceLabel:
          latest.deviceLabel ?? signIn.deviceLabel ?? deviceLabelFrom(latest.userAgent) ?? null,
        ip: latest.ip,
        userAgent: latest.userAgent,
        createdAt: signIn.createdAt.toISOString(),
        expiresAt: latest.expiresAt.toISOString(),
        lastUsedAt: latest.id === signIn.id ? null : latest.createdAt.toISOString(),
        isCurrent: latest.familyId === currentSessionId,
      })),
    };
  },

  async revokeSession(req: Request, familyId: string): Promise<void> {
    const auth = req.auth!;
    const root = await refreshTokenRepository.findFamilyRoot(familyId);

    if (!root || root.principalId !== auth.principalId || root.principalType !== PRINCIPAL) {
      throw AppError.notFound('Session not found', { familyId });
    }

    // A-128: the session ends with its audit row, in one transaction.
    await runInTransaction(async (tx) => {
      await tokenService.revokeFamily(familyId, 'REVOKED_BY_USER', tx);
      await auditService.recordIn(tx, req, {
        action: 'SESSION_REVOKED',
        entity: 'RefreshToken',
        entityId: familyId,
        entityLabel: root.deviceLabel ?? deviceLabelFrom(root.userAgent) ?? null,
        meta: { scope: 'ONE' },
      });
    });
  },
};
