import { randomBytes } from 'node:crypto';

import type { Customer, Prisma } from '@prisma/client';
import type { Request, Response } from 'express';

import type { AuthRealm, CustomerStatus, OtpPurpose, PrincipalType } from '@shared/enums';
import type { CloseAccountInput, CustomerSessionListQuery } from '@shared/schemas/auth';
import type {
  CustomerDto,
  OtpRequestResponse,
  SessionDto,
  SessionsRevokedDto,
} from '@shared/types/auth';
import type { CartMergeReportDto } from '@shared/types/cart';

import { env, isProduction } from '../../config/env';
import { logger } from '../../config/logger';
import { mailer } from '../../container';
import { customerRepository, type ProvenIdentifier } from '../../repositories/customer.repository';
import { loginAttemptRepository } from '../../repositories/loginAttempt.repository';
import { verificationTokenRepository } from '../../repositories/otpChallenge.repository';
import { refreshTokenRepository } from '../../repositories/refreshToken.repository';
import { AppError } from '../../utils/AppError';
import { deviceLabelFrom } from '../../utils/deviceLabel';
import { isUniqueViolation } from '../../utils/prismaErrors';
import { requestContext } from '../../utils/requestContext';

import { auditService } from './audit.service';
import type { AuthRequestContext } from './admin-auth.service';
import { cookieService } from './cookie.service';
import { csrfService } from './csrf.service';
import { otpService } from './otp.service';
import { passwordService } from './password.service';
import { signInIdentifier, type SignInIdentifier } from './signInIdentifier';
import { signInThrottleService, type SignInAttempt } from './signInThrottle.service';
import { tokenService } from './token.service';

const REALM: AuthRealm = 'CUSTOMER';
const PRINCIPAL: PrincipalType = 'CUSTOMER';
const RESET_TTL_MS = 60 * 60 * 1000;
const VERIFY_TTL_MS = 24 * 60 * 60 * 1000;

/** What a sign-in (password, registration, one-time code) hands its controller (BC-26). */
interface SignedIn {
  customer: CustomerDto;
  accessToken: string;
  expiresIn: number;
  mergeReport: CartMergeReportDto | null;
}

export function toCustomerDto(customer: Customer): CustomerDto {
  return {
    id: customer.id,
    name: customer.name,
    email: customer.email,
    phone: customer.phone,
    status: customer.status as CustomerStatus,
    emailVerified: customer.emailVerifiedAt !== null,
    phoneVerified: customer.phoneVerifiedAt !== null,
    marketingOptIn: customer.marketingOptIn,
    acceptsWhatsapp: customer.acceptsWhatsapp,
    avatarMediaId: customer.avatarMediaId,
    referralCode: customer.referralCode,
    createdAt: customer.createdAt.toISOString(),
    // BC-43 - an account made by a one-time code has no password until the customer sets one.
    hasPassword: customer.passwordHash !== null,
  };
}

function newOpaqueToken(): string {
  return randomBytes(32).toString('base64url');
}

/** A-182: 64 random bits (`CW` and 16 hex digits); 32 made a clash likely by about 100,000 accounts. */
function newReferralCode(): string {
  return `CW${randomBytes(8).toString('hex').toUpperCase()}`;
}

/** A-182: draws of a referral code one sign-up may take before it gives up. */
const REFERRAL_CODE_ATTEMPTS = 3;

/**
 * A-182: a new account with a fresh referral code. The unique index decides a clash, and a clash
 * draws the code again instead of failing the sign-up.
 */
async function createCustomer(
  data: Omit<Prisma.CustomerUncheckedCreateInput, 'referralCode'>,
): Promise<Customer> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await customerRepository.create({ ...data, referralCode: newReferralCode() });
    } catch (error) {
      if (attempt === REFERRAL_CODE_ATTEMPTS || !isUniqueViolation(error, 'referralCode')) {
        throw error;
      }
    }
  }
}

/** The words a customer is identified by in the sign-in records. */
function identifierOf(customer: Customer): string {
  return (customer.email ?? customer.phone ?? customer.id).toLowerCase();
}

/**
 * A-020 (V1): the customer an identifier names - looked up by exactly the value the throttle is
 * claimed with, and not at all when it is neither a valid email nor a valid number.
 */
function findSignInAccount(who: SignInIdentifier): Promise<Customer | null> {
  if (who.kind === 'EMAIL') return customerRepository.findByEmail(who.value);
  if (who.kind === 'PHONE') return customerRepository.findByPhone(who.value);
  return Promise.resolve(null);
}

/**
 * A-019, A-020: as the admin realm - a wrong current password counts in the sign-in throttle of the
 * account and this client, and never ends a session or locks the account.
 */
async function countWrongCurrentPassword(
  req: Request,
  customer: Customer,
  attempt: SignInAttempt,
): Promise<void> {
  const context = requestContext(req);
  await loginAttemptRepository.record({
    realm: REALM,
    identifier: identifierOf(customer),
    success: false,
    reason: attempt.startedCooldown ? 'CHANGE_PASSWORD_COOLDOWN' : 'CHANGE_PASSWORD_BAD_CURRENT',
    ip: context.ip,
    userAgent: context.userAgent,
  });
  await signInThrottleService.failed(req, attempt);
}

