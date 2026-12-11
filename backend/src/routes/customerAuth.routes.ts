import { Router } from 'express';

import { API_PREFIX } from '@shared/constants';
import {
  closeAccountSchema,
  customerChangePasswordSchema,
  customerForgotPasswordSchema,
  customerLoginSchema,
  customerProfileUpdateSchema,
  customerRegisterSchema,
  customerSessionListQuerySchema,
  emailVerifySchema,
  otpRequestSchema,
  otpVerifySchema,
  refreshSchema,
  resetPasswordSchema,
} from '@shared/schemas/auth';
import { idParamSchema } from '@shared/schemas/common';

import { customerAuthController } from '../controllers/customerAuth.controller';
import { env, isProduction } from '../config/env';
import {
  commonErrorResponses,
  errorBodySchema,
  jsonContent,
  registry,
  successBodySchema,
  z,
} from '../docs/registry';
import {
  asyncHandler,
  authenticate,
  authRateLimit,
  optionalAuth,
  requireCapability,
  validate,
} from '../middleware';
import { IDENTIFY } from '../middleware/authRateLimit';
import { csrfProtection } from '../modules/auth/csrf.service';

import { cartMergeReportSchema } from './cart.routes';

const guard = [authenticate('CUSTOMER'), csrfProtection('CUSTOMER')];
const unauthorised = { 401: jsonContent(errorBodySchema, 'Not authenticated') };
/** A-002 — in production the log driver delivers nothing, so the code endpoints are switched off. */
const oneTimeCodes = requireCapability(
  !(isProduction && env.OTP_DRIVER === 'log'),
  'One-time codes',
);

const customerSchema = registry.register(
  'Customer',
  z.object({
    id: z.string(),
    name: z.string().nullable(),
    email: z.string().nullable(),
    phone: z.string().nullable(),
    status: z.string(),
    emailVerified: z.boolean(),
    phoneVerified: z.boolean(),
    marketingOptIn: z.boolean(),
    acceptsWhatsapp: z.boolean(),
    avatarMediaId: z.string().nullable(),
    referralCode: z.string().nullable(),
    createdAt: z.string(),
  }),
);

const customerSessionSchema = registry.register(
  'CustomerSession',
  z.object({
    customer: customerSchema,
    isNewAccount: z.boolean().optional(),
    claimed: z
      .boolean()
      .optional()
      .openapi({
        description:
          'OTP sign-in only (A-001): the code was the first proof of anything on the account, so ' +
          'every other session was signed out and the password and any unproven contact detail ' +
          'were removed.',
      }),
    tokens: z.object({
      accessToken: z.string(),
      expiresIn: z.number().int(),
      tokenType: z.literal('Bearer'),
    }),
  }),
);

/** BC-26: the shared `CustomerSignInResponse` - the session plus what became of the guest cart. */
const customerSignInSchema = registry.register(
  'CustomerSignIn',
  customerSessionSchema.extend({
    mergeReport: cartMergeReportSchema.nullable().openapi({
      description:
        'What became of the guest cart the cart cookie named (that cookie is then cleared). Null ' +
        'when no guest cart cookie was sent, or when the merge could not run: the sign-in ' +
        'succeeds either way and that guest cart stays on its cookie.',
    }),
  }),
);

const otpResponseSchema = registry.register(
  'OtpChallenge',
  z.object({
    destination: z.string(),
    channel: z.string(),
    expiresInSeconds: z.number().int(),
    resendAfterSeconds: z.number().int(),
    devCode: z.string().optional().openapi({
      description:
        'Development and test only: present when OTP_DEV_CODE_ENABLED=true, never in production (A-022).',
    }),
  }),
);

function path(suffix: string): string {
  return `${API_PREFIX}/auth${suffix}`;
}

/**
 * A-020 (lead decision D5): what a sign-in answers while this browser or network cools down on the
 * account - the account itself is never locked, and no session ends.
 */
const signInCooldown = {
  429: jsonContent(
    errorBodySchema,
    'SIGN_IN_COOLDOWN: this client is cooling down on the account - `Retry-After` and ' +
      '`details { retryAfterSeconds, until }` say when to try again (`SignInCooldownDetails`). ' +
      'Other 429s: a request limiter (RATE_LIMITED) or the code endpoints\u2019 own budgets.',
  ),
};

