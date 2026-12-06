import type { OrderCapturePolicy, ProviderPayment } from '../../drivers/payment/payment.driver';

/**
 * A-015 - the one confirmation policy. Verify, the webhooks and reconciliation decide by it:
 *
 *  - an order is confirmed only with a payment Razorpay reports `captured`;
 *  - an `authorized` payment keeps the order and its holds until it is captured (by Razorpay in
 *    AUTOMATIC mode, by the reconciliation job in MANUAL mode) or Razorpay ends the authorisation;
 *  - an unpaid order is given up only when Razorpay holds no payment for it, or every attempt has
 *    ended and none can still be authorised late: their capture windows are over.
 *
 * The capture window is the one each Razorpay order is created with (`OrderCapturePolicy`): a
 * payment not captured within `windowMinutes` of its creation never will be, because Razorpay
 * refunds any authorisation still uncaptured then.
 */

export type OrderPaymentDecision =
  /** Captured payments, oldest first: the first confirms the order, any other is refunded. */
  | { action: 'CONFIRM'; captured: ProviderPayment[] }
  /** MANUAL mode: capture this authorised payment, then confirm with it. */
  | { action: 'CAPTURE'; payment: ProviderPayment }
  /** Keep the order and its holds; `until` is when the last capture window ends, if known. */
  | { action: 'WAIT'; reason: 'AUTHORIZED' | 'CAPTURE_WINDOW'; until: Date | null }
  | { action: 'EXPIRE'; reason: 'NO_PAYMENT' | 'ATTEMPTS_ENDED' };

/** The one state that confirms an order: Razorpay holds the money. */
export function isCaptured(payment: Pick<ProviderPayment, 'status'>): boolean {
  return payment.status === 'captured';
}

/** When Razorpay stops capturing (or letting us capture) a payment created at `createdAt`. */
export function captureWindowEnd(createdAt: Date, policy: OrderCapturePolicy): Date {
  return new Date(createdAt.getTime() + policy.windowMinutes * 60_000);
}

function latest(dates: Date[]): Date {
  return new Date(Math.max(...dates.map((date) => date.getTime())));
}

export function decideOrderPayment(input: {
  /** Razorpay's order status: `created`, `attempted` or `paid`. */
  providerOrderStatus: string;
  payments: ProviderPayment[];
  policy: OrderCapturePolicy;
  /** Where a window counts from when Razorpay did not say when an attempt began. */
  placedAt: Date;
  now: Date;
}): OrderPaymentDecision {
  const { policy, now } = input;
  const payments = [...input.payments].sort(
    (a, b) => (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0),
  );
  const windowEnd = (payment: ProviderPayment) =>
    captureWindowEnd(payment.createdAt ?? input.placedAt, policy);

  const captured = payments.filter(isCaptured);
  if (captured.length > 0) return { action: 'CONFIRM', captured };

  const authorized = payments.filter((payment) => payment.status === 'authorized');
  if (authorized.length > 0) {
    if (policy.mode === 'MANUAL') {
      const capturable = authorized.find((payment) => windowEnd(payment) > now);
      if (capturable) return { action: 'CAPTURE', payment: capturable };
    }
    // Razorpay captures it, or refunds it once its window ends; either way it says so.
    const until = latest(authorized.map(windowEnd));
    return { action: 'WAIT', reason: 'AUTHORIZED', until: until > now ? until : null };
  }

  // A failed or unfinished attempt can still be authorised late, and then captured, until its
  // window ends. A refunded one is over: Razorpay ended it.
  const open = payments.filter(
    (payment) => payment.status === 'failed' || payment.status === 'created',
  );
  if (open.length > 0) {
    const until = latest(open.map(windowEnd));
    if (until > now) return { action: 'WAIT', reason: 'CAPTURE_WINDOW', until };
  }

  if (payments.length === 0 && input.providerOrderStatus !== 'created') {
    // Razorpay counts an attempt it does not list yet: wait for it, but never past the window.
    const until = captureWindowEnd(input.placedAt, policy);
    if (until > now) return { action: 'WAIT', reason: 'CAPTURE_WINDOW', until };
  }

  return { action: 'EXPIRE', reason: payments.length === 0 ? 'NO_PAYMENT' : 'ATTEMPTS_ENDED' };
}