/**
 * A-020: the password check of change-password and close-account, claimed like a sign-in. A wrong
 * one names the request key it arrived in (`refusal.field`, UX-58).
 */
async function proveCurrentPassword(
  req: Request,
  customer: Customer & { passwordHash: string },
  password: string,
  refusal: { message: string; field: 'password' | 'currentPassword' },
): Promise<void> {
  const attempt = await signInThrottleService.claim(req, {
    realm: REALM,
    accountId: customer.id,
    identifier: identifierOf(customer),
  });
  if (!(await passwordService.verify(customer.passwordHash, password))) {
    await countWrongCurrentPassword(req, customer, attempt);
    throw new AppError(401, 'INVALID_CREDENTIALS', refusal.message, { field: refusal.field });
  }
  await signInThrottleService.succeeded(attempt);
}

/**
 * BC-76: a change of password that proved no current password reached an account that has one -
 * sent without it, or setting a first password another request set meanwhile (`SET`) - or the
 * password it proved was changed before it could land (`CHANGED`). The same 401 and field as a
 * wrong one, so a client handles them alike; neither is a guess, so the sign-in throttle does not
 * count it.
 */
function currentPasswordNeeded(why: 'SET' | 'CHANGED'): AppError {
  return new AppError(
    401,
    'INVALID_CREDENTIALS',
    why === 'SET'
      ? 'Your account has a password now. Enter your current password to change it.'
      : 'Your password has just been changed. Enter your current password to change it.',
    { field: 'currentPassword' },
  );
}

/** Refresh token -> httpOnly cookie only. It is never part of a response body. */
async function establishSession(
  res: Response,
  customer: Customer,
  context: AuthRequestContext,
): Promise<{ accessToken: string; expiresIn: number }> {
  const refresh = await tokenService.issueRefreshToken(REALM, customer.id, context);

  const accessToken = tokenService.signAccessToken(
    REALM,
    { id: customer.id },
    { sessionId: refresh.familyId },
  );

  cookieService.setAuthCookies(res, REALM, {
    accessToken,
    refreshToken: refresh.token,
    csrfToken: cookieService.newCsrfToken(),
    accessTtlMs: cookieService.accessTtlMs(REALM),
    refreshExpiresAt: refresh.expiresAt,
  });

  return { accessToken, expiresIn: tokenService.accessTokenTtlSeconds(REALM) };
}

/**
 * Prompt 8 — the guest cart follows the shopper into their account.
 *
 * Deliberately best-effort: a merge problem must never turn a successful sign-in into a failure.
 * The dynamic import keeps the auth module free of a cart dependency at load time. BC-26: the
 * report is part of the sign-in answer; null when no guest cart cookie came, or the merge failed.
 */
async function adoptGuestCart(
  req: Request,
  res: Response,
  customerId: string,
): Promise<CartMergeReportDto | null> {
  try {
    const [{ cartIdentity, parseCartCookie }, { cartMergeService }] = await Promise.all([
      import('../cart/cartIdentity'),
      import('../cart/cartMerge.service'),
    ]);

    const sessionId = parseCartCookie(req.cookies?.[cartIdentity.cookieName] as string | undefined);
    if (!sessionId) return null;

    const report = await cartMergeService.mergeGuestIntoCustomer(sessionId, customerId);

    // The guest identity is spent either way — it must not linger and re-attach to the next visitor.
    cartIdentity.clear(res);
    return report;
  } catch (error) {
    logger.warn({ err: error, customerId }, 'guest cart merge skipped');
    return null;
  }
}

function blocked(): AppError {
  return new AppError(403, 'ACCOUNT_DISABLED', 'This account has been blocked');
}

/** A failed sign-in never locks an account (A-020): only a staff block keeps one out. */
function assertUsable(customer: Customer): void {
  if (customer.status === 'BLOCKED') throw blocked();
}

/**
 * A-246 sibling: the customer a request on an optionally signed-in route speaks for - a Bearer
 * token, or a cookie session that echoes its CSRF token. A page on another site can make a browser
 * send the cookie but never the echo, so without it the request counts as signed out (no 403).
 */
function signedInAs(req: Request): string | null {
  if (req.auth?.principalType !== PRINCIPAL) return null;
  try {
    csrfService.assert(req, REALM);
  } catch {
    return null;
  }
  return req.auth.principalId;
}

/** A-212: how often a proof reads the account again after another write changed it first. */
const PROOF_ATTEMPTS = 3;

/**
 * AUDIT A-001 — what a freshly proven email or phone number means for the account that already
 * carries it. Whoever registered an identifier did not prove it, so the proof decides:
 *
 *  - proven before: an ordinary sign-in;
 *  - unproven, and the account has a DIFFERENT proven identifier: two people have proven things
 *    about one row, so the unproven claim is detached and the prover gets an account of their own
 *    (`customer: null`; the caller creates it);
 *  - unproven, and nothing on the account was ever proven: the prover is the first to prove
 *    anything, so the account is theirs. Every session is revoked and every unproven way in - the
 *    password, the other contact detail - is removed, because whoever set them may not be them.
 *
 * A-212 (S3): the claim is a compare-and-set on the row's own columns. When another write changed
 * them first - a proof of the other identifier at the same moment, a block, the account's closing -
 * nothing is written, and the account is read again and decided afresh: the later of two proofs
 * at once finds its identifier gone from the account, and gets an account of its own. Detaching an
 * identifier is one as well, so a holder's new, proven number or address is never taken with it.
 */
