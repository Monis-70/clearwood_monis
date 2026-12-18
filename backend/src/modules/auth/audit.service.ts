import type { Prisma } from '@prisma/client';
import type { Request } from 'express';

import type { AuditAction, AuditSeverity, AuthRealm, PrincipalType } from '@shared/enums';
import { isDangerousPermission } from '@shared/enums';
import type { AuditLogQuery } from '@shared/schemas/auth';
import type { AuditLogDto } from '@shared/types/auth';

import { logger } from '../../config/logger';
import { clip, COLUMN_SIZES, TEXT_MAX_BYTES } from '../../db/columnSizes';
import { auditLogRepository } from '../../repositories/auditLog.repository';
import type { PageResult } from '../../repositories/helpers';
import { AppError } from '../../utils/AppError';
import { jsonColumn } from '../../utils/jsonColumn';
import { requestContext, type RequestContext } from '../../utils/requestContext';

/**
 * Append-only trail.
 *
 * A-128 (S1): an admin write's row is written BY THE WRITE'S OWN TRANSACTION (`recordActionIn`,
 * `recordIn`), so the change and its row commit together or not at all: a row that cannot be
 * written rolls the write back, and a write that fails leaves no row. `record` and
 * `recordFromRequest` stay for rows that are no write's own (a sign-in attempt, a refusal, an
 * export): fire-and-forget, an audit failure there is logged and never breaks the request.
 *
 * What a row may hold (A-231): no secret, token, hash, password or one-time code, and no more
 * personal data than the admin's screens show (an email is masked, `maskRecipient`).
 */

export interface AuditEntry {
  action: AuditAction;
  entity: string;
  entityId?: string | null;
  /**
   * UX-76 (BC-64): the record's name as it is when the row is written (a product's name, an
   * order's number, a masked email), so the row stays readable once the record is deleted.
   */
  entityLabel?: string | null;
  severity?: AuditSeverity;
  meta?: Record<string, unknown> | null;
  changes?: AuditChanges | null;
  actorType?: PrincipalType;
  actorId?: string | null;
  actorName?: string | null;
  actorEmail?: string | null;
  realm?: AuthRealm | null;
  requestId?: string | null;
  ip?: string | null;
  userAgent?: string | null;
}

export interface AuditChanges {
  before: Record<string, unknown>;
  after: Record<string, unknown>;
}

/**
 * UX-45 - who moved a status, as the services name them (`ADMIN`, `CUSTOMER`, `SYSTEM`), with the
 * request it came from when there was one.
 */
export interface StatusActor {
  actorType?: string | null;
  actorId?: string | null;
  actorName?: string | null;
  actorEmail?: string | null;
  request?: RequestContext | null;
}

/** A write no person made (a job, a script, the seed, a test calling a service): a SYSTEM row. */
export const SYSTEM_ACTOR: StatusActor = Object.freeze({ actorType: 'SYSTEM' });

/**
 * A-128 - the signed-in staff member a request's writes are audited as, and the request itself
 * (its id, address and User-Agent), for the rows those writes' transactions store.
 */
export function staffActor(req: Request): StatusActor {
  return {
    actorType: req.auth?.principalType ?? null,
    actorId: req.auth?.principalId ?? null,
    actorName: req.auth?.displayName ?? null,
    actorEmail: req.auth?.email ?? null,
    request: requestContext(req),
  };
}

/** UX-45 - one status change of one record, as its audit row tells it. */
export interface StatusChange {
  entity: string;
  entityId: string;
  /** UX-76: the record's name or number when the change was made (its order number ...). */
  entityLabel?: string | null;
  from: string;
  to: string;
  actor: StatusActor;
  /** Other columns the change wrote beside the status, for `changesJson`. */
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  meta?: Record<string, unknown> | null;
  severity?: AuditSeverity;
}

/** The services' actor names as audit principals; anything else (a job, a courier) is SYSTEM. */
const STATUS_PRINCIPALS: Record<string, PrincipalType> = {
  ADMIN: 'ADMIN_USER',
  ADMIN_USER: 'ADMIN_USER',
  CUSTOMER: 'CUSTOMER',
};

