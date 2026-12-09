import { describe, expect, it } from 'vitest';

import {
  shopperRefund,
  shopperReturn,
  type RefundForShopper,
} from '../src/modules/orders/order.service';

/**
 * Phase 3 - what a shopper is told about the money going back on an order (OrderDto.refund). The
 * storefront's words hang on `state`, so the precedence is the contract: a refund our team must
 * resolve is never reported as on its way, and nothing promises a date while one is.
 */

const refund = (status: string, amountPaise: number, processedAt: string | null = null) =>
  ({
    status,
    amountPaise,
    processedAt: processedAt ? new Date(processedAt) : null,
  }) satisfies RefundForShopper;

describe('what a shopper is told about the money going back', () => {
  it('is nothing until a refund is asked for, and leaves out refunds that never moved money', () => {
    expect(shopperRefund([])).toBeNull();
    expect(shopperRefund([refund('REJECTED', 5_000), refund('CANCELLED', 7_000)])).toBeNull();
  });

  it('lets the least settled refund decide the state', () => {
    const processed = refund('PROCESSED', 1_000, '2026-12-01T10:00:00.000Z');

    expect(shopperRefund([processed])?.state).toBe('PROCESSED');
    expect(shopperRefund([processed, refund('APPROVED', 2_000)])?.state).toBe('REQUESTED');
    expect(shopperRefund([refund('REQUESTED', 2_000), refund('PROCESSING', 3_000)])?.state).toBe(
      'PROCESSING',
    );
    for (const held of ['FAILED', 'PENDING_VERIFICATION']) {
      expect(shopperRefund([refund('PROCESSING', 3_000), refund(held, 4_000)])?.state).toBe(
        'ATTENTION',
      );
    }
  });

  it('adds up what is still to go back and what is back, with the latest processing date', () => {
    expect(
      shopperRefund([
        refund('PROCESSED', 1_000, '2026-12-01T10:00:00.000Z'),
        refund('PROCESSED', 2_500, '2026-12-03T09:30:00.000Z'),
        refund('PROCESSING', 4_000),
        refund('FAILED', 500),
        refund('REJECTED', 9_999),
      ]),
    ).toEqual({
      state: 'ATTENTION',
      pendingPaise: 4_500,
      refundedPaise: 3_500,
      lastProcessedAt: '2026-12-03T09:30:00.000Z',
    });
  });
});

describe("what a shopper is told about a return's refund (D2)", () => {
  const line = {
    orderItemId: 'line-1',
    sku: 'CW-BENCH',
    productName: 'Konark Storage Bench',
    variantName: null,
    qtyRequested: 2,
    qtyApproved: 2,
    qtyReceived: 2,
  };
  const request = (status: string, refundId: string | null = null) => ({
    returnNumber: 'CWR/2026-27/000007',
    status,
    resolution: 'REFUND',
    createdAt: new Date('2026-12-01T10:00:00.000Z'),
    pickupAt: null,
    completedAt: null,
    refundId,
    items: [line],
  });
  const orderRefunds = [
    {
      ...refund('PROCESSED', 9_000, '2026-11-30T10:00:00.000Z'),
      id: 'r-cancel',
      clientReference: null,
    },
    { ...refund('REQUESTED', 5_000), id: 'r-return', clientReference: 'CWR/2026-27/000007/REFUND' },
  ];

  it('tells only its own refund: by its reference while it is being completed, then by its id', () => {
    const own = {
      state: 'REQUESTED',
      pendingPaise: 5_000,
      refundedPaise: 0,
      lastProcessedAt: null,
    };

    expect(shopperReturn(request('COMPLETING'), orderRefunds).refund).toEqual(own);
    expect(shopperReturn(request('COMPLETED', 'r-return'), orderRefunds).refund).toEqual(own);
    expect(shopperReturn(request('REJECTED'), orderRefunds.slice(0, 1)).refund).toBeNull();
  });
});
