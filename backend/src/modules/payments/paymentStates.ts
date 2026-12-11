import {
  REFUND_ACTIONS,
  type PaymentStatus,
  type RefundAction,
  type RefundStatus,
  type ReversalStatus,
  type TransferStatus,
} from '@shared/enums';
import type { RefundAllowedAction } from '@shared/types/order';

/**
 * M2 - money only moves forward.
 *
 * One table per entity: the statuses a row may be in for a write to move it to the key status.
 * Every status write is a predicated update on this table (`status IN (...)`), so an event that
 * arrives late or twice matches nothing and changes nothing - the caller sees the no-op - and a
 * terminal state is never left for a non-terminal one.
 */

/**
 * Payments, one row per Razorpay payment attempt (A-014). Razorpay can authorise, and capture, a
 * payment it reported failed (late authorisation, a UPI retry in the app), so FAILED is no dead
 * end; nothing ever moves a CAPTURED payment back (A-032). CANCELLED is an authorisation Razorpay
 * ended without a capture (it refunds those itself).
 */
export const PAYMENT_PREDECESSORS: Record<PaymentStatus, readonly PaymentStatus[]> = {
  PENDING: [],
  AUTHORIZED: ['PENDING', 'FAILED'],
  CAPTURED: ['PENDING', 'AUTHORIZED', 'FAILED'],
  FAILED: ['PENDING'],
  CANCELLED: ['PENDING', 'AUTHORIZED'],
  REFUNDED: ['CAPTURED', 'PARTIALLY_REFUNDED'],
  PARTIALLY_REFUNDED: ['CAPTURED'],
  EXPIRED: ['PENDING'],
};

/**
 * Refunds (A-013). PROCESSED and FAILED are both final at Razorpay; the one move between them is
 * Razorpay's own word arriving after ours (a refund we booked FAILED that it processed after all,
 * or one it reports failed after we booked it), and each is compensated and raised for staff.
 */
export const REFUND_PREDECESSORS: Record<RefundStatus, readonly RefundStatus[]> = {
  REQUESTED: [],
  APPROVED: ['REQUESTED'],
  // FAILED: a retry; PENDING_VERIFICATION: Razorpay is found to hold it, still pending.
  PROCESSING: ['APPROVED', 'FAILED', 'PENDING_VERIFICATION'],
  PENDING_VERIFICATION: ['PROCESSING'],
  PROCESSED: ['PROCESSING', 'PENDING_VERIFICATION', 'FAILED'],
  FAILED: ['APPROVED', 'PROCESSING', 'PENDING_VERIFICATION', 'PROCESSED'],
  REJECTED: ['REQUESTED', 'APPROVED'],
  CANCELLED: ['REQUESTED', 'APPROVED'],
};

/** What a Razorpay refund status means for ours; anything else is still on its way. */
export function refundStatusFromProvider(status: unknown): 'PROCESSED' | 'FAILED' | null {
  if (status === 'processed') return 'PROCESSED';
  if (status === 'failed') return 'FAILED';
  return null;
}

/**
 * A-210 - the statuses each staff action on a refund starts from, read from the table above:
 * APPROVE is the move to APPROVED (`POST /admin/refunds/{id}/approve`); EXECUTE is the execution
 * claim (`POST /admin/refunds/{id}/execute`), the moves to PROCESSING less PENDING_VERIFICATION,
 * which only reconciliation may settle (H4): an APPROVED refund, or a FAILED one retried. The
 * routes refuse what this does not list and `refundAllowedActions` offers what it does (S9).
 */
export const REFUND_ACTION_FROM: Record<RefundAction, readonly RefundStatus[]> = {
  APPROVE: REFUND_PREDECESSORS.APPROVED,
  EXECUTE: REFUND_PREDECESSORS.PROCESSING.filter((status) => status !== 'PENDING_VERIFICATION'),
};

