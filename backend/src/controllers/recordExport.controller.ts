import type { Request, Response } from 'express';

import type { AdminCustomerExportQuery, AuditLogExportQuery } from '@shared/schemas/auth';
import type { EnquiryExportQuery } from '@shared/schemas/enquiry';

import { auditService } from '../modules/auth/audit.service';
import { recordExportService } from '../services/recordExport.service';

/**
 * D7 (A-175) - the customer, enquiry and audit-log exports. Each is audited whatever its outcome:
 * who took it, with which filters, and how many rows (or why it failed: a refusal too large, a
 * download cut short). A search's text is personal data, so the row says only that there was one.
 */

type Filters = Record<string, unknown>;

function filtersOf(query: Filters): Filters {
  const filters: Filters = {};
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    if (key === 'q') filters.searched = true;
    else filters[key] = value instanceof Date ? value.toISOString() : value;
  }
  return filters;
}

function audited(
  req: Request,
  entity: string,
  query: Filters,
  work: () => Promise<number>,
): Promise<number> {
  return auditService.attempt(
    req,
    {
      action: 'EXPORT',
      entity,
      entityId: null,
      severity: 'NOTICE',
      meta: { filters: filtersOf(query) },
    },
    work,
    (rows) => ({ rows }),
  );
}

export const recordExportController = {
  async customers(req: Request, res: Response): Promise<void> {
    const query = req.query as unknown as AdminCustomerExportQuery;
    await audited(req, 'Customer', query, () => recordExportService.customers(query, res));
  },

  async enquiries(req: Request, res: Response): Promise<void> {
    const query = req.query as unknown as EnquiryExportQuery;
    await audited(req, 'Enquiry', query, () => recordExportService.enquiries(query, res));
  },

  async auditLog(req: Request, res: Response): Promise<void> {
    const query = req.query as unknown as AuditLogExportQuery;
    await audited(req, 'AuditLog', query, () => recordExportService.auditLog(query, res));
  },
};
