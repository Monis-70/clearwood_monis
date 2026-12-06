/**
 * Razorpay's entities and events, in the shapes its documentation publishes (AUDIT Appendix I).
 *
 * The mock driver emits these and the tests' fake Razorpay (`tests/helpers/razorpayFake.ts`)
 * serves them, so neither can drift into a shape Razorpay never sends: `razorpay-contract.test.ts`
 * holds every builder against the recorded samples in `tests/fixtures/razorpay`, key by key (M7).
 * A field Razorpay does not send (an `amount_captured`, a top-level event `id`) cannot appear here
 * without failing that test.
 *
 * Amounts are integer paise and times Unix seconds, as Razorpay sends them.
 */

export type RazorpayPaymentStatus = 'created' | 'authorized' | 'captured' | 'failed' | 'refunded';
export type RazorpayOrderStatus = 'created' | 'attempted' | 'paid';
export type RazorpayRefundStatus = 'pending' | 'processed' | 'failed';
export type RazorpayTransferStatus =
  'created' | 'pending' | 'processed' | 'failed' | 'reversed' | 'partially_reversed';

export type RazorpayEntity = Record<string, unknown>;

export interface RazorpayErrorDetail {
  code: string;
  description: string;
  source: string;
  step: string;
  reason: string;
}

const nowSeconds = (): number => Math.floor(Date.now() / 1000);

