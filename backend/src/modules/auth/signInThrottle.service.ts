import { createHash } from 'node:crypto';

import type { Request } from 'express';

import type { AuthRealm, PrincipalType } from '@shared/enums';

import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { clip } from '../../db/columnSizes';
import { canonicalIdentifier, clientKey } from '../../middleware/rateLimitKeys';
import {
  signInThrottleRepository,
  type ThrottleKey,
  type ThrottleRules,
} from '../../repositories/signInThrottle.repository';
import { AppError } from '../../utils/AppError';
import { clock } from '../../utils/clock';
import { requestContext } from '../../utils/requestContext';

import { auditService } from './audit.service';

/**
 * AUDIT A-020, lead decision D5 - sign-in throttling that can never lock the real owner out.
 *
 * A failed sign-in never ends or refuses a session, and never locks an account: it slows down the
 * ONE client it came from (the canonical limiter key - an IPv4 address, or an IPv6 /64) on that
 * account. Every password or one-time-code check is claimed here first (`claim`): counted, by one
 * statement, before it is made, and refused with 429 SIGN_IN_COOLDOWN while that client is cooling
 * down. The rules are the repository's and the environment's (LOGIN_*); a success forgets the
 * client (`succeeded`), a new password forgets the account (`clearAccount`).
 *
 * An identifier no account has is throttled under a digest of it, exactly like a real account, so
 * the cooldown never tells whether an account exists (A-060).
 */

/** From this level up a cooldown is audited and logged at error level (D5). */
export const ALERT_LEVEL = 3;

const CLIENT_LABEL_MAX = 64;

const PRINCIPAL: Record<AuthRealm, PrincipalType> = { ADMIN: 'ADMIN_USER', CUSTOMER: 'CUSTOMER' };
const ENTITY: Record<AuthRealm, string> = { ADMIN: 'AdminUser', CUSTOMER: 'Customer' };

/** Who is signing in: the account when one has the identifier, and what was typed. */
export interface SignInSubject {
  realm: AuthRealm;
  accountId: string | null;
  identifier: string;
}

/** A claimed attempt: what `failed` and `succeeded` need to finish it. */
export interface SignInAttempt extends SignInSubject {
  key: ThrottleKey;
  clientLabel: string;
  at: Date;
  /** The cooldown this attempt started (it was the LOGIN_MAX_ATTEMPTS-th failure), if it did. */
  startedCooldown: { level: number; until: Date } | null;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** The client a request comes from, as the throttle keeps it: a digest, and words for staff. */
export function throttleClient(ip: string | undefined): { hash: string; label: string } {
  const key = clientKey(ip);
  return { hash: sha256(key), label: clip(key, CLIENT_LABEL_MAX) };
}

/** The account's id, or "~" and a digest of the identifier when no account has it. */
function accountKeyOf(subject: SignInSubject): string {
  if (subject.accountId) return subject.accountId;
  const identifier = canonicalIdentifier(subject.identifier) ?? subject.identifier;
  return `~${sha256(`${subject.realm}:${identifier}`).slice(0, 48)}`;
}

function rules(): ThrottleRules {
  return {
    maxFailures: env.LOGIN_MAX_ATTEMPTS,
    baseMs: env.LOGIN_COOLDOWN_SECONDS * 1000,
    capMs: env.LOGIN_LOCK_MINUTES * 60_000,
    decayMs: env.LOGIN_THROTTLE_DECAY_HOURS * 3_600_000,
  };
}

function inWords(seconds: number): string {
  if (seconds < 60) return `${seconds} second${seconds === 1 ? '' : 's'}`;
  const minutes = Math.ceil(seconds / 60);
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

/** 429 SIGN_IN_COOLDOWN: when to try again, in `Retry-After` and in `details`. */
export function cooldownError(until: Date, now: Date): AppError {
  const retryAfterSeconds = Math.max(1, Math.ceil((until.getTime() - now.getTime()) / 1000));
  return new AppError(
    429,
    'SIGN_IN_COOLDOWN',
    `Too many attempts from this device - try again in ${inWords(retryAfterSeconds)}`,
    { retryAfterSeconds, until: until.toISOString() },
  ).retryAfter(retryAfterSeconds);
}

export const signInThrottleService = {
  /**
   * Counts this attempt before anything is checked, or refuses it (429 SIGN_IN_COOLDOWN) while its
   * client cools down on the account - whether or not the account exists.
   */
  async claim(req: Pick<Request, 'ip'>, subject: SignInSubject): Promise<SignInAttempt> {
    const now = clock.now();
    const client = throttleClient(req.ip);
    const key: ThrottleKey = {
      realm: subject.realm,
      accountKey: accountKeyOf(subject),
      clientHash: client.hash,
    };

    const { admitted, state } = await signInThrottleRepository.claim(
      key,
      client.label,
      now,
      rules(),
    );
    if (!admitted) throw cooldownError(state.cooldownUntil ?? now, now);

    const started =
      state.cooldownUntil && state.cooldownUntil.getTime() > now.getTime()
        ? { level: state.level, until: state.cooldownUntil }
        : null;
    return { ...subject, key, clientLabel: client.label, at: now, startedCooldown: started };
  },

  /**
   * The attempt failed (it is already counted). A cooldown it started from level 3 up is the sign
   * of someone persisting: an audit row and an error-level log.
   */
  async failed(req: Request, attempt: SignInAttempt): Promise<void> {
    const cooldown = attempt.startedCooldown;
    if (!cooldown || cooldown.level < ALERT_LEVEL) return;

    const context = requestContext(req);
    const seconds = Math.round((cooldown.until.getTime() - attempt.at.getTime()) / 1000);
    logger.error(
      {
        realm: attempt.realm,
        accountId: attempt.accountId,
        client: attempt.clientLabel,
        level: cooldown.level,
        cooldownSeconds: seconds,
        until: cooldown.until.toISOString(),
        requestId: context.requestId,
      },
      'sign-in throttled',
    );
    void auditService.record({
      action: 'SIGN_IN_THROTTLED',
      entity: ENTITY[attempt.realm],
      entityId: attempt.accountId,
      actorType: PRINCIPAL[attempt.realm],
      // As LOGIN_FAILED does: the address that was typed (a phone number is not kept here).
      actorEmail: attempt.identifier.includes('@') ? attempt.identifier : null,
      realm: attempt.realm,
      requestId: context.requestId,
      ip: context.ip,
      userAgent: context.userAgent,
      meta: {
        client: attempt.clientLabel,
        level: cooldown.level,
        cooldownSeconds: seconds,
        until: cooldown.until.toISOString(),
        knownAccount: attempt.accountId !== null,
      },
    });
  },

  /** The attempt succeeded: its client starts afresh on the account. */
  async succeeded(attempt: SignInAttempt): Promise<void> {
    await signInThrottleRepository.forget(attempt.key);
  },

  /** A new password (or a person clearing it): every client starts afresh on the account. */
  clearAccount(realm: AuthRealm, accountId: string): Promise<number> {
    return signInThrottleRepository.clearAccount(realm, accountId);
  },
};
