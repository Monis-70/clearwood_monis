import type { Prisma } from '@prisma/client';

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
