import { createHash } from 'node:crypto';

import type { Prisma } from '@prisma/client';
import type { Request } from 'express';

import type { AuthRealm, PrincipalType } from '@shared/enums';
import type { SignInThrottleListQuery } from '@shared/schemas/auth';
import type { SignInThrottleDto } from '@shared/types/auth';
import type { PaymentAttentionSignInDto } from '@shared/types/order';

import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { clip } from '../../db/columnSizes';
import { clientKey } from '../../middleware/rateLimitKeys';
import { adminUserRepository } from '../../repositories/adminUser.repository';
import { customerRepository } from '../../repositories/customer.repository';
import type { CappedRows, PageResult } from '../../repositories/helpers';
import {
  alarmRealm,
  signInThrottleRepository,
  type ThrottleKey,
  type ThrottleRules,
} from '../../repositories/signInThrottle.repository';
import { AppError } from '../../utils/AppError';
import { clock } from '../../utils/clock';
import { requestContext } from '../../utils/requestContext';
import { maskRecipient } from '../notifications/maskRecipient';

import { auditService } from './audit.service';
import { auditedIdentifier } from './signInIdentifier';

/**
 * AUDIT A-020, lead decision D5 - sign-in throttling that can never lock the real owner out.
 *
 * A failed sign-in never ends or refuses a session, and never locks an account: it slows down the
 * ONE client it came from (the canonical limiter key - an IPv4 address, or an IPv6 /64) on that
 * account. Every password or one-time-code check is claimed here first (`claim`): counted, by one
 * statement, before it is made, and refused with 429 SIGN_IN_COOLDOWN while that client is cooling
 * down. The rules are the repository's and the environment's (LOGIN_*); a success forgets the
 * client (`succeeded`), a new password forgets every client of the account (`forgetAccount`), and a
 * super admin or the operator clears the account, its many-clients alarm included (`clearAccount`).
 *
 * An identifier no account has is throttled under a digest of it, exactly like a real account, so
 * the cooldown never tells whether an account exists (A-060). That holds only while the account
 * lookup and the claim see the same identifier: callers normalise it once (`signInIdentifier`, or
 * the route's `emailSchema`) and pass that value to both, and nothing here normalises it again
 * (V1).
 */

/** From this level up a cooldown is audited and logged at error level (D5). */
export const ALERT_LEVEL = 3;

/** The most alarms the attention queue lists at once. */
const ATTENTION_MAX = 100;

const CLIENT_LABEL_MAX = 64;

const PRINCIPAL: Record<AuthRealm, PrincipalType> = { ADMIN: 'ADMIN_USER', CUSTOMER: 'CUSTOMER' };
const ENTITY: Record<AuthRealm, string> = { ADMIN: 'AdminUser', CUSTOMER: 'Customer' };

