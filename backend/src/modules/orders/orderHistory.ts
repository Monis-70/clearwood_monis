import type { OrderStatusHistory } from '@prisma/client';
import { z } from 'zod';

import { jsonColumn } from '../../utils/jsonColumn';

/**
 * A-200 - what a shopper reads of an order's history (`GET /me/orders/{orderNumber}/timeline`,
 * `POST /orders/track`): every change marked customer-visible, as a fact, but never who on our
 * team made it, and never a note staff typed unless they chose to show it to the customer.
 *
 * The choice is kept on the history row, in `metaJson` (D3) next to what its writer recorded
 * there: `noteIsCustomerVisible`. A row without it (every row written before A-200) shows its note
 * only when the customer or the shop itself wrote it: a note staff wrote stays the team's. An
 * unmarked cancellation shows its note only when the customer cancelled: until UX-45 a staff cancel
 * was written as SYSTEM, with the staff's note or reason as its note.
 */
export const historyMeta = jsonColumn(
  z.object({ noteIsCustomerVisible: z.boolean().optional() }).passthrough(),
  'OrderStatusHistory.metaJson',
);

/** Whose own words and name a shopper reads back: the customer's, signed in or not. */
const CUSTOMER_ACTORS: ReadonlySet<string> = new Set(['CUSTOMER', 'GUEST']);

/** Whose unmarked note a shopper reads: the customer's, and the shop's own (a job, a courier). */
const OWN_WORDS_ACTORS: ReadonlySet<string> = new Set([...CUSTOMER_ACTORS, 'SYSTEM']);

type HistoryRow = Pick<OrderStatusHistory, 'actorType' | 'metaJson' | 'fromStatus' | 'toStatus'>;

/**
 * The entry that moved the order into CANCELLED: the cancellation itself. A refund booked after it
 * writes CANCELLED -> CANCELLED under the status the order keeps, in the shop's own words.
 */
export function isCancellation(row: Pick<OrderStatusHistory, 'fromStatus' | 'toStatus'>): boolean {
  return row.toStatus === 'CANCELLED' && row.fromStatus !== 'CANCELLED';
}

/** Whether the customer reads the row's note: as its writer chose, else by who wrote it. */
export function noteIsCustomerVisible(row: HistoryRow): boolean {
  const chosen = historyMeta.parseOrNull(row.metaJson)?.noteIsCustomerVisible;
  if (chosen !== undefined) return chosen;
  return (isCancellation(row) ? CUSTOMER_ACTORS : OWN_WORDS_ACTORS).has(row.actorType);
}

/** Whether a shopper reads who wrote the row: only on the customer's own. */
export function actorIsShownToCustomer(row: Pick<OrderStatusHistory, 'actorType'>): boolean {
  return CUSTOMER_ACTORS.has(row.actorType);
}

/**
 * The `metaJson` a status change writes: what its writer recorded, and the choice about its note
 * when the writer made one. Null when there is neither.
 */
export function historyMetaJson(
  meta: Record<string, unknown> | null | undefined,
  noteIsCustomerVisible: boolean | undefined,
): string | null {
  if (!meta && noteIsCustomerVisible === undefined) return null;
  return historyMeta.serialize({
    ...meta,
    ...(noteIsCustomerVisible === undefined ? {} : { noteIsCustomerVisible }),
  });
}
