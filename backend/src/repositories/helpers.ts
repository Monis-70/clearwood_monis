import type { ListQuery } from '@shared/schemas/common';
import type { SortOrder } from '@shared/enums';

import { AppError } from '../utils/AppError';

/**
 * Shared repository plumbing. R1 — only repositories import this.
 * `PageResult` carries exactly what `paginated()` (R5) needs; the envelope itself is built in the
 * controller so the shared `Paginated<T>` shape stays the single response contract.
 */

/** D6 — soft-deleted rows are invisible unless a caller explicitly asks for them. */
export const notDeleted = { deletedAt: null } as const;

export interface PageResult<T> {
  items: T[];
  page: number;
  limit: number;
  total: number;
}

export function skipTake(query: Pick<ListQuery, 'page' | 'limit'>): { skip: number; take: number } {
  return { skip: (query.page - 1) * query.limit, take: query.limit };
}

/**
 * D7 (A-175) - one batch of an export: the `take` rows after the row `after` (by a keyset on the
 * id, never an offset), in an order that ends with the id and has no nullable column.
 */
export function batchAfter(
  after: string | null,
  take: number,
): { take: number; cursor?: { id: string }; skip?: number } {
  return after ? { take, cursor: { id: after }, skip: 1 } : { take };
}

/**
 * R10 — `sort` arrives from the query string, so it is matched against a per-repository allowlist
 * before it is ever handed to Prisma.
 *
 * H2 (A-106): the one check behind every list's `sort`, whichever layer holds the allowlist (a
 * schema enum answers the same through `validate()`): a key outside it is 422 VALIDATION_ERROR
 * naming the field and the keys it may be, `details { field: 'sort', allowed }`.
 */
export function sortKey<TField extends string>(sort: string, allowed: readonly TField[]): TField {
  if (!(allowed as readonly string[]).includes(sort)) {
    throw AppError.validation(`Cannot sort by "${sort}"`, {
      allowed,
      field: 'sort',
    });
  }
  return sort as TField;
}

/**
 * The ordering of a list: `sort` in the direction `order` says, else the list's own default.
 *
 * Every ordering ends with `id`, so rows that tie on the sort field keep one order and a page
 * boundary can neither repeat nor skip a row.
 */
export function orderBy<TField extends string>(
  sort: string | undefined,
  order: SortOrder,
  allowed: readonly TField[],
  fallback: Partial<Record<TField | 'id', SortOrder>>[],
): Record<string, SortOrder>[] {
  if (!sort) return withIdTiebreak(fallback as Record<string, SortOrder>[]);

  return withIdTiebreak([{ [sortKey(sort, allowed)]: order }]);
}

function withIdTiebreak(ordering: Record<string, SortOrder>[]): Record<string, SortOrder>[] {
  return ordering.some((entry) => 'id' in entry) ? ordering : [...ordering, { id: 'asc' }];
}

export function pageResult<T>(items: T[], total: number, query: ListQuery): PageResult<T> {
  return { items, total, page: query.page, limit: query.limit };
}

/**
 * A-318 - a read that stops at a cap, beside how many rows its `where` matches in all, so the
 * answer built on it can say it is cut. The two are separate statements, so `total` is never
 * taken as fewer than the rows read.
 */
export interface CappedRows<T> {
  rows: T[];
  total: number;
}

export async function cappedRows<T>(
  rows: PromiseLike<T[]>,
  total: PromiseLike<number>,
): Promise<CappedRows<T>> {
  const [read, matched] = await Promise.all([rows, total]);
  return { rows: read, total: Math.max(matched, read.length) };
}