const metaColumn = jsonColumn<Record<string, unknown>>(undefined, 'AuditLog.meta');
const changesColumn = jsonColumn<AuditChanges>(undefined, 'AuditLog.changesJson');

const DEFAULT_SEVERITY: Partial<Record<AuditAction, AuditSeverity>> = {
  DELETE: 'WARNING',
  LOGIN_FAILED: 'NOTICE',
  PERMISSION_DENIED: 'WARNING',
  TOKEN_REUSE_DETECTED: 'CRITICAL',
  ROLE_ASSIGNED: 'NOTICE',
  ROLE_REVOKED: 'NOTICE',
  PASSWORD_RESET: 'NOTICE',
  SESSION_REVOKED: 'NOTICE',
  EXPORT: 'NOTICE',
  SIGN_IN_THROTTLED: 'WARNING',
  SIGN_IN_ALARM: 'CRITICAL',
  SIGN_IN_THROTTLE_CLEARED: 'WARNING',
};

/**
 * Keys a row never records, whatever their value (A-231): a secret, a token, a hash, a password
 * or a one-time code.
 */
const NEVER_RECORDED = /password|secret|token|hash|otp/i;

/** Columns every write moves (when it was written, its optimistic-lock version): noise in a diff. */
const BOOKKEEPING = ['createdAt', 'updatedAt', 'version'] as const;

/** Shallow before/after diff — only the keys that actually changed reach `changesJson`. */
export function diff(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): AuditChanges | null {
  const changedBefore: Record<string, unknown> = {};
  const changedAfter: Record<string, unknown> = {};

  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (NEVER_RECORDED.test(key)) continue;
    if (JSON.stringify(before[key]) === JSON.stringify(after[key])) continue;

    changedBefore[key] = before[key] ?? null;
    changedAfter[key] = after[key] ?? null;
  }

  return Object.keys(changedAfter).length === 0
    ? null
    : { before: changedBefore, after: changedAfter };
}

/**
 * A-128 - an update's `changes`: the record as the write's transaction found it and as it left
 * it, the bookkeeping columns left out. Only the fields that changed are kept.
 */
export function recordChanges(before: object, after: object): AuditChanges | null {
  const strip = (row: object): Record<string, unknown> => {
    const copy: Record<string, unknown> = { ...(row as Record<string, unknown>) };
    for (const key of BOOKKEEPING) delete copy[key];
    return copy;
  };
  return diff(strip(before), strip(after));
}

/** The stored row for an entry: defaults, severity and the JSON columns applied. */
function toRow(entry: AuditEntry): Prisma.AuditLogUncheckedCreateInput {
  // A-023 - every field is clipped to its column: an overlong value must never cost the row.
  const size = COLUMN_SIZES.AuditLog;
  return {
    actorType: clip(entry.actorType ?? 'SYSTEM', size.actorType),
    actorId: clip(entry.actorId, size.actorId),
    actorName: clip(entry.actorName, size.actorName),
    actorEmail: clip(entry.actorEmail, size.actorEmail),
    realm: clip(entry.realm, size.realm),
    action: clip(entry.action, size.action),
    entity: clip(entry.entity, size.entity),
    entityId: clip(entry.entityId, size.entityId),
    entityLabel: clip(entry.entityLabel, size.entityLabel),
    severity: clip(entry.severity ?? DEFAULT_SEVERITY[entry.action] ?? 'INFO', size.severity),
    requestId: clip(entry.requestId, size.requestId),
    meta: fitMeta(metaColumn.serialize(entry.meta ?? null)),
    changesJson: changesColumn.serialize(entry.changes ?? null),
    ip: clip(entry.ip, size.ip),
    userAgent: clip(entry.userAgent, size.userAgent),
  };
}

/** `meta` is a TEXT column: one too large for it is stored as a note of its size instead. */
function fitMeta(json: string | null): string | null {
  if (json === null) return null;
  const bytes = Buffer.byteLength(json, 'utf8');
  return bytes <= TEXT_MAX_BYTES ? json : metaColumn.serialize({ truncated: true, bytes });
}

