import type { PaymentStatus, RefundStatus } from '@shared/enums';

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
