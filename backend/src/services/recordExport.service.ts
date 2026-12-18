import type { Response } from 'express';

import type { AdminCustomerExportQuery, AuditLogExportQuery } from '@shared/schemas/auth';
import type { EnquiryExportQuery } from '@shared/schemas/enquiry';
import { istDateString, istDateTimeString } from '@shared/time';

import { env } from '../config/env';
import { asCells, inBatches, sendCsv } from '../modules/catalog-admin/import-export/csvDownload';
import { adminCustomerRepository } from '../repositories/adminCustomer.repository';
import { auditLogRepository } from '../repositories/auditLog.repository';
import { enquiryRepository } from '../repositories/enquiry.repository';
import { AppError } from '../utils/AppError';
import { clock } from '../utils/clock';

/**
 * D7 (A-175) - the three record exports the permission codes promise: the customers
 * (`order.customer.export`), the enquiries (`lead.enquiry.export`) and the audit log
 * (`system.audit.export`), each a CSV of what its list's filters match.
 *
 * The matching rows are counted first; more than RECORD_EXPORT_MAX_ROWS is refused before anything
 * is read (422 EXPORT_TOO_LARGE, `details { cap, matched }`). The rest is read EXPORT_BATCH_ROWS at
 * a time, by a keyset on the id, newest first, and written as it is read (`sendCsv`, A-150: whole,
 * or visibly broken). An export carries only what its list shows - never a hash, a token, an OTP,
 * an address or a browser - and a closed account's personal details never. Dates are IST, and each
 * date column's header says so.
 */

interface RecordExport<T extends { id: string }> {
  /** `customers` → `clearwood-customers-2027-04-01.csv` (the IST day it was taken on). */
  name: string;
  header: readonly string[];
  count: () => Promise<number>;
  /** The batch after the row `after` (null: the first), newest first. */
  read: (after: string | null, take: number) => Promise<T[]>;
  /** A batch's rows as CSV cells (a batch may look up the names its rows point at). */
  cells: (rows: T[]) => unknown[][] | Promise<unknown[][]>;
}

export function exportTooLarge(matched: number, cap: number): AppError {
  return new AppError(
    422,
    'EXPORT_TOO_LARGE',
    `This export matches ${matched} rows, more than the ${cap} one export may hold. Narrow it ` +
      'with a filter (a status, a date range or a search) and export again.',
    { cap, matched },
  );
}

/** Streams the export; answers how many rows it wrote. */
async function send<T extends { id: string }>(
  res: Response,
  records: RecordExport<T>,
): Promise<number> {
  const cap = env.RECORD_EXPORT_MAX_ROWS;
  const matched = await records.count();
  if (matched > cap) throw exportTooLarge(matched, cap);

  return sendCsv(res, {
    filename: `clearwood-${records.name}-${istDateString(clock.now())}.csv`,
    header: records.header,
    // Rows that arrive after the count may still go out, never more than the cap (bounded, S7).
    batches: asCells(inBatches(records.read, env.EXPORT_BATCH_ROWS, cap), records.cells),
  });
}

const ist = (instant: Date | null): string => (instant ? istDateTimeString(instant) : '');
const yesNo = (value: boolean): string => (value ? 'yes' : 'no');

export const recordExportService = {
  /** A closed account exports as its id, status and dates alone (BC-29 already cleared the rest). */
  customers(query: AdminCustomerExportQuery, res: Response): Promise<number> {
    return send(res, {
      name: 'customers',
      header: [
        'Customer ID',
        'Name',
        'Email',
        'Phone',
        'Status',
        'Email verified',
        'Phone verified',
        'Joined (IST)',
        'Last signed in (IST)',
      ],
      count: () => adminCustomerRepository.countForExport(query),
      read: (after, take) => adminCustomerRepository.exportBatch(query, after, take),
      cells: (rows) =>
        rows.map((row) => {
          const closed = row.status === 'CLOSED';
          return [
            row.id,
            closed ? '' : row.name,
            closed ? '' : row.email,
            closed ? '' : row.phone,
            row.status,
            yesNo(!closed && row.emailVerifiedAt !== null),
            yesNo(!closed && row.phoneVerifiedAt !== null),
            ist(row.createdAt),
            closed ? '' : ist(row.lastLoginAt),
          ];
        }),
    });
  },

  /** An enquiry the person was removed from (A-179) reads `[removed]`, as it does in the queue. */
  enquiries(query: EnquiryExportQuery, res: Response): Promise<number> {
    return send(res, {
      name: 'enquiries',
      header: [
        'Enquiry ID',
        'Form',
        'Status',
        'Name',
        'Email',
        'Phone',
        'City',
        'Category',
        'Product ID',
        'Assigned to',
        'Received (IST)',
        'Person removed (IST)',
      ],
      count: () => enquiryRepository.countForExport(query),
      read: (after, take) => enquiryRepository.exportBatch(query, after, take),
      cells: async (rows) => {
        const categoryIds = rows.flatMap((row) => (row.categoryId ? [row.categoryId] : []));
        const staffIds = rows.flatMap((row) => (row.assignedToId ? [row.assignedToId] : []));
        const [names, staff] = await Promise.all([
          enquiryRepository.contextNames([...new Set(categoryIds)], []),
          enquiryRepository.staffNames(staffIds),
        ]);
        return rows.map((row) => [
          row.id,
          row.formKey,
          row.status,
          row.name,
          row.email,
          row.phone,
          row.city,
          row.categoryId ? (names.categories.get(row.categoryId) ?? '') : '',
          row.productId,
          row.assignedToId ? (staff.get(row.assignedToId) ?? '') : '',
          ist(row.createdAt),
          ist(row.anonymisedAt),
        ]);
      },
    });
  },

  /**
   * Who did what, when. A staff actor is named; a customer actor is only an id (their name and
   * email stay in the trail, never in a file).
   */
  auditLog(query: AuditLogExportQuery, res: Response): Promise<number> {
    return send(res, {
      name: 'audit-log',
      header: [
        'Time (IST)',
        'Action',
        'Entity',
        'Entity ID',
        'Severity',
        'Realm',
        'Actor type',
        'Actor ID',
        'Actor name',
        'Actor email',
        'Request ID',
      ],
      count: () => auditLogRepository.countForExport(query),
      read: (after, take) => auditLogRepository.exportBatch(query, after, take),
      cells: (rows) =>
        rows.map((row) => {
          const staff = row.actorType === 'ADMIN_USER';
          return [
            ist(row.createdAt),
            row.action,
            row.entity,
            row.entityId,
            row.severity,
            row.realm,
            row.actorType,
            row.actorId,
            staff ? row.actorName : '',
            staff ? row.actorEmail : '',
            row.requestId,
          ];
        }),
    });
  },
};