export const razorpayShapes = {
  order(input: {
    id: string;
    amount: number;
    receipt: string;
    status: RazorpayOrderStatus;
    amountPaid?: number;
    attempts?: number;
    notes?: Record<string, string>;
    createdAt?: number;
  }): RazorpayEntity {
    const amountPaid = input.amountPaid ?? (input.status === 'paid' ? input.amount : 0);
    return {
      id: input.id,
      entity: 'order',
      amount: input.amount,
      amount_paid: amountPaid,
      amount_due: input.amount - amountPaid,
      currency: 'INR',
      receipt: input.receipt,
      offer_id: null,
      status: input.status,
      attempts: input.attempts ?? (input.status === 'created' ? 0 : 1),
      notes: input.notes ?? [],
      created_at: input.createdAt ?? nowSeconds(),
    };
  },

  /** A UPI payment, the shape of the documented UPI samples (`captured` adds the settled amounts). */
  payment(input: {
    id: string;
    orderId: string;
    amount: number;
    status: RazorpayPaymentStatus;
    amountRefunded?: number;
    fee?: number | null;
    tax?: number | null;
    error?: RazorpayErrorDetail | null;
    createdAt?: number;
    /**
     * Whether it was ever captured. A `refunded` payment was captured and refunded, unless
     * Razorpay refunded an authorisation nobody captured in time (then `false`).
     */
    captured?: boolean;
  }): RazorpayEntity {
    const captured = input.captured ?? (input.status === 'captured' || input.status === 'refunded');
    const refunded = input.amountRefunded ?? 0;
    const error = input.error ?? null;

    return {
      id: input.id,
      entity: 'payment',
      amount: input.amount,
      currency: 'INR',
      ...(captured ? { base_amount: input.amount } : {}),
      status: input.status,
      order_id: input.orderId,
      invoice_id: null,
      international: false,
      method: 'upi',
      amount_refunded: refunded,
      ...(captured ? { amount_transferred: 0 } : {}),
      refund_status:
        refunded === 0 ? null : refunded >= input.amount ? 'full' : ('partial' as string | null),
      captured,
      description: null,
      card_id: null,
      bank: null,
      wallet: null,
      vpa: 'shopper@upi',
      email: 'void@razorpay.com',
      contact: '+919000090000',
      notes: [],
      fee: captured ? (input.fee ?? null) : null,
      tax: captured ? (input.tax ?? null) : null,
      error_code: error?.code ?? null,
      error_description: error?.description ?? null,
      error_source: error?.source ?? null,
      error_step: error?.step ?? null,
      error_reason: error?.reason ?? null,
      acquirer_data: { rrn: error ? null : '0125836177' },
      created_at: input.createdAt ?? nowSeconds(),
      upi: { payer_account_type: 'bank_account', vpa: 'shopper@upi', flow: 'intent' },
    };
  },

  refund(input: {
    id: string;
    paymentId: string;
    amount: number;
    status: RazorpayRefundStatus;
    notes?: Record<string, string>;
    speedRequested?: 'normal' | 'optimum';
    createdAt?: number;
  }): RazorpayEntity {
    return {
      id: input.id,
      entity: 'refund',
      amount: input.amount,
      base_amount: input.amount,
      currency: 'INR',
      payment_id: input.paymentId,
      notes: input.notes ?? [],
      receipt: null,
      acquirer_data: { arn: null },
      created_at: input.createdAt ?? nowSeconds(),
      batch_id: null,
      status: input.status,
      speed_processed: 'normal',
      speed_requested: input.speedRequested ?? 'normal',
    };
  },

  /**
   * A Route transfer. `view` picks the documented variant: a create answer (no fees, tax or
   * settlement status yet), a fetch, or the entity inside a transfer.* webhook.
   */
  transfer(input: {
    id: string;
    source: string;
    recipient: string;
    amount: number;
    status: RazorpayTransferStatus;
    amountReversed?: number;
    notes?: Record<string, string>;
    onHold?: boolean;
    onHoldUntil?: number | null;
    processedAt?: number | null;
    error?: { code: string; description: string; reason: string } | null;
    createdAt?: number;
    view: 'create' | 'fetch' | 'webhook';
  }): RazorpayEntity {
    const created = input.createdAt ?? nowSeconds();
    const processedAt =
      input.processedAt !== undefined
        ? input.processedAt
        : input.status === 'processed' || input.status.endsWith('reversed')
          ? created
          : null;
    const failure = input.error ?? null;
    const settled = input.view !== 'create';

    return {
      id: input.id,
      entity: 'transfer',
      status: input.status,
      ...(input.view === 'webhook' ? { settlement_status: null } : {}),
      source: input.source,
      recipient: input.recipient,
      amount: input.amount,
      currency: 'INR',
      amount_reversed: input.amountReversed ?? 0,
      ...(settled ? { fees: 1, tax: 0 } : {}),
      notes: input.notes ?? {},
      linked_account_notes: [],
      on_hold: input.onHold ?? false,
      on_hold_until: input.onHoldUntil ?? null,
      ...(input.view === 'fetch'
        ? { settlement_status: input.onHold ? 'on_hold' : 'pending' }
        : {}),
      recipient_settlement_id: null,
      created_at: created,
      processed_at: processedAt,
      error:
        input.view === 'webhook'
          ? {
              code: failure?.code ?? null,
              description: failure?.description ?? null,
              field: null,
              source: failure ? 'transfer' : null,
              step: null,
              reason: failure?.reason ?? null,
            }
          : {
              code: failure?.code ?? null,
              description: failure?.description ?? null,
              reason: failure?.reason ?? null,
              field: null,
              step: null,
              id: input.id,
              source: null,
              metadata: null,
            },
    };
  },

  reversal(input: {
    id: string;
    transferId: string;
    amount: number;
    notes?: Record<string, string>;
    createdAt?: number;
    /** The list answer adds the bank reference. */
    listed?: boolean;
  }): RazorpayEntity {
    return {
      id: input.id,
      entity: 'reversal',
      transfer_id: input.transferId,
      amount: input.amount,
      fee: 0,
      tax: 0,
      currency: 'INR',
      notes: input.notes ?? [],
      initiator_id: 'ClearWoodMerchant',
      customer_refund_id: null,
      ...(input.listed ? { utr: null } : {}),
      created_at: input.createdAt ?? nowSeconds(),
    };
  },

  settlement(input: {
    id: string;
    amount: number;
    fees: number;
    tax: number;
    utr: string;
    createdAt: number;
  }): RazorpayEntity {
    return {
      id: input.id,
      entity: 'settlement',
      amount: input.amount,
      status: 'processed',
      fees: input.fees,
      tax: input.tax,
      utr: input.utr,
      created_at: input.createdAt,
    };
  },

  collection(items: RazorpayEntity[]): RazorpayEntity {
    return { entity: 'collection', count: items.length, items };
  },

  /**
   * A webhook body. There is no top-level `id`: Razorpay sends the event id in the
   * `x-razorpay-event-id` header, never in the body.
   */
  event(
    name: string,
    entities: Partial<
      Record<'payment' | 'order' | 'refund' | 'transfer' | 'settlement', RazorpayEntity>
    >,
    createdAt: number = nowSeconds(),
  ): RazorpayEntity {
    const contains = Object.keys(entities);
    return {
      entity: 'event',
      account_id: 'acc_ClearWoodMock01',
      event: name,
      contains,
      payload: Object.fromEntries(
        Object.entries(entities).map(([key, entity]) => [key, { entity }]),
      ),
      created_at: createdAt,
    };
  },

  error(detail: Partial<RazorpayErrorDetail> & { description: string }): RazorpayEntity {
    return {
      error: {
        code: detail.code ?? 'BAD_REQUEST_ERROR',
        description: detail.description,
        source: detail.source ?? 'NA',
        step: detail.step ?? 'NA',
        reason: detail.reason ?? 'NA',
        metadata: {},
      },
    };
  },
};