async function settleProof(
  req: Request,
  who: SignInIdentifier,
): Promise<{ customer: Customer | null; claimed: boolean }> {
  for (let attempt = 0; attempt < PROOF_ATTEMPTS; attempt += 1) {
    const customer = await findSignInAccount(who);
    if (!customer) return { customer: null, claimed: false };
    assertUsable(customer);

    const settled = await settleProofOn(req, customer, who);
    if (settled) return settled;
  }
  // The account changed under this proof every time it was read; the request can be retried.
  throw new AppError(
    409,
    'WRITE_CONFLICT',
    'Another change to the same record landed first - retry the request',
  );
}

/** One decision on the account as it was read; null when another write changed it first. */
async function settleProofOn(
  req: Request,
  customer: Customer,
  who: SignInIdentifier,
): Promise<{ customer: Customer | null; claimed: boolean } | null> {
  const isEmail = who.kind === 'EMAIL';
  const identifier: ProvenIdentifier = { field: isEmail ? 'email' : 'phone', value: who.value };
  const now = new Date();
  const signedIn = { failedLoginCount: 0, lockedUntil: null, lastLoginAt: now };

  if (isEmail ? customer.emailVerifiedAt : customer.phoneVerifiedAt) {
    // A-225 (S1): a block or a closing that landed after the read above stays; the account is
    // read again, and the block refuses this sign-in (a closing frees the identifier).
    const updated = await customerRepository.signInProven(customer.id, now);
    return updated ? { customer: updated, claimed: false } : null;
  }

  const { requestId, ip } = requestContext(req);
  const audit = {
    entity: 'Customer',
    entityId: customer.id,
    actorType: 'SYSTEM' as PrincipalType,
    realm: REALM,
    severity: 'CRITICAL' as const,
    requestId,
    ip,
  };

  if (isEmail ? customer.phoneVerifiedAt : customer.emailVerifiedAt) {
    const released = await customerRepository.releaseUnproven(
      customer.id,
      identifier,
      auditService.rowFromRequest(req, {
        ...audit,
        action: 'UPDATE',
        meta: { released: isEmail ? 'EMAIL' : 'PHONE', reason: 'PROVEN_BY_SOMEONE_ELSE' },
      }),
    );
    return released ? { customer: null, claimed: false } : null;
  }

  const claimed = await customerRepository.claimUnproven(
    customer.id,
    identifier,
    {
      ...signedIn,
      ...(isEmail
        ? { emailVerifiedAt: now, phone: null, phoneVerifiedAt: null }
        : { phoneVerifiedAt: now, email: null, emailVerifiedAt: null }),
      passwordHash: null,
      status: 'ACTIVE',
    },
    auditService.rowFromRequest(req, {
      ...audit,
      action: 'SESSION_REVOKED',
      meta: {
        reason: 'OWNERSHIP_PROVEN',
        via: isEmail ? 'EMAIL' : 'PHONE',
        passwordRemoved: customer.passwordHash !== null,
        contactRemoved: (isEmail ? customer.phone : customer.email) !== null,
      },
    }),
  );
  return claimed ? { customer: claimed, claimed: true } : null;
}

/** A-001 — a new email or phone number is stored only with a code that was sent to it. */
async function proveNewContact(
  destination: string,
  code: string | undefined,
  field: 'email' | 'phone',
): Promise<void> {
  if (!code) {
    throw new AppError(
      422,
      'CONTACT_VERIFICATION_REQUIRED',
      `Confirm the new ${field === 'email' ? 'email address' : 'phone number'} with the code we send to it`,
      { field, purpose: 'CONTACT_CHANGE' },
    );
  }
  await otpService.verify(destination, code, 'CONTACT_CHANGE', `${field}Code`);
}