/** A-020 - the throttle, as each credential route's description gives it. */
const THROTTLE_RULES =
  'A-020: every attempt is counted, before it is checked, per account and client (an IPv4 ' +
  'address, or an IPv6 /64); a password and a one-time code count in the same throttle, and the ' +
  'email and the phone are one account. `LOGIN_MAX_ATTEMPTS` (5) failures cool THAT client down ' +
  'for `LOGIN_COOLDOWN_SECONDS` (60): 429 SIGN_IN_COOLDOWN, the right credential included; each ' +
  'later cooldown is twice as long, at most `LOGIN_LOCK_MINUTES` (15); failures during one do ' +
  'not extend it; `LOGIN_THROTTLE_DECAY_HOURS` (24) without a failure start afresh, and a success ' +
  'or a new password does at once. Never an account-wide lock, and no session ends; an ' +
  'identifier no account has is slowed down exactly the same. What is typed to sign in ' +
  '(`identifier`, `destination`) is read once, for the account and the throttle alike: a number ' +
  'with `+`, spaces, brackets or dashes is its digits; an address names an account only as a ' +
  'plain ASCII email, so no spelling tells whether an account exists (A-020).';

registry.registerPath({
  method: 'post',
  path: path('/login'),
  tags: ['Customer auth'],
  summary: 'Sign in with email or phone plus password',
  description:
    'Sets cw_cus_at / cw_cus_rt (httpOnly) and cw_cus_csrf (readable) on `/`. A guest cart on the ' +
    'cart cookie is merged into the account and the report answered as `mergeReport` (BC-26). ' +
    'The sign-in is recorded, and the session opened, only on the account as it still is after ' +
    'the password check: one closed meanwhile answers 401 INVALID_CREDENTIALS, one blocked ' +
    'meanwhile 403 ACCOUNT_DISABLED, and no session is opened (A-212 class). ' +
    THROTTLE_RULES,
  request: { body: { content: { 'application/json': { schema: customerLoginSchema } } } },
  responses: {
    200: jsonContent(successBodySchema(customerSignInSchema), 'Signed in'),
    ...unauthorised,
    403: jsonContent(errorBodySchema, 'ACCOUNT_DISABLED: the account is blocked'),
    ...commonErrorResponses,
    ...signInCooldown,
  },
});

registry.registerPath({
  method: 'post',
  path: path('/register'),
  tags: ['Customer auth'],
  summary: 'Create a storefront account',
  description:
    'Email and password (a phone number is optional). Signs in at once; the email and phone stay ' +
    'unproven until a one-time code proves them. Without a password: 422 PASSWORD_REQUIRED - sign ' +
    'up with `POST /auth/otp/verify` instead (A-001). A guest cart is merged as on login ' +
    '(`mergeReport`, BC-26).',
  request: { body: { content: { 'application/json': { schema: customerRegisterSchema } } } },
  responses: {
    201: jsonContent(successBodySchema(customerSignInSchema), 'Account created'),
    ...commonErrorResponses,
    409: jsonContent(errorBodySchema, 'An account with those details already exists'),
    422: jsonContent(errorBodySchema, 'PASSWORD_REQUIRED, VALIDATION_ERROR'),
  },
});

