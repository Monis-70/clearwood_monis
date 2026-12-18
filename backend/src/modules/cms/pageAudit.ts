import type { Prisma } from '@prisma/client';
import type { Request } from 'express';

import { auditLogRepository } from '../../repositories/auditLog.repository';
import { auditService, type AuditEntry } from '../auth/audit.service';

/**
 * Who is writing a page, and the audit row their write commits with (S1, BC-29).
 *
 * A request builds `audit` from itself (`auditService.rowFromRequest`); a caller with no request
 * (the scheduled activation, a script, a test) leaves it out and the row is the SYSTEM's.
 */
export interface Actor {
  actorId: string | null;
  actorName: string | null;
  audit?: (entry: AuditEntry) => Prisma.AuditLogUncheckedCreateInput;
}

export const SYSTEM_ACTOR: Actor = { actorId: null, actorName: null };

/** The writer of a CMS write a request makes, its audit row built from that request. */
export function actorFromRequest(req: Request): Actor {
  return {
    actorId: req.auth?.principalId ?? null,
    actorName: req.auth?.displayName ?? null,
    audit: (entry) => auditService.rowFromRequest(req, entry),
  };
}

/** The audit row for a page write, stored by the caller in the write's own transaction. */
export function auditRowFor(actor: Actor, entry: AuditEntry): Prisma.AuditLogUncheckedCreateInput {
  if (actor.audit) return actor.audit(entry);
  return auditService.row({
    actorType: 'SYSTEM',
    actorId: actor.actorId,
    actorName: actor.actorName,
    ...entry,
  });
}

/**
 * S1 (class 3 of the Part G sweep) - the audit row of an edit that can switch a CMS record on or
 * off or publish it (a banner, a bar, a FAQ, a help article, a menu item), stored in the edit's
 * own transaction: no row, no edit. It names the record, the fields written and, when the status
 * moved, from what to what.
 */
export async function auditStatusEdit(
  tx: Prisma.TransactionClient,
  actor: Actor,
  edit: {
    entity: string;
    entityId: string;
    name: string;
    fields: string[];
    status: { key: string; before: unknown; after: unknown };
  },
): Promise<void> {
  const { key, before, after } = edit.status;
  const moved = after !== undefined && after !== before;
  await auditLogRepository.create(
    auditRowFor(actor, {
      action: 'UPDATE',
      entity: edit.entity,
      entityId: edit.entityId,
      severity: 'NOTICE',
      meta: { name: edit.name, fields: edit.fields },
      ...(moved ? { changes: { before: { [key]: before }, after: { [key]: after } } } : {}),
    }),
    tx,
  );
}