/**
 * A-210 - what staff can do to this refund now: each action whose table lists its status, and
 * EXECUTE only while nobody holds its execution lock (the claim's own predicate). A retried
 * FAILED refund still checks its units in the claim (409 REFUND_LINE_EXCEEDED).
 */
export function refundAllowedActions(refund: {
  status: string;
  executionLockedAt: Date | null;
}): RefundAllowedAction[] {
  return REFUND_ACTIONS.filter(
    (action) =>
      REFUND_ACTION_FROM[action].includes(refund.status as RefundStatus) &&
      (action !== 'EXECUTE' || refund.executionLockedAt === null),
  ).map((action) => ({ action }));
}

/**
 * A refund that still holds what it took: claiming it (A-017) until booked, then booked. FAILED,
 * REJECTED and CANCELLED give their units, money and withdrawn shipping back (A-078).
 */
export const LIVE_REFUND_STATUSES: readonly RefundStatus[] = [
  'REQUESTED',
  'APPROVED',
  'PROCESSING',
  'PENDING_VERIFICATION',
  'PROCESSED',
];

/**
 * Route transfer legs (A-018, A-163). A leg is PENDING from its intent until Razorpay settles it:
 * PROCESSED (the partner holds the money) or FAILED (nothing moved). A FAILED leg is retried only
 * through the RETRYING claim, and nothing moves a settled leg back: a late or redelivered
 * `transfer.processed` cannot revive a FAILED leg, nor `transfer.failed` undo a PROCESSED one.
 * CANCELLED is an intent never sent (callers also predicate on `sentAt` being null).
 */
export const TRANSFER_PREDECESSORS: Record<TransferStatus, readonly TransferStatus[]> = {
  PENDING: ['RETRYING'],
  RETRYING: ['FAILED'],
  PROCESSED: ['PENDING', 'RETRYING'],
  FAILED: ['PENDING', 'RETRYING'],
  CANCELLED: ['PENDING', 'RETRYING'],
  PARTIALLY_REVERSED: ['PROCESSED', 'PARTIALLY_REVERSED'],
  REVERSED: ['PROCESSED', 'PARTIALLY_REVERSED'],
};

/** Legs a refund can take a share back from at once: Razorpay processed them. */
export const SETTLED_TRANSFER_STATUSES: readonly TransferStatus[] = [
  'PROCESSED',
  'PARTIALLY_REVERSED',
];

/**
 * What a Razorpay transfer status means for a leg (A-163), stated once for `createTransfers`, the
 * webhooks and reconciliation alike. `created`, `pending` and anything new: not paid out yet.
 */
export function transferStatusFromProvider(status: unknown): TransferStatus {
  switch (status) {
    case 'processed':
      return 'PROCESSED';
    case 'failed':
      return 'FAILED';
    case 'reversed':
      return 'REVERSED';
    case 'partially_reversed':
      return 'PARTIALLY_REVERSED';
    default:
      return 'PENDING';
  }
}

/**
 * Reversals (A-018). An obligation on a leg not yet processed (AWAITING_TRANSFER) becomes PENDING
 * when the leg is processed; a FAILED one becomes PENDING again only through the admin retry.
 * PROCESSED is final; PENDING_VERIFICATION is settled only by reading Razorpay back.
 */
export const REVERSAL_PREDECESSORS: Record<ReversalStatus, readonly ReversalStatus[]> = {
  AWAITING_TRANSFER: [],
  PENDING: ['AWAITING_TRANSFER', 'FAILED'],
  PENDING_VERIFICATION: ['PENDING'],
  PROCESSED: ['PENDING', 'PENDING_VERIFICATION'],
  FAILED: ['PENDING', 'PENDING_VERIFICATION'],
  CANCELLED: ['PENDING', 'AWAITING_TRANSFER'],
};

/** Reversal rows whose amount is still reserved on their leg (the ledger checks this, A-018). */
export const RESERVED_REVERSAL_STATUSES: readonly ReversalStatus[] = [
  'PENDING',
  'AWAITING_TRANSFER',
  'PENDING_VERIFICATION',
];