/** Who is signing in: the account when one has the identifier, and the identifier. */
export interface SignInSubject {
  realm: AuthRealm;
  accountId: string | null;
  /** Normalised once by the caller: the very value the account was looked up by (V1). */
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
  return `~${sha256(`${subject.realm}:${subject.identifier}`).slice(0, 48)}`;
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

/**
 * D5: no account-wide lock - instead, an account that fails from more than LOGIN_ALARM_CLIENTS
 * clients within LOGIN_ALARM_WINDOW_MINUTES sounds an alarm: an audit row, an error-level log and
 * an attention entry. Once per window: the repository's predicated UPDATE lets one caller sound it.
 */
async function soundIfManyClients(req: Request, attempt: SignInAttempt): Promise<void> {
  const { realm, accountId, at } = attempt;
  if (!accountId) return;
  if (await signInThrottleRepository.alarmQuiet(realm, accountId, at)) return;

  const windowMs = env.LOGIN_ALARM_WINDOW_MINUTES * 60_000;
  const since = new Date(at.getTime() - windowMs);
  const clients = await signInThrottleRepository.failingClients(realm, accountId, since);
  if (clients <= env.LOGIN_ALARM_CLIENTS) return;

  const quietUntil = new Date(at.getTime() + windowMs);
  if (!(await signInThrottleRepository.soundAlarm(realm, accountId, clients, at, quietUntil))) {
    return;
  }

  const context = requestContext(req);
  const facts = {
    clients,
    threshold: env.LOGIN_ALARM_CLIENTS,
    windowMinutes: env.LOGIN_ALARM_WINDOW_MINUTES,
    client: attempt.clientLabel,
  };
  logger.error(
    { realm, accountId, ...facts, requestId: context.requestId },
    'sign-in alarm: failures from many clients',
  );
  void auditService.record({
    action: 'SIGN_IN_ALARM',
    entity: ENTITY[realm],
    entityId: accountId,
    actorType: 'SYSTEM',
    realm,
    requestId: context.requestId,
    ip: context.ip,
    userAgent: context.userAgent,
    meta: facts,
  });
}

/** Clears the account (its alarm too), and says which clients were cooling or counting. */
async function clearWithClients(
  realm: AuthRealm,
  accountId: string,
  alongside?: (
    tx: Prisma.TransactionClient,
    cleared: { cleared: number; clients: { clients: string[]; moreClients: number } },
  ) => Promise<void>,
): Promise<{ cleared: number; clients: { clients: string[]; moreClients: number } }> {
  const listed = await signInThrottleRepository.listForAccount(realm, accountId, {
    page: 1,
    limit: 100,
    order: 'desc',
  });
  const clients = {
    clients: listed.items.map((row) => row.clientLabel),
    moreClients: Math.max(0, listed.total - listed.items.length),
  };
  const cleared = await signInThrottleRepository.clearAccount(
    realm,
    accountId,
    alongside ? (tx, count) => alongside(tx, { cleared: count, clients }) : undefined,
  );
  return { cleared, clients };
}

function alarmReason(name: string, clients: number): string {
  return (
    `Failed sign-ins to ${name} came from ${clients} different browsers or networks within ` +
    `${env.LOGIN_ALARM_WINDOW_MINUTES} minutes. Nobody is locked out: each of them is slowed down ` +
    'on its own. If the owner did not do this, someone may be guessing the password: ask the ' +
    'owner to choose a new one, and see the audit log (SIGN_IN_ALARM) for where it came from. ' +
    `Listed for ${env.LOGIN_THROTTLE_DECAY_HOURS} hours, or until a super admin clears the ` +
    "account's sign-in blocks."
  );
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
   * The attempt failed (it is already counted). Failures from many clients sound the account's
   * alarm; a cooldown it started from level 3 up is the sign of someone persisting on one client:
   * an audit row and an error-level log.
   */
  async failed(req: Request, attempt: SignInAttempt): Promise<void> {
    await soundIfManyClients(req, attempt);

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
    // A-342 (A-231): as LOGIN_FAILED does - an address typed is kept masked (a phone number is
    // not kept here), and nothing of what is neither an address nor a number.
    const typed = auditedIdentifier(attempt.identifier);
    void auditService.record({
      action: 'SIGN_IN_THROTTLED',
      entity: ENTITY[attempt.realm],
      entityId: attempt.accountId,
      actorType: PRINCIPAL[attempt.realm],
      actorEmail: typed.actorEmail,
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
        ...typed.meta,
      },
    });
  },

  /** The attempt succeeded: its client starts afresh on the account. */
  async succeeded(attempt: SignInAttempt): Promise<void> {
    await signInThrottleRepository.forget(attempt.key);
  },

  /**
   * A new password: every count on the account was about the old one, so every client starts
   * afresh. An alarm stays listed for staff. A-361 (S2): in the transaction that sets the
   * password, so an answer that says it failed means the old password stands.
   */
  async forgetAccount(
    tx: Prisma.TransactionClient,
    realm: AuthRealm,
    accountId: string,
  ): Promise<void> {
    await signInThrottleRepository.forgetClients(realm, accountId, tx);
  },

  /** A person clears the account (a super admin, the operator): every client, and its alarm. */
  clearAccount(realm: AuthRealm, accountId: string): Promise<number> {
    return signInThrottleRepository.clearAccount(realm, accountId);
  },

  /**
   * ADM-45: a super admin clears an account's sign-in throttles - every browser or network, and
   * its many-clients alarm - and the audit trail says who, and which clients.
   */
  async clearByStaff(req: Request, realm: AuthRealm, accountId: string): Promise<number> {
    // UX-76: the account by its masked email (or phone), as the audit log shows people.
    const account =
      realm === 'ADMIN'
        ? await adminUserRepository.findById(accountId)
        : await customerRepository.findById(accountId);
    const named = account?.email ?? account?.phone ?? null;

    // A-128: the clear and its audit row commit together.
    const { cleared } = await clearWithClients(realm, accountId, (tx, result) =>
      auditService.recordIn(tx, req, {
        action: 'SIGN_IN_THROTTLE_CLEARED',
        entity: ENTITY[realm],
        entityId: accountId,
        entityLabel: named ? maskRecipient(named) : null,
        meta: { cleared: result.cleared, ...result.clients },
      }),
    );
    return cleared;
  },