export const customerAuthService = {
  toCustomerDto,

  async register(
    req: Request,
    res: Response,
    input: {
      name: string;
      email?: string;
      phone?: string;
      password?: string;
      marketingOptIn: boolean;
      acceptsWhatsapp: boolean;
    },
  ): Promise<SignedIn> {
    if (!input.email && !input.phone) {
      throw AppError.validation('An email address or a phone number is required', {
        field: 'email',
      });
    }

    // A-001: without a password the only key to the account would be an identifier nobody has
    // proven - somebody else's phone or inbox, squatted. Sign up with a one-time code instead.
    if (!input.password) {
      throw new AppError(
        422,
        'PASSWORD_REQUIRED',
        'Choose a password to create an account, or sign up with a one-time code instead',
        { field: 'password' },
      );
    }

    const existing = input.email
      ? await customerRepository.findByEmail(input.email)
      : await customerRepository.findByPhone(input.phone!);

    if (existing) {
      throw AppError.conflict('An account with those details already exists', {
        field: input.email ? 'email' : 'phone',
      });
    }

    passwordService.assertPolicy(input.password, { email: input.email, phone: input.phone });

    const customer = await createCustomer({
      name: input.name,
      email: input.email ?? null,
      phone: input.phone ?? null,
      passwordHash: await passwordService.hash(input.password),
      // The identifiers stay unproven until a code proves them (`settleProof`).
      status: 'ACTIVE',
      marketingOptIn: input.marketingOptIn,
      acceptsWhatsapp: input.acceptsWhatsapp,
    });

    const context = requestContext(req);
    const session = await establishSession(res, customer, context);
    const mergeReport = await adoptGuestCart(req, res, customer.id);

    void auditService.record({
      action: 'CREATE',
      entity: 'Customer',
      entityId: customer.id,
      actorType: PRINCIPAL,
      actorId: customer.id,
      actorEmail: customer.email,
      realm: REALM,
      requestId: context.requestId,
      ip: context.ip,
    });

    return { customer: toCustomerDto(customer), ...session, mergeReport };
  },

  async login(
    req: Request,
    res: Response,
    input: { identifier: string; password: string; deviceLabel?: string },
  ): Promise<SignedIn> {
    const context = { ...requestContext(req), deviceLabel: input.deviceLabel ?? null };
    // A-020 (V1): normalised once - the lookup, the throttle and the journal use the same value.
    const who = signInIdentifier(input.identifier);
    const customer = await findSignInAccount(who);

    // A-020: counted before anything is checked, per account and client (the email and the phone
    // are one account); refused while this client cools down, whether or not the account exists.
    const attempt = await signInThrottleService.claim(req, {
      realm: REALM,
      accountId: customer?.id ?? null,
      identifier: who.value,
    });

    const fail = async (reason: string): Promise<never> => {
      await loginAttemptRepository.record({
        realm: REALM,
        identifier: who.value,
        success: false,
        reason,
        ip: context.ip,
        userAgent: context.userAgent,
      });
      await signInThrottleService.failed(req, attempt);
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Those details did not match an account');
    };

    if (!customer?.passwordHash) {
      await passwordService.verifyDummy(input.password);
      return fail(customer ? 'NO_PASSWORD_SET' : 'NO_SUCH_ACCOUNT');
    }

    if (customer.status === 'BLOCKED') {
      await signInThrottleService.failed(req, attempt);
      throw blocked();
    }

    if (!(await passwordService.verify(customer.passwordHash, input.password))) {
      return fail(attempt.startedCooldown ? 'COOLDOWN_STARTED' : 'BAD_PASSWORD');
    }

    // A-212 class: the sign-in is recorded, and a session opened, only on the account as it still
    // is - one blocked or closed while its password was checked opens nothing.
    if (!(await customerRepository.registerSuccessfulLogin(customer.id))) {
      const current = await customerRepository.findById(customer.id);
      if (current?.status === 'BLOCKED') {
        await signInThrottleService.failed(req, attempt);
        throw blocked();
      }
      return fail('ACCOUNT_CLOSED');
    }
    await signInThrottleService.succeeded(attempt);
    await loginAttemptRepository.record({
      realm: REALM,
      identifier: who.value,
      success: true,
      ip: context.ip,
      userAgent: context.userAgent,
    });

    const session = await establishSession(res, customer, context);
    const mergeReport = await adoptGuestCart(req, res, customer.id);

    void auditService.record({
      action: 'LOGIN',
      entity: 'Customer',
      entityId: customer.id,
      actorType: PRINCIPAL,
      actorId: customer.id,
      actorEmail: customer.email,
      realm: REALM,
      requestId: req.requestId,
      ip: context.ip,
      userAgent: context.userAgent,
    });

    return { customer: toCustomerDto(customer), ...session, mergeReport };
  },

  async requestOtp(
    req: Request,
    input: { email?: string; phone?: string; purpose: OtpPurpose },
  ): Promise<OtpRequestResponse> {
    const who = signInIdentifier((input.phone ?? input.email)!);
    const existing = await findSignInAccount(who);

    if (existing) assertUsable(existing);

    const issued = await otpService.issue({
      destination: who.value,
      purpose: input.purpose,
      principalType: existing ? PRINCIPAL : null,
      principalId: existing?.id ?? null,
      ip: requestContext(req).ip,
    });

    return issued;
  },

  /** One flow for login and signup: a verified destination with no account creates one. */
  async verifyOtp(
    req: Request,
    res: Response,
    input: {
      destination: string;
      code: string;
      purpose: OtpPurpose;
      name?: string;
      deviceLabel?: string;
    },
  ): Promise<SignedIn & { isNewAccount: boolean; claimed: boolean }> {
    // A code that confirms a new contact detail proves the detail, not who may sign in with it; a
    // code that confirms closing the account (BC-29) signs nobody in either.
    if (input.purpose === 'CONTACT_CHANGE' || input.purpose === 'ACCOUNT_CLOSE') {
      throw AppError.validation(
        input.purpose === 'CONTACT_CHANGE'
          ? 'This code confirms a new email or phone number; it cannot sign in'
          : 'This code confirms closing an account; it cannot sign in',
        {
          field: 'purpose',
        },
      );
    }

    // A-020 (V1): normalised once - the lookup, the throttle, the code and the journal use the same
    // value, so a number typed with `+` or spaces finds its account and its code like the digits.
    const who = signInIdentifier(input.destination);
    const isEmail = who.kind === 'EMAIL';

    // A-020: a code is a credential like a password - counted in the same throttle of the account
    // (or of the destination, when no account has it yet) and this client, before it is compared.
    // A wrong code still spends one of its own challenge's attempts as well (A-002).
    const known = await findSignInAccount(who);
    const attempt = await signInThrottleService.claim(req, {
      realm: REALM,
      accountId: known?.id ?? null,
      identifier: who.value,
    });
    try {
      await otpService.verify(who.value, input.code, input.purpose);
    } catch (error) {
      await signInThrottleService.failed(req, attempt);
      throw error;
    }
    await signInThrottleService.succeeded(attempt);

    // A code is only ever sent to a valid number or address, so `who.kind` is set from here on.
    const settled = await settleProof(req, who);
    let customer = settled.customer;
    const { claimed } = settled;
    let isNewAccount = false;

    if (!customer) {
      customer = await createCustomer({
        name: input.name ?? null,
        email: isEmail ? who.value : null,
        phone: isEmail ? null : who.value,
        status: 'ACTIVE',
        emailVerifiedAt: isEmail ? new Date() : null,
        phoneVerifiedAt: isEmail ? null : new Date(),
      });
      isNewAccount = true;
    }

    const context = { ...requestContext(req), deviceLabel: input.deviceLabel ?? null };
    const session = await establishSession(res, customer, context);
    const mergeReport = await adoptGuestCart(req, res, customer.id);

    await loginAttemptRepository.record({
      realm: REALM,
      identifier: who.value,
      success: true,
      reason: 'OTP',
      ip: context.ip,
      userAgent: context.userAgent,
    });

    void auditService.record({
      action: isNewAccount ? 'CREATE' : 'LOGIN',
      entity: 'Customer',
      entityId: customer.id,
      actorType: PRINCIPAL,
      actorId: customer.id,
      realm: REALM,
      requestId: req.requestId,
      ip: context.ip,
      meta: { via: 'OTP', purpose: input.purpose },
    });

    return {
      customer: toCustomerDto(customer),
      ...session,
      mergeReport,
      isNewAccount,
      claimed,
    };
  },

  /** Cookie first; the body field exists only for REST Client / tests and is barred in production. */
  async refresh(
    req: Request,
    res: Response,
    bodyToken?: string,
  ): Promise<{ customer: CustomerDto; accessToken: string; expiresIn: number }> {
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
        void auditService.record({
          action: 'TOKEN_REUSE_DETECTED',
          entity: 'RefreshToken',
          entityId: (error.details as { familyId?: string } | null)?.familyId ?? null,
          actorType: PRINCIPAL,
          realm: REALM,
          severity: 'CRITICAL',
          requestId: context.requestId,
          ip: context.ip,
        });
        cookieService.clearAuthCookies(res, REALM);
      }
      throw error;
    }

    const customer = await customerRepository.findById(rotated.principalId);
    if (!customer || customer.status === 'BLOCKED') {
      await tokenService.revokeFamily(rotated.issued.familyId, 'ACCOUNT_DISABLED');
      cookieService.clearAuthCookies(res, REALM);
      throw new AppError(401, 'ACCOUNT_DISABLED', 'This account is not active');
    }

    const accessToken = tokenService.signAccessToken(
      REALM,
      { id: customer.id },
      { sessionId: rotated.issued.familyId },
    );

    cookieService.setAuthCookies(res, REALM, {
      accessToken,
      refreshToken: rotated.issued.token,
      csrfToken: cookieService.readCsrfCookie(req, REALM) ?? cookieService.newCsrfToken(),
      accessTtlMs: cookieService.accessTtlMs(REALM),
      refreshExpiresAt: rotated.issued.expiresAt,
    });

    return {
      customer: toCustomerDto(customer),
      accessToken,
      expiresIn: tokenService.accessTokenTtlSeconds(REALM),
    };
  },

  async logout(req: Request, res: Response): Promise<void> {
    const presented = cookieService.readRefreshToken(req, REALM);

    if (presented) {
      const row = await tokenService.resolveFamily(REALM, presented);
      if (row) await tokenService.revokeFamily(row.familyId, 'LOGOUT');
    } else if (req.auth?.sessionId) {
      await tokenService.revokeFamily(req.auth.sessionId, 'LOGOUT');
    }

    cookieService.clearAuthCookies(res, REALM);

    if (req.auth) {
      void auditService.recordFromRequest(req, {
        action: 'LOGOUT',
        entity: 'Customer',
        entityId: req.auth.principalId,
      });
    }
  },

  /**
   * BC-27: where the customer is signed in, one entry per session, paginated (R5). Sorted by the
   * latest renewal (a session that never renewed counts from its sign-in) or by the sign-in.
   */
  async listSessions(
    customerId: string,
    currentSessionId: string,
    query: CustomerSessionListQuery,
  ): Promise<{ items: SessionDto[]; total: number }> {
    const sessions = await refreshTokenRepository.listSessions(
      PRINCIPAL,
      customerId,
      query.includeExpired,
    );

    const at = (session: (typeof sessions)[number]) =>
      (query.sort === 'createdAt' ? session.signIn : session.latest).createdAt.getTime();
    const direction = query.order === 'asc' ? 1 : -1;
    const sorted = [...sessions].sort((a, b) => direction * (at(a) - at(b)));
    const page = sorted.slice((query.page - 1) * query.limit, query.page * query.limit);

    return {
      total: sessions.length,
      items: page.map(({ signIn, latest }) => ({
        id: latest.familyId,
        familyId: latest.familyId,
        // UX-77 - a session from before devices were recorded is named from its User-Agent.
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

  /**
   * BC-27: ends one of the customer's own sessions. Somebody else's (or an unknown) id answers 404,
   * never 403. Ending this device's own session also clears its cookies, like a sign-out.
   */
  async revokeSession(req: Request, res: Response, familyId: string): Promise<void> {
    const auth = req.auth!;
    const root = await refreshTokenRepository.findFamilyRoot(familyId);

    if (!root || root.principalId !== auth.principalId || root.principalType !== PRINCIPAL) {
      throw AppError.notFound('Session not found');
    }

    await tokenService.revokeFamily(familyId, 'REVOKED_BY_USER');
    if (familyId === auth.sessionId) cookieService.clearAuthCookies(res, REALM);

    void auditService.recordFromRequest(req, {
      action: 'SESSION_REVOKED',
      entity: 'RefreshToken',
      entityId: familyId,
      meta: { scope: 'ONE' },
    });
  },

  /** BC-27: signs every other device out; this one stays signed in. */
  async revokeOtherSessions(req: Request): Promise<SessionsRevokedDto> {
    const auth = req.auth!;
    const sessionsRevoked = await refreshTokenRepository.revokeOtherSessions(
      PRINCIPAL,
      auth.principalId,
      auth.sessionId,
      'REVOKED_OTHERS',
    );

    void auditService.recordFromRequest(req, {
      action: 'SESSION_REVOKED',
      entity: 'Customer',
      entityId: auth.principalId,
      meta: { scope: 'OTHERS', sessionsRevoked },
    });

    return { sessionsRevoked };
  },

  /**
   * BC-29: the signed-in customer closes their account. The typed confirmation is the schema's;
   * here is the re-authentication - the password, or a fresh ACCOUNT_CLOSE code sent to the
   * account's own email or phone while one-time codes are available - and then one transaction
   * (`customerRepository.closeAccount`). LEAD DECISION (PROJECT_CONTEXT §52): India's DPDP Act
   * 2023 erasure meets GST record retention, so the person is anonymised and orders are kept.
   */
  async closeAccount(req: Request, res: Response, input: CloseAccountInput): Promise<void> {
    const auth = req.auth!;
    const customer = await customerRepository.findById(auth.principalId);
    if (!customer) throw AppError.notFound('Account not found');

    let via: 'PASSWORD' | 'CODE';
    if (input.password !== undefined) {
      if (!customer.passwordHash) {
        throw AppError.validation('This account has no password: confirm with a one-time code', {
          field: 'password',
        });
      }
      await proveCurrentPassword(
        req,
        { ...customer, passwordHash: customer.passwordHash },
        input.password,
        { message: 'That password is not right', field: 'password' },
      );
      via = 'PASSWORD';
    } else {
      if (isProduction && env.OTP_DRIVER === 'log') {
        throw new AppError(404, 'CAPABILITY_OFF', 'One-time codes are not available here');
      }
      const destination = input.destination!.trim().toLowerCase();
      const own = [customer.email, customer.phone].filter(
        (value): value is string => value !== null,
      );
      if (!own.some((value) => value.toLowerCase() === destination)) {
        throw AppError.validation('Send the code to this account\u2019s own email or phone', {
          field: 'destination',
        });
      }
      await otpService.verify(destination, input.code!, 'ACCOUNT_CLOSE');
      via = 'CODE';
    }

    const closure = await customerRepository.closeAccount(customer.id, ({ counts, statusBefore }) =>
      auditService.rowFromRequest(req, {
        action: 'DELETE',
        entity: 'Customer',
        entityId: customer.id,
        severity: 'CRITICAL',
        // The closed account's contact details must not survive in its own audit row.
        actorName: null,
        actorEmail: null,
        // BC-45: the status it left, for the customer's status history in the admin.
        changes: auditService.diff({ status: statusBefore }, { status: 'CLOSED' }),
        meta: { scope: 'ACCOUNT_CLOSED', via, ...counts },
      }),
    );
    // S1 (A-212 class): blocked while the password or code was checked - the block stands. Closed
    // by another request at the same moment - it is closed, as asked.
    if (closure.outcome === 'BLOCKED') throw blocked();

    cookieService.clearAuthCookies(res, REALM);
  },

  async me(customerId: string): Promise<CustomerDto> {
    const customer = await customerRepository.findById(customerId);
    if (!customer) throw AppError.notFound('Account not found');
    return toCustomerDto(customer);
  },

  async updateProfile(
    req: Request,
    input: {
      name?: string;
      email?: string;
      phone?: string;
      emailCode?: string;
      phoneCode?: string;
      marketingOptIn?: boolean;
      acceptsWhatsapp?: boolean;
    },
  ): Promise<CustomerDto> {
    const auth = req.auth!;
    const customer = await customerRepository.findById(auth.principalId);
    if (!customer) throw AppError.notFound('Account not found');

    // The profile form sends the current email and phone back with every save; only a different
    // value is a change, and only a change needs proving.
    const email = input.email?.toLowerCase();
    const emailChanged = email !== undefined && email !== customer.email?.toLowerCase();
    const phoneChanged = input.phone !== undefined && input.phone !== customer.phone;

    if (emailChanged) {
      const clash = await customerRepository.findByEmail(email);
      if (clash) {
        throw AppError.conflict('That email address is already in use', { field: 'email' });
      }
    }
    if (phoneChanged) {
      const clash = await customerRepository.findByPhone(input.phone!);
      if (clash) {
        throw AppError.conflict('That phone number is already in use', { field: 'phone' });
      }
    }

    if (emailChanged) await proveNewContact(email, input.emailCode, 'email');
    if (phoneChanged) await proveNewContact(input.phone!, input.phoneCode, 'phone');

    const now = new Date();
    // A-212 class: a new address spends the links mailed to the old one, with the change; and an
    // account closed since it was read here stays as the closure left it. A-246: a number proven
    // while the address is unproven spends the reset links mailed to that address.
    const updated = await customerRepository.updateProfile(
      customer.id,
      {
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(emailChanged ? { email, emailVerifiedAt: now } : {}),
        ...(phoneChanged ? { phone: input.phone, phoneVerifiedAt: now } : {}),
        ...(input.marketingOptIn === undefined ? {} : { marketingOptIn: input.marketingOptIn }),
        ...(input.acceptsWhatsapp === undefined ? {} : { acceptsWhatsapp: input.acceptsWhatsapp }),
      },
      { email: emailChanged, phone: phoneChanged },
    );
    if (!updated) throw AppError.notFound('Account not found');

    void auditService.recordFromRequest(req, {
      action: 'UPDATE',
      entity: 'Customer',
      entityId: customer.id,
      changes: auditService.diff(
        { name: customer.name, email: customer.email, phone: customer.phone },
        { name: updated.name, email: updated.email, phone: updated.phone },
      ),
    });

    return toCustomerDto(updated);
  },

  /**
   * BC-76: an account without a password sets its first one without `currentPassword` (one sent is
   * ignored); an account with one proves it like a sign-in (A-019, A-020). The new password is
   * written only over the one this change was decided from (S3) - none, or the one just proven -
   * so of two at once one lands, and the other is asked for the password as it is now.
   */
  async changePassword(
    req: Request,
    input: { currentPassword?: string; newPassword: string },
  ): Promise<void> {
    const auth = req.auth!;
    const customer = await customerRepository.findById(auth.principalId);
    if (!customer) throw AppError.notFound('Account not found');

    if (customer.passwordHash) {
      if (input.currentPassword === undefined) throw currentPasswordNeeded('SET');
      await proveCurrentPassword(
        req,
        { ...customer, passwordHash: customer.passwordHash },
        input.currentPassword,
        { message: 'Your current password is incorrect', field: 'currentPassword' },
      );
    }

    passwordService.assertPolicy(
      input.newPassword,
      { email: customer.email, phone: customer.phone },
      'newPassword',
    );

    const changed = await customerRepository.replacePassword(
      customer.id,
      customer.passwordHash,
      {
        passwordHash: await passwordService.hash(input.newPassword),
        // A password that was proven (or set for the first time) clears the failures, as a sign-in does.
        failedLoginCount: 0,
        lockedUntil: null,
      },
      // A-223: every other device is signed out with the change itself; this session keeps working.
      { reason: 'PASSWORD_CHANGED', exceptFamilyId: auth.sessionId },
      // A-020, A-361: every count on the account was about the old password.
      (tx) => signInThrottleService.forgetAccount(tx, REALM, customer.id),
    );
    // Another request set or changed the password after this one read the account.
    if (!changed) throw currentPasswordNeeded(customer.passwordHash ? 'CHANGED' : 'SET');

    void auditService.recordFromRequest(req, {
      action: 'PASSWORD_CHANGE',
      entity: 'Customer',
      entityId: customer.id,
    });
  },

  async forgotPassword(email: string): Promise<void> {
    const customer = await customerRepository.findByEmail(email);
    if (!customer || customer.status === 'BLOCKED') return;
    // A-246 (the lead's decision, 2026-12-11): a link is a proof of the address it goes to, so it
    // goes only to an email the account has proven, or to an account on which nothing is proven.
    // Never to an unproven address on an account whose number is proven: whoever reads that inbox
    // need not be the number's owner. The answer is the same either way (A-060).
    if (customer.emailVerifiedAt === null && customer.phoneVerifiedAt !== null) return;

    await verificationTokenRepository.invalidateOutstanding(
      PRINCIPAL,
      customer.id,
      'PASSWORD_RESET',
    );

    const token = newOpaqueToken();
    await verificationTokenRepository.create({
      purpose: 'PASSWORD_RESET',
      principalType: PRINCIPAL,
      principalId: customer.id,
      tokenHash: tokenService.hashToken(token),
      expiresAt: new Date(Date.now() + RESET_TTL_MS),
    });

    await mailer.send({
      to: email,
      subject: 'Reset your ClearWood password',
      text: `Use this token to set a new password (valid for one hour):\n\n${token}`,
      devToken: token,
    });
  },

  async resetPassword(req: Request, input: { token: string; newPassword: string }): Promise<void> {
    const record = await verificationTokenRepository.findByHash(
      tokenService.hashToken(input.token),
    );

    if (
      !record ||
      record.purpose !== 'PASSWORD_RESET' ||
      record.principalType !== PRINCIPAL ||
      record.consumedAt ||
      record.expiresAt.getTime() <= Date.now()
    ) {
      throw new AppError(400, 'RESET_TOKEN_INVALID', 'This reset link is invalid or has expired');
    }

    const customer = await customerRepository.findById(record.principalId);
    if (!customer)
      throw new AppError(400, 'RESET_TOKEN_INVALID', 'This reset link is no longer valid');
    // A-246: a link proves the address it was mailed to - and so nothing once the account has
    // proven its number while that address is unproven (a link the release before this rule
    // mailed there): it is spent, and sets nothing.
    if (
      !customer.email ||
      (customer.emailVerifiedAt === null && customer.phoneVerifiedAt !== null)
    ) {
      await verificationTokenRepository.claim(record.id);
      throw new AppError(400, 'RESET_TOKEN_INVALID', 'This reset link is no longer valid');
    }

    passwordService.assertPolicy(
      input.newPassword,
      { email: customer.email, phone: customer.phone },
      'newPassword',
    );
    const passwordHash = await passwordService.hash(input.newPassword);

    // A-212 sibling (S3): the link is spent before it sets anything, so it sets one password once.
    if (!(await verificationTokenRepository.claim(record.id))) {
      throw new AppError(400, 'RESET_TOKEN_INVALID', 'This reset link is invalid or has expired');
    }
    // A-223: the new password and the end of every session commit together. A-212 class, A-246:
    // decided on the account as it is under its lock - closed since the link was read, its address
    // gone or its number proven meanwhile, and nothing is set; with nothing proven before, the
    // email now is, and an unproven number goes (as a claim by a code, A-001).
    const reset = await customerRepository.resetPassword(
      customer.id,
      { email: customer.email, emailProven: customer.emailVerifiedAt !== null },
      { passwordHash, failedLoginCount: 0, lockedUntil: null },
      'PASSWORD_RESET',
      auditService.rowFromRequest(req, {
        action: 'SESSION_REVOKED',
        entity: 'Customer',
        entityId: customer.id,
        actorType: 'SYSTEM',
        realm: REALM,
        severity: 'CRITICAL',
        meta: { reason: 'OWNERSHIP_PROVEN', via: 'RESET_LINK', contactRemoved: true },
      }),
      // A-020, A-361: a new password lifts every sign-in cooldown on the account.
      (tx) => signInThrottleService.forgetAccount(tx, REALM, customer.id),
    );
    if (!reset) {
      throw new AppError(400, 'RESET_TOKEN_INVALID', 'This reset link is no longer valid');
    }

    void auditService.recordFromRequest(req, {
      action: 'PASSWORD_RESET',
      entity: 'Customer',
      entityId: customer.id,
      actorType: PRINCIPAL,
      actorId: customer.id,
      realm: REALM,
    });
  },

  async sendEmailVerification(req: Request): Promise<void> {
    const auth = req.auth!;
    const customer = await customerRepository.findById(auth.principalId);
    if (!customer?.email) throw AppError.validation('Add an email address to your profile first');
    if (customer.emailVerifiedAt) return;

    await verificationTokenRepository.invalidateOutstanding(PRINCIPAL, customer.id, 'EMAIL_VERIFY');

    const token = newOpaqueToken();
    await verificationTokenRepository.create({
      purpose: 'EMAIL_VERIFY',
      principalType: PRINCIPAL,
      principalId: customer.id,
      tokenHash: tokenService.hashToken(token),
      expiresAt: new Date(Date.now() + VERIFY_TTL_MS),
    });

    await mailer.send({
      to: customer.email,
      subject: 'Confirm your ClearWood email address',
      text: `Use this token to confirm your address (valid for 24 hours):\n\n${token}`,
      devToken: token,
    });
  },

  async verifyEmail(req: Request, token: string): Promise<CustomerDto> {
    const record = await verificationTokenRepository.findByHash(tokenService.hashToken(token));

    if (
      !record ||
      record.purpose !== 'EMAIL_VERIFY' ||
      record.principalType !== PRINCIPAL ||
      record.consumedAt ||
      record.expiresAt.getTime() <= Date.now()
    ) {
      throw new AppError(400, 'VERIFY_TOKEN_INVALID', 'This link is invalid or has expired');
    }

    // A-212 class (A-063): the address only - a blocked account stays blocked, and an account
    // closed since the link was read is not touched; the link is spent once, with the
    // confirmation (A-212 sibling). A-246 sibling: an account whose number is proven confirms
    // only from its own signed-in session, and a refusal leaves the link usable.
    const customer = await customerRepository.confirmEmail(
      record.principalId,
      record.id,
      new Date(),
      signedInAs(req) === record.principalId,
    );
    if (customer === 'SIGN_IN_REQUIRED') {
      throw new AppError(
        401,
        'EMAIL_VERIFY_SIGN_IN_REQUIRED',
        'Sign in to your account, then open the link again to confirm this address.',
      );
    }
    if (!customer) {
      throw new AppError(400, 'VERIFY_TOKEN_INVALID', 'This link is invalid or has expired');
    }

    return toCustomerDto(customer);
  },
};
