import type { AuditLog, Prisma } from '@prisma/client';

import type { AuditLogExportQuery, AuditLogQuery } from '@shared/schemas/auth';

import { prisma } from '../config/prisma';

import { batchAfter, orderBy, pageResult, skipTake, type PageResult } from './helpers';

const SORTABLE = ['createdAt', 'action', 'entity', 'severity'] as const;

/** The rows the trail's filters match; the export (D7) filters the same way. */
function auditWhere(query: AuditLogExportQuery): Prisma.AuditLogWhereInput {
  return {
    ...(query.actorId ? { actorId: query.actorId } : {}),
    ...(query.actorType ? { actorType: query.actorType } : {}),
    ...(query.action ? { action: query.action } : {}),
    ...(query.entity ? { entity: query.entity } : {}),
    ...(query.entityId ? { entityId: query.entityId } : {}),
    ...(query.severity ? { severity: query.severity } : {}),
    ...(query.realm ? { realm: query.realm } : {}),
    ...(query.from || query.to
      ? {
          createdAt: {
            ...(query.from ? { gte: query.from } : {}),
            // Half-open: `to` is the first instant left out (a date-only day ends there).
            ...(query.to ? { lt: query.to } : {}),
          },
        }
      : {}),
  };
}

/**
 * D7 (A-175): what an audit export reads of each row. Never the address, the browser, `meta` or the
 * changes: those can hold personal details and free text, and stay one click away in the trail.
 */
const AUDIT_EXPORT_COLUMNS = {
  id: true,
  createdAt: true,
  action: true,
  entity: true,
  entityId: true,
  severity: true,
  realm: true,
  actorType: true,
  actorId: true,
  actorName: true,
  actorEmail: true,
  requestId: true,
} as const satisfies Prisma.AuditLogSelect;

export type AuditExportRow = Prisma.AuditLogGetPayload<{ select: typeof AUDIT_EXPORT_COLUMNS }>;

export const auditLogRepository = {
  /** `client`: the write's own transaction, when the row must commit with it (BC-29, S1). */
  create(
    data: Prisma.AuditLogUncheckedCreateInput,
    client: Prisma.TransactionClient = prisma,
  ): Promise<AuditLog> {
    return client.auditLog.create({ data });
  },

  async list(query: AuditLogQuery): Promise<PageResult<AuditLog>> {
    const where = auditWhere(query);

    const [items, total] = await Promise.all([
      prisma.auditLog.findMany({
        where,
        ...skipTake(query),
        orderBy: orderBy(query.sort, query.order, SORTABLE, [{ createdAt: 'desc' }]),
      }),
      prisma.auditLog.count({ where }),
    ]);
    return pageResult(items, total, query);
  },

  /** D7 (A-175): how many rows the export's filters (the trail's) match. */
  countForExport(query: AuditLogExportQuery): Promise<number> {
    return prisma.auditLog.count({ where: auditWhere(query) });
  },

  /** D7 (A-175): one batch of the export, newest first. */
  exportBatch(
    query: AuditLogExportQuery,
    after: string | null,
    take: number,
  ): Promise<AuditExportRow[]> {
    return prisma.auditLog.findMany({
      where: auditWhere(query),
      select: AUDIT_EXPORT_COLUMNS,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      ...batchAfter(after, take),
    });
  },

  countBy(where: Prisma.AuditLogWhereInput): Promise<number> {
    return prisma.auditLog.count({ where });
  },
};