/** One action's row as `recordActionIn` writes it: the record, and who did it (UX-45, A-128). */
export type ActionEntry = Pick<
  AuditEntry,
  'action' | 'entity' | 'entityLabel' | 'severity' | 'meta' | 'changes'
> & {
  entityId: string | null;
  actor: StatusActor;
};

function actionRow(entry: ActionEntry): Prisma.AuditLogUncheckedCreateInput {
  const { actor } = entry;
  const principal = STATUS_PRINCIPALS[actor.actorType ?? ''] ?? 'SYSTEM';

  return toRow({
    action: entry.action,
    entity: entry.entity,
    entityId: entry.entityId,
    entityLabel: entry.entityLabel ?? null,
    ...(entry.severity ? { severity: entry.severity } : {}),
    actorType: principal,
    actorId: actor.actorId ?? null,
    actorName: actor.actorName ?? null,
    actorEmail: actor.actorEmail ?? null,
    realm: principal === 'ADMIN_USER' ? 'ADMIN' : principal === 'CUSTOMER' ? 'CUSTOMER' : null,
    requestId: actor.request?.requestId ?? null,
    ip: actor.request?.ip ?? null,
    userAgent: actor.request?.userAgent ?? null,
    changes: entry.changes ?? null,
    meta: entry.meta ?? null,
  });
}

/** Actor, realm, ip, user agent and traceId from the request; the entry's own values win. */
function fromRequest(req: Request, entry: AuditEntry): AuditEntry {
  const auth = req.auth;
  const context = requestContext(req);

  return {
    actorType: auth?.principalType ?? entry.actorType ?? 'SYSTEM',
    actorId: auth?.principalId ?? entry.actorId ?? null,
    actorName: auth?.displayName ?? entry.actorName ?? null,
    actorEmail: auth?.email ?? entry.actorEmail ?? null,
    realm: auth?.realm ?? entry.realm ?? null,
    requestId: context.requestId,
    ip: context.ip,
    userAgent: context.userAgent,
    ...entry,
  };
}

