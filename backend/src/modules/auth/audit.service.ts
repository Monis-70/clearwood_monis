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
 * Append-only trail. Writes are fire-and-forget: an audit failure is logged but must never break
 * the request that triggered it.
 */

export interface AuditEntry {
  action: AuditAction;
  entity: string;
  entityId?: string | null;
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

/** UX-45 - one status change of one record, as its audit row tells it. */
export interface StatusChange {
  entity: string;
  entityId: string;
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

/** Shallow before/after diff — only the keys that actually changed reach `changesJson`. */
export function diff(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): AuditChanges | null {
  const changedBefore: Record<string, unknown> = {};
  const changedAfter: Record<string, unknown> = {};

  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (key.toLowerCase().includes('password') || key.toLowerCase().includes('secret')) continue;
    if (JSON.stringify(before[key]) === JSON.stringify(after[key])) continue;

    changedBefore[key] = before[key] ?? null;
    changedAfter[key] = after[key] ?? null;
  }

  return Object.keys(changedAfter).length === 0
    ? null
    : { before: changedBefore, after: changedAfter };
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
   */
  async attempt<T>(
    req: Request,
    entry: AuditEntry,
    work: () => Promise<T>,
    metaOf: (result: T) => Record<string, unknown>,
  ): Promise<T> {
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
   * A staff or system action's audit row, written by the action's own transaction (S1), its actor
   * named as the services name it (UX-45): a return raised (A-047), its pickup changed.
   */
  async recordActionIn(
    tx: Prisma.TransactionClient,
    entry: Pick<AuditEntry, 'action' | 'entity' | 'severity' | 'meta' | 'changes'> & {
      entityId: string;
      actor: StatusActor;
    },
  ): Promise<void> {
    const { actor } = entry;
    const principal = STATUS_PRINCIPALS[actor.actorType ?? ''] ?? 'SYSTEM';

    await auditLogRepository.create(
      toRow({
        action: entry.action,
        entity: entry.entity,
        entityId: entry.entityId,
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
      }),
      tx,
    );
  },

  /**
   * Wraps a write so Prompt 5's CRUD services get an audit row for free:
   * `withAudit(req, { action: 'UPDATE', entity: 'Category' }, before, () => repo.update(...))`.
   */
  async withAudit<T extends Record<string, unknown>>(
    req: Request,
    entry: Omit<AuditEntry, 'changes'>,
    before: Record<string, unknown>,
    write: () => Promise<T>,
  ): Promise<T> {
    const after = await write();

    void this.recordFromRequest(req, {
      ...entry,
      entityId: entry.entityId ?? (after.id as string | undefined) ?? null,
      changes: diff(before, after),
    });

    return after;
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