registry.registerPath({
  method: 'post',
  path: path('/otp/request'),
  tags: ['Customer auth'],
  summary: 'Send a one-time code',
  description:
    'Rate limited: one code per cooldown window per destination, and budgeted per requester ' +
    '(A-020): `OTP_MAX_PER_HOUR` (5) codes an hour for one destination from one client (an IPv4 ' +
    'address, or an IPv6 /64) and `OTP_CLIENT_MAX_PER_HOUR` (30) from one client in all, so ' +
    'nobody can use up another person\u2019s codes; from every client together a destination gets ' +
    'at most `OTP_DESTINATION_MAX_PER_HOUR` (20) an hour (cost protection; staff see it on the ' +
    'attention queue). The budgets hold for requests sent at once: each send counts and writes ' +
    'its code under a lock of its destination and its client (S3). A destination also gets two ' +
    'codes\u2019 worth of guesses an hour however many codes it asks for (A-002). Each refusal is ' +
    '429 OTP_RATE_LIMITED. In production with ' +
    'OTP_DRIVER=log nothing would be delivered, so both code endpoints answer 404 CAPABILITY_OFF ' +
    '(A-002).',
  request: { body: { content: { 'application/json': { schema: otpRequestSchema } } } },
  responses: {
    200: jsonContent(successBodySchema(otpResponseSchema), 'Code dispatched'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: path('/otp/verify'),
  tags: ['Customer auth'],
  summary: 'Verify a code — signs in, or creates the account if the destination is new',
  description:
    'A-001: a code proves the destination, and the proof decides who owns it. If the account had ' +
    'proven it before, an ordinary sign-in. If nothing on the account was ever proven, the prover ' +
    'claims it (`claimed: true`): every other session is signed out and the password and any ' +
    'unproven contact detail are removed. If the account has a different proven identifier, the ' +
    'destination is detached from it and the prover gets a new account (`isNewAccount: true`). ' +
    'A-212: the claim is a compare-and-set, so of two proofs of one unproven account at once (its ' +
    'email and its phone) exactly one claims it; the other finds its identifier gone from the ' +
    'account and gets an account of its own, and no session of it can read the claimed one. ' +
    'A claim, and the detach of an email, also spend every reset and confirmation link mailed ' +
    'before it (A-212 class). An ordinary sign-in to an account blocked after the proof read it ' +
    'answers 403 ACCOUNT_DISABLED and changes nothing (A-225). ' +
    'A CONTACT_CHANGE code never signs in (422). A-002: every guess spends one attempt before ' +
    'the code is compared, atomically, so guesses sent at once cannot share one; past the cap ' +
    '429 OTP_ATTEMPTS_EXCEEDED, and the right code sent twice at once signs in once. A guest ' +
    'cart is merged as on login (`mergeReport`, BC-26). ' +
    THROTTLE_RULES,
  request: { body: { content: { 'application/json': { schema: otpVerifySchema } } } },
  responses: {
    200: jsonContent(successBodySchema(customerSignInSchema), 'Signed in'),
    403: jsonContent(errorBodySchema, 'ACCOUNT_DISABLED: the account is blocked'),
    ...commonErrorResponses,
    ...signInCooldown,
    409: jsonContent(
      errorBodySchema,
      'WRITE_CONFLICT: the account changed under the proof every time it was read (A-212); retry',
    ),
  },
});

registry.registerPath({
  method: 'post',
  path: path('/refresh'),
  tags: ['Customer auth'],
  summary: 'Rotate the storefront session',
  description:
    'Reads the httpOnly cw_cus_rt cookie. The optional body field is for REST Client/tests only ' +
    'and is rejected in production.',
  request: { body: { content: { 'application/json': { schema: refreshSchema } } } },
  responses: {
    200: jsonContent(successBodySchema(customerSessionSchema), 'Rotated'),
    ...unauthorised,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: path('/me'),
  tags: ['Customer auth'],
  summary: 'The signed-in customer',
  responses: {
    200: jsonContent(successBodySchema(z.object({ customer: customerSchema })), 'Current customer'),
    ...unauthorised,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'patch',
  path: path('/me'),
  tags: ['Customer auth'],
  summary: 'Update the signed-in customer’s details',
  description:
    'An email or phone number equal to the stored one is not a change and needs nothing. A NEW ' +
    'one needs `emailCode` / `phoneCode`: a one-time code from `POST /auth/otp/request` with ' +
    '`purpose: CONTACT_CHANGE`, sent to the new value. Without it 422 ' +
    'CONTACT_VERIFICATION_REQUIRED (`details.field` says which); a wrong code 400 OTP_INVALID; a ' +
    'value another account holds 409 (A-001). A new email spends the reset and confirmation ' +
    'links mailed to the old one, with the change; a new phone number saved while the email is ' +
    'unproven spends the reset links mailed to that email (A-246); an account closed while the ' +
    'change was being saved is not written to (404 NOT_FOUND) (A-212 class).',
  request: {
    body: { content: { 'application/json': { schema: customerProfileUpdateSchema } } },
  },
  responses: {
    200: jsonContent(successBodySchema(z.object({ customer: customerSchema })), 'Updated'),
    ...unauthorised,
    ...commonErrorResponses,
    404: jsonContent(errorBodySchema, 'NOT_FOUND: the account was closed meanwhile'),
    409: jsonContent(errorBodySchema, 'The email or phone number belongs to another account'),
    422: jsonContent(errorBodySchema, 'CONTACT_VERIFICATION_REQUIRED, VALIDATION_ERROR'),
  },
});

registry.registerPath({
  method: 'post',
  path: path('/change-password'),
  tags: ['Customer auth'],
  summary: 'Change the signed-in customer’s password',
  description:
    'Signs every other device out; this session keeps working. BC-76: an account without a ' +
    'password (`hasPassword: false`) sets its first one with `newPassword` alone; a ' +
    '`currentPassword` sent for it is ignored. An account with a password must give it: without ' +
    'one the answer is 401 INVALID_CREDENTIALS with `details.field: "currentPassword"`, as for a ' +
    'wrong one, and is not counted as a guess. A new password is written only over the one the ' +
    'change was decided from (none, or the one just proven): of two sent at once one lands and ' +
    'the other answers that 401. A-019: limited per account, and ' +
    'the current password is checked like a sign-in: a wrong one (401 INVALID_CREDENTIALS) counts ' +
    'in the same throttle of the account and this client, and after `LOGIN_MAX_ATTEMPTS` of them ' +
    'this client answers 429 SIGN_IN_COOLDOWN here and at the sign-in form until the cooldown ' +
    'ends - the session itself keeps working (A-020). A new password lifts every cooldown on the ' +
    'account. Unknown body keys: 422.',
  request: {
    body: { content: { 'application/json': { schema: customerChangePasswordSchema } } },
  },
  responses: {
    200: jsonContent(successBodySchema(z.object({ changed: z.literal(true) })), 'Changed'),
    ...unauthorised,
    ...commonErrorResponses,
    ...signInCooldown,
  },
});

registry.registerPath({
  method: 'post',
  path: path('/forgot-password'),
  tags: ['Customer auth'],
  summary: 'Email a link to choose a new password',
  description:
    'Always 200 `{ sent: true }`, whether or not an account uses the address. A-246: the link is ' +
    'mailed only to an email the account has proven, or to an account on which nothing is proven ' +
    'yet; an account whose phone number is proven while this email is not gets no mail (the same ' +
    'answer) - its holder signs in with a one-time code and sets a password there, or confirms ' +
    'the email first (`POST /auth/email/send-verification`, the link then opened while signed ' +
    'in). A-019: limited per client and address (trimmed, lower-cased); unknown body keys: 422.',
  request: {
    body: { content: { 'application/json': { schema: customerForgotPasswordSchema } } },
  },
  responses: {
    200: jsonContent(successBodySchema(z.object({ sent: z.literal(true) })), 'Accepted'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: path('/reset-password'),
  tags: ['Customer auth'],
  summary: 'Choose a new password with the emailed token',
  description:
    'Clears any sign-in cooldown on the account (A-020) and signs every session out. An unknown, ' +
    'used or expired token: 400 RESET_TOKEN_INVALID. The token is spent before it sets anything, ' +
    'so of two requests with one token at once one sets its password and the other answers that. ' +
    'A link mailed to an address the account has since left (an email change, a claim by a ' +
    'one-time code), or to an account closed since, answers the same 400 and sets nothing ' +
    '(A-212 class). A-246: the link proves the email it was mailed to. On an account on which ' +
    'nothing was proven, the email becomes proven, an unproven phone number is removed and a ' +
    'PENDING_VERIFICATION account becomes ACTIVE (a block stays); on one whose email is proven, ' +
    'the phone number stays as it is. A link whose account proved its phone number while the ' +
    'email was unproven answers the same 400 and sets nothing. A-019: limited per client and ' +
    'token; unknown body keys: 422.',
  request: { body: { content: { 'application/json': { schema: resetPasswordSchema } } } },
  responses: {
    200: jsonContent(successBodySchema(z.object({ reset: z.literal(true) })), 'Password reset'),
    400: jsonContent(errorBodySchema, 'RESET_TOKEN_INVALID'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: path('/email/verify'),
  tags: ['Customer auth'],
  summary: 'Confirm the email address with the emailed token',
  description:
    'An unknown, used or expired token: 400 VERIFY_TOKEN_INVALID; the token is spent once, with ' +
    'the confirmation, so it confirms once. It confirms the address only: a blocked account ' +
    'stays blocked (`status: BLOCKED` in the answer), and only a PENDING_VERIFICATION account ' +
    'becomes ACTIVE. A link mailed to an address the account has since left, or to an account ' +
    'closed since, answers the same 400 and changes nothing (A-212 class, A-063). A-246 sibling: ' +
    'on an account whose phone number is proven while this email is not, the link proves the ' +
    'email only for a signed-in session of that same account - a Bearer token, or the session ' +
    'cookie with its X-CSRF-Token echo (a cookie without the echo counts as signed out). Signed ' +
    'out, or signed in to another account, it answers 401 EMAIL_VERIFY_SIGN_IN_REQUIRED, sets ' +
    'nothing and leaves the link usable until it expires, so the owner can sign in and open it ' +
    'again. An account on which nothing else is proven confirms by the link alone. A-019: ' +
    'limited per client and token; unknown body keys: 422.',
  request: { body: { content: { 'application/json': { schema: emailVerifySchema } } } },
  responses: {
    200: jsonContent(successBodySchema(z.object({ customer: customerSchema })), 'Confirmed'),
    400: jsonContent(errorBodySchema, 'VERIFY_TOKEN_INVALID'),
    401: jsonContent(
      errorBodySchema,
      'EMAIL_VERIFY_SIGN_IN_REQUIRED: sign in to the account, then open the link again',
    ),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: path('/email/send-verification'),
  tags: ['Customer auth'],
  summary: 'Email the signed-in customer a link to confirm their address',
  description:
    'Without an email on the profile: 422 VALIDATION_ERROR. An already-verified address answers ' +
    '200 and sends nothing. A-019 class: limited per account (`AUTH_RATE_LIMIT_MAX` a ' +
    '`AUTH_RATE_LIMIT_WINDOW_MS`, 429 RATE_LIMITED), since each call mails an address nobody has ' +
    'to have proven. On an account whose phone number is proven, the link confirms only from ' +
    'that account\u2019s own signed-in session (`POST /auth/email/verify`, A-246 sibling). Cookie ' +
    'callers send X-CSRF-Token.',
  responses: {
    200: jsonContent(successBodySchema(z.object({ sent: z.literal(true) })), 'Sent'),
    ...unauthorised,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: path('/logout'),
  tags: ['Customer auth'],
  summary: 'Sign this device out',
  description:
    "Revokes this device's session (the refresh cookie's, else the access token's) and clears the " +
    'cw_cus_* cookies; 200 whether or not a session was found. Cookie callers send X-CSRF-Token.',
  responses: {
    200: jsonContent(successBodySchema(z.object({ loggedOut: z.literal(true) })), 'Signed out'),
    ...commonErrorResponses,
  },
});

/** BC-27: the shared `SessionDto`, as the customer's own list answers it. */
const deviceSessionSchema = registry.register(
  'CustomerDeviceSession',
  z.object({
    id: z.string().openapi({ description: 'The session (its refresh-token family)' }),
    familyId: z.string(),
    deviceLabel: z.string().nullable(),
    ip: z.string().nullable().openapi({ description: 'From the latest renewal' }),
    userAgent: z.string().nullable().openapi({ description: 'From the latest renewal' }),
    createdAt: z.string().openapi({ description: 'The sign-in' }),
    expiresAt: z.string().openapi({ description: 'When it ends unless it renews again' }),
    lastUsedAt: z
      .string()
      .nullable()
      .openapi({ description: 'The latest renewal; null until the session has renewed once' }),
    isCurrent: z.boolean().openapi({ description: 'The session this request is signed in with' }),
  }),
);

const ACCESS_TOKENS_OUTLIVE =
  'Ending a session revokes its refresh token at once, so it can never renew; an access token ' +
  'it already holds stays valid until it expires (CUSTOMER_ACCESS_TOKEN_TTL, 15 minutes by ' +
  'default): AUDIT A-061, Phase 7.';

registry.registerPath({
  method: 'get',
  path: path('/sessions'),
  tags: ['Customer auth'],
  summary: 'Where I am signed in',
  description:
    'BC-27: one entry per session (device); the one this request uses is `isCurrent`. Paginated ' +
    '(R5), newest renewal first unless `sort=createdAt` (the sign-in); expired sessions only ' +
    'with `includeExpired=true`. Personal: never cached.',
  security: [{ customerBearer: [] }],
  request: { query: customerSessionListQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(z.array(deviceSessionSchema)), 'Sessions (paginated)'),
    ...unauthorised,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'delete',
  path: path('/sessions/{id}'),
  tags: ['Customer auth'],
  summary: 'Sign one device out',
  description:
    'BC-27: somebody else\u2019s or an unknown session answers 404. Ending the session this ' +
    'request uses also clears its cookies, like a sign-out. Audited (SESSION_REVOKED). Cookie ' +
    `callers send X-CSRF-Token. ${ACCESS_TOKENS_OUTLIVE}`,
  security: [{ customerBearer: [] }],
  request: { params: idParamSchema },
  responses: {
    200: jsonContent(successBodySchema(z.object({ revoked: z.literal(true) })), 'Signed out'),
    404: jsonContent(errorBodySchema, 'NOT_FOUND'),
    ...unauthorised,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: path('/sessions/revoke-others'),
  tags: ['Customer auth'],
  summary: 'Sign out everywhere else',
  description:
    'BC-27: ends every session except the one this request uses, which stays signed in, and ' +
    'answers how many live sessions ended. Audited (SESSION_REVOKED). Cookie callers send ' +
    `X-CSRF-Token. ${ACCESS_TOKENS_OUTLIVE}`,
  security: [{ customerBearer: [] }],
  responses: {
    200: jsonContent(
      successBodySchema(z.object({ sessionsRevoked: z.number().int() })),
      'Other sessions ended',
    ),
    ...unauthorised,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: path('/me/close'),
  tags: ['Customer auth'],
  summary: 'Close my account',
  description:
    'BC-29: needs `confirm` (`CLOSE MY ACCOUNT`, any case) and re-authentication - the ' +
    '`password`, or a fresh one-time `code` requested with purpose `ACCOUNT_CLOSE` plus the ' +
    '`destination` `POST /auth/otp/request` answered (the account\u2019s own email or phone; ' +
    'codes are off in production while OTP_DRIVER=log: 404 CAPABILITY_OFF). A wrong password is ' +
    '401 INVALID_CREDENTIALS and counts in the sign-in throttle of the account and this client ' +
    '(429 SIGN_IN_COOLDOWN after `LOGIN_MAX_ATTEMPTS`, A-020); an account without a password ' +
    'must use a code (422). In one transaction: every session is revoked; the name, email, phone ' +
    'and password are erased and the account is CLOSED (the email and phone are free for a new ' +
    'account); addresses, wishlists, recently viewed and sign-in cooldowns are removed; carts and ' +
    'checkout sessions ' +
    'are unlinked and stripped of contact details; an audit row is written. Orders, their ' +
    'addresses and tax documents are kept as statutory records (GST), anonymised by the account ' +
    'they point to. The cookies are cleared and every token of the account stops working at ' +
    'once. The account closes once: a second request at the same moment answers 200 and writes ' +
    'nothing; an account blocked while the password or code was checked answers 403 ' +
    'ACCOUNT_DISABLED and nothing is erased (S1). Customer-group memberships and the reason ' +
    'staff gave for a block go too (A-232). ' +
    'Limited per account (AUTH_RATE_LIMIT_MAX per window). Cookie callers send X-CSRF-Token.',
  security: [{ customerBearer: [] }],
  request: { body: jsonContent(closeAccountSchema, 'Confirmation and re-authentication') },
  responses: {
    200: jsonContent(successBodySchema(z.object({ closed: z.literal(true) })), 'Closed'),
    400: jsonContent(errorBodySchema, 'OTP_INVALID'),
    ...unauthorised,
    403: jsonContent(errorBodySchema, 'ACCOUNT_DISABLED: blocked while the closure was checked'),
    ...commonErrorResponses,
    ...signInCooldown,
    422: jsonContent(errorBodySchema, 'VALIDATION_ERROR (confirmation, destination, no password)'),
  },
});

export const customerAuthRouter: Router = Router();

/*
 * A-019: a credential limiter keys on the canonical identifier the route acts on, so it runs AFTER
 * validation (strict schemas: a decoy field is a 422, never a fresh bucket). OTP verification also
 * counts per destination alone, whatever the client: a code has few guesses to protect. Password
 * sign-in does not (A-020): one bucket per account from every client would let anyone keep the
 * owner out of every browser; the sign-in throttle and its alarm take that place.
 */

customerAuthRouter.post(
  '/auth/register',
  validate({ body: customerRegisterSchema }),
  authRateLimit('customer-register', { identify: IDENTIFY.contact }),
  asyncHandler(customerAuthController.register),
);

customerAuthRouter.post(
  '/auth/login',
  validate({ body: customerLoginSchema }),
  authRateLimit('customer-login', { identify: IDENTIFY.identifier }),
  asyncHandler(customerAuthController.login),
);

customerAuthRouter.post(
  '/auth/otp/request',
  oneTimeCodes,
  validate({ body: otpRequestSchema }),
  authRateLimit('customer-otp', { identify: IDENTIFY.contact }),
  asyncHandler(customerAuthController.requestOtp),
);

customerAuthRouter.post(
  '/auth/otp/verify',
  oneTimeCodes,
  validate({ body: otpVerifySchema }),
  authRateLimit('customer-otp-verify', { identify: IDENTIFY.destination, identifierOnly: true }),
  asyncHandler(customerAuthController.verifyOtp),
);

customerAuthRouter.post(
  '/auth/refresh',
  authRateLimit('customer-refresh'),
  validate({ body: refreshSchema }),
  asyncHandler(customerAuthController.refresh),
);

customerAuthRouter.post(
  '/auth/logout',
  optionalAuth('CUSTOMER'),
  csrfProtection('CUSTOMER'),
  asyncHandler(customerAuthController.logout),
);

customerAuthRouter.post(
  '/auth/forgot-password',
  validate({ body: customerForgotPasswordSchema }),
  authRateLimit('customer-forgot', { identify: IDENTIFY.email }),
  asyncHandler(customerAuthController.forgotPassword),
);

customerAuthRouter.post(
  '/auth/reset-password',
  validate({ body: resetPasswordSchema }),
  authRateLimit('customer-reset', { identify: IDENTIFY.token }),
  asyncHandler(customerAuthController.resetPassword),
);

customerAuthRouter.post(
  '/auth/email/verify',
  validate({ body: emailVerifySchema }),
  authRateLimit('customer-verify-email', { identify: IDENTIFY.token }),
  // A-246 sibling: an account whose number is proven confirms only from its own session.
  optionalAuth('CUSTOMER'),
  asyncHandler(customerAuthController.verifyEmail),
);

customerAuthRouter.get(
  '/auth/me',
  authenticate('CUSTOMER'),
  asyncHandler(customerAuthController.me),
);

customerAuthRouter.patch(
  '/auth/me',
  ...guard,
  validate({ body: customerProfileUpdateSchema }),
  asyncHandler(customerAuthController.updateProfile),
);

customerAuthRouter.post(
  '/auth/change-password',
  ...guard,
  // A-019: a hijacked session must not be able to guess the current password.
  authRateLimit('customer-change-password', { keyBy: 'principal' }),
  validate({ body: customerChangePasswordSchema }),
  asyncHandler(customerAuthController.changePassword),
);

customerAuthRouter.post(
  '/auth/email/send-verification',
  ...guard,
  // A-019 class: each call mails the account's address, which nobody has to have proven yet.
  authRateLimit('customer-send-verification', { keyBy: 'principal' }),
  asyncHandler(customerAuthController.sendEmailVerification),
);

/* BC-27 - the customer's own sessions. */

customerAuthRouter.get(
  '/auth/sessions',
  authenticate('CUSTOMER'),
  validate({ query: customerSessionListQuerySchema }),
  asyncHandler(customerAuthController.listSessions),
);

customerAuthRouter.post(
  '/auth/sessions/revoke-others',
  ...guard,
  asyncHandler(customerAuthController.revokeOtherSessions),
);

customerAuthRouter.delete(
  '/auth/sessions/:id',
  ...guard,
  validate({ params: idParamSchema }),
  asyncHandler(customerAuthController.revokeSession),
);

/* BC-29 - close my account. */

customerAuthRouter.post(
  '/auth/me/close',
  ...guard,
  // A credential path: a hijacked session must not be able to guess the password here either.
  authRateLimit('customer-close-account', { keyBy: 'principal' }),
  validate({ body: closeAccountSchema }),
  asyncHandler(customerAuthController.closeAccount),
);