export const auditService = {
  diff,
  recordChanges,

  async record(entry: AuditEntry): Promise<void> {
    try {
      await auditLogRepository.create(toRow(entry));
    } catch (error) {
      // A-023 - alerting keys on this exact message; the request id finds the request it lost.
      logger.error(
        {
          err: error,
          requestId: entry.requestId ?? null,
          entry: { action: entry.action, entity: entry.entity, entityId: entry.entityId ?? null },
        },
        'audit write failed',
      );
    }
  },

  /** Fills actor, realm, ip, user agent and traceId from the request. */
  async recordFromRequest(req: Request, entry: AuditEntry): Promise<void> {
    await this.record(fromRequest(req, entry));
  },

  /**
   * An admin money action that calls Razorpay, audited whatever its outcome (Phase 3): one that
   * reached Razorpay and then failed, or ended unknown, may have moved money, so its row must say
   * who tried and what came back. Success records `metaOf(result)`; a failure records
   * `outcome: 'FAILED'` with the error's status and code, and is rethrown unchanged.
   *
   * A-128 (S1) - no provider call shares a transaction, so the attempt's own row (`outcome:
   * 'STARTED'`) is written and awaited BEFORE the work starts: an attempt whose row cannot be
   * written never starts (the error goes on to the caller), and whatever it then changes has a row
   * naming who started it, even when the process dies before its outcome row.
   */
  async attempt<T>(
    req: Request,
    entry: AuditEntry,
    work: () => Promise<T>,
    metaOf: (result: T) => Record<string, unknown>,
  ): Promise<T> {
    await auditLogRepository.create(
      this.rowFromRequest(req, { ...entry, meta: { ...entry.meta, outcome: 'STARTED' } }),
    );

    let result: T;
    try {
      result = await work();
    } catch (error) {
      await this.recordFromRequest(req, {
        ...entry,
        meta: {
          ...entry.meta,
          outcome: 'FAILED',
          error:
            error instanceof AppError
              ? { status: error.statusCode, code: error.code }
              : { status: 500, code: 'INTERNAL_SERVER_ERROR' },
        },
      });
      throw error;
    }
    await this.recordFromRequest(req, { ...entry, meta: { ...entry.meta, ...metaOf(result) } });
    return result;
  },

  /**
   * The row `recordFromRequest` would write, for a write that must commit WITH its audit row in one
   * transaction (BC-29); the caller's transaction stores it.
   */
  rowFromRequest(req: Request, entry: AuditEntry): Prisma.AuditLogUncheckedCreateInput {
    return toRow(fromRequest(req, entry));
  },

  /** The row `record` would write, for a write outside a request (a job, the system) - S1. */
  row(entry: AuditEntry): Prisma.AuditLogUncheckedCreateInput {
    return toRow(entry);
  },

  /**
   * UX-45 - a status change's audit row, written by the change's own transaction (S1): it commits
   * with the status and its history row or not at all, so a record's History lists every move its
   * timeline shows. A change no person made (the checkout, a job, a courier) is SYSTEM.
   */
  async recordStatusChangeIn(tx: Prisma.TransactionClient, change: StatusChange): Promise<void> {
    await this.recordActionIn(tx, {
      action: 'UPDATE',
      entity: change.entity,
      entityId: change.entityId,
      ...(change.entityLabel !== undefined ? { entityLabel: change.entityLabel } : {}),
      actor: change.actor,
      ...(change.severity ? { severity: change.severity } : {}),
      changes: {
        before: { status: change.from, ...change.before },
        after: { status: change.to, ...change.after },
      },
      meta: { from: change.from, to: change.to, ...change.meta },
    });
  },

  /**
   * A staff or system action's audit row, written by the action's own transaction (S1, A-128), its
   * actor named as the services name it (UX-45): a return raised (A-047), a product edited. The
   * row commits with the write or not at all. `entityId` is null only for a write about no one
   * record (a whole setting group).
   */
  async recordActionIn(tx: Prisma.TransactionClient, entry: ActionEntry): Promise<void> {
    await auditLogRepository.create(actionRow(entry), tx);
  },

  /**
   * A-128 - the row of a staff action that writes nothing in the database itself (a presigned
   * upload URL handed out), written and awaited BEFORE the action: an action whose row cannot be
   * written does not happen (the error goes on to the caller, never swallowed).
   */
  async recordActionBefore(entry: ActionEntry): Promise<void> {
    await auditLogRepository.create(actionRow(entry));
  },

  /**
   * A-128 - the row `recordFromRequest` would write, written by the write's own transaction (S1),
   * for a service that holds the request (sign-in, accounts and roles).
   */
  async recordIn(tx: Prisma.TransactionClient, req: Request, entry: AuditEntry): Promise<void> {
    await auditLogRepository.create(this.rowFromRequest(req, entry), tx);
  },

  severityForPermission(code: string): AuditSeverity {
    return isDangerousPermission(code) ? 'CRITICAL' : 'WARNING';
  },

  async list(query: AuditLogQuery): Promise<PageResult<AuditLogDto>> {
    const page = await auditLogRepository.list(query);

    return {
      ...page,
      items: page.items.map((row) => ({
        id: row.id,
        actorType: row.actorType as PrincipalType,
        actorId: row.actorId,
        actorName: row.actorName,
        actorEmail: row.actorEmail,
        realm: row.realm as AuthRealm | null,
        action: row.action as AuditAction,
        entity: row.entity,
        entityId: row.entityId,
        entityLabel: row.entityLabel,
        severity: row.severity as AuditSeverity,
        requestId: row.requestId,
        ip: row.ip,
        userAgent: row.userAgent,
        meta: metaColumn.parseOrNull(row.meta),
        changes: changesColumn.parseOrNull(row.changesJson),
        createdAt: row.createdAt.toISOString(),
      })),
    };
  },
};
