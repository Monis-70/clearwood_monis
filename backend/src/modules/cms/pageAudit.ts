import type { Prisma } from '@prisma/client';
import type { Request } from 'express';

import { auditLogRepository } from '../../repositories/auditLog.repository';
import { auditService, type AuditChanges, type AuditEntry } from '../auth/audit.service';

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
 * A-128 (S1) - a CMS write's audit row, stored by the write's own transaction: a row that cannot
 * be written rolls the write back, and a write that fails leaves no row. The entry names the
 * record (`entityLabel`, UX-76: its name or title as the write leaves it).
 */
export async function auditIn(
  tx: Prisma.TransactionClient,
  actor: Actor,
  entry: AuditEntry,
): Promise<void> {
  await auditLogRepository.create(auditRowFor(actor, entry), tx);
}

/**
 * A-128 - what an edit changed: the record as its transaction found it and as it left it, the
 * bookkeeping left out (`recordChanges`) and the columns in `leaveOut` too: the counters shoppers
 * move (a vote counted beside an edit is not the editor's change) and what is rendered from
 * another column. Null when nothing else moved.
 */
export function editChanges(
  before: object,
  after: object,
  leaveOut: readonly string[] = [],
): AuditChanges | null {
  const strip = (row: object): Record<string, unknown> => {
    const copy: Record<string, unknown> = { ...(row as Record<string, unknown>) };
    for (const key of leaveOut) delete copy[key];
    return copy;
  };
  return auditService.recordChanges(strip(before), strip(after));
}

/**
 * A-128 - a reorder's rows, in the reorder's transaction: one per record it moved, named, with its
 * position before and after (as the catalog's reorders write theirs). A record the reorder did not
 * find, or left where it was, has none.
 */
export async function auditReorder(
  tx: Prisma.TransactionClient,
  actor: Actor,
  entity: string,
  before: readonly { id: string; position: number; label: string }[],
  order: readonly { id: string; position: number }[],
  meta: Record<string, unknown> = {},
): Promise<void> {
  const found = new Map(before.map((row) => [row.id, row]));
  for (const entry of order) {
    const row = found.get(entry.id);
    if (!row || row.position === entry.position) continue;
    await auditIn(tx, actor, {
      action: 'UPDATE',
      entity,
      entityId: row.id,
      entityLabel: row.label,
      severity: 'INFO',
      changes: { before: { position: row.position }, after: { position: entry.position } },
      meta: { ...meta, reordered: order.length },
    });
  }
}

/**
 * S1, A-128 - the audit row of a CMS record's edit (a banner, a bar, a FAQ, a help article, a menu
 * item ...), stored in the edit's own transaction: no row, no edit. It names the record as the edit
 * leaves it (UX-76), the fields the request sent, and what changed, read in the transaction
 * (`before` as it found the record, `after` as it left it): a status switched shows from what to
 * what.
 */
export async function auditEdit(
  tx: Prisma.TransactionClient,
  actor: Actor,
  edit: {
    entity: string;
    entityId: string;
    label: string;
    fields: string[];
    before: object;
    after: object;
    /**
     * Columns that are not the editor's change: the counters shoppers move (views, votes, clicks)
     * and what is rendered from another column (an article's HTML from its Markdown).
     */
    leaveOut?: readonly string[];
  },
): Promise<void> {
  await auditIn(tx, actor, {
    action: 'UPDATE',
    entity: edit.entity,
    entityId: edit.entityId,
    entityLabel: edit.label,
    severity: 'NOTICE',
    meta: { name: edit.label, fields: edit.fields },
    changes: editChanges(edit.before, edit.after, edit.leaveOut),
  });
}