  /**
   * `npm run auth:clear-lock` (D5): when no admin can sign in to clear it, the operator clears an
   * account found by its email (either realm) or phone (a customer). Audited: actor SYSTEM, the
   * operator's OS user in the meta. Null when no such account exists.
   */
  async clearForOperator(input: {
    realm: AuthRealm;
    email?: string;
    phone?: string;
    operator: string;
  }): Promise<{ accountId: string; cleared: number } | null> {
    const account =
      input.realm === 'ADMIN'
        ? input.email
          ? await adminUserRepository.findByEmail(input.email)
          : null
        : input.email
          ? await customerRepository.findByEmail(input.email)
          : input.phone
            ? await customerRepository.findByPhone(input.phone)
            : null;
    if (!account) return null;

    const { cleared, clients } = await clearWithClients(input.realm, account.id);
    await auditService.record({
      action: 'SIGN_IN_THROTTLE_CLEARED',
      entity: ENTITY[input.realm],
      entityId: account.id,
      actorType: 'SYSTEM',
      realm: input.realm,
      meta: { cleared, ...clients, operator: input.operator, via: 'npm run auth:clear-lock' },
    });
    return { accountId: account.id, cleared };
  },

  /** ADM-45: the account's sign-in throttles, one per browser or network (R5). */
  async list(
    realm: AuthRealm,
    accountId: string,
    query: SignInThrottleListQuery,
  ): Promise<PageResult<SignInThrottleDto>> {
    const now = clock.now().getTime();
    const page = await signInThrottleRepository.listForAccount(realm, accountId, query);
    return {
      ...page,
      items: page.items.map((row) => ({
        id: row.id,
        client: row.clientLabel,
        failures: row.failures,
        level: row.level,
        cooldownUntil:
          row.cooldownUntil && row.cooldownUntil.getTime() > now
            ? row.cooldownUntil.toISOString()
            : null,
        lastFailureAt: row.lastFailureAt?.toISOString() ?? null,
      })),
    };
  },

  /** When the latest cooldown running on any client of the account ends; null when none runs. */
  latestCooldownEnd(realm: AuthRealm, accountId: string): Promise<Date | null> {
    return signInThrottleRepository.latestCooldownEnd(realm, accountId, clock.now());
  },

  /**
   * SIGN_IN_MANY_CLIENTS entries of the attention queue: alarms of accounts in `realms` (those the
   * viewer may read) sounded within LOGIN_THROTTLE_DECAY_HOURS, the latest ATTENTION_MAX, and how
   * many there are in all (A-318's class).
   */
  async attention(realms: readonly AuthRealm[]): Promise<CappedRows<PaymentAttentionSignInDto>> {
    if (realms.length === 0) return { rows: [], total: 0 };
    const since = new Date(clock.now().getTime() - env.LOGIN_THROTTLE_DECAY_HOURS * 3_600_000);
    const { rows: alarms, total } = await signInThrottleRepository.alarmsSince(
      realms,
      since,
      ATTENTION_MAX,
    );

    const names = new Map<string, string | null>();
    for (const realm of realms) {
      const ids = alarms
        .filter((alarm) => alarm.realm === alarmRealm(realm))
        .map((alarm) => alarm.accountKey);
      for (const [id, name] of await signInThrottleRepository.accountNames(realm, ids)) {
        names.set(`${realm}:${id}`, name);
      }
    }

    const rows = alarms.map((alarm) => {
      const realm: AuthRealm = alarm.realm === alarmRealm('ADMIN') ? 'ADMIN' : 'CUSTOMER';
      const account = names.get(`${realm}:${alarm.accountKey}`) ?? null;
      const name =
        account ?? `the ${realm === 'ADMIN' ? 'admin' : 'customer'} account ${alarm.accountKey}`;
      return {
        kind: 'SIGN_IN_MANY_CLIENTS' as const,
        orderId: null,
        orderNumber: null,
        reason: alarmReason(name, alarm.failures),
        canRetry: false,
        realm,
        accountId: alarm.accountKey,
        account,
        clients: alarm.failures,
        raisedAt: (alarm.lastFailureAt ?? since).toISOString(),
      };
    });
    return { rows, total };
  },
};
