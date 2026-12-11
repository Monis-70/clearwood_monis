import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { formatINR } from '@shared/money';

import { env } from '../src/config/env';
import { prisma } from '../src/config/prisma';
import { payment as paymentDriver } from '../src/container';
import type { MockPaymentDriver } from '../src/drivers/payment';
import { auditService } from '../src/modules/auth/audit.service';
import { inventoryService } from '../src/modules/catalog-admin/inventory.service';
import { fulfilmentNumberService } from '../src/modules/fulfilment/fulfilmentNumber.service';
import { returnService } from '../src/modules/fulfilment/return.service';
import { shipmentService } from '../src/modules/fulfilment/shipment.service';
import { trackingService } from '../src/modules/fulfilment/tracking.service';
import { ledgerIntegrityService } from '../src/modules/orders/ledgerIntegrity.service';
import { orderService } from '../src/modules/orders/order.service';
import { orderStateMachine } from '../src/modules/orders/orderStateMachine';
import { reconciliationService } from '../src/modules/orders/reconciliation.service';
import { refundService } from '../src/modules/payments/refund/refund.service';
import { lineTaxParts } from '../src/modules/payments/refund/refundCalculator';
import { orderRepository } from '../src/repositories/order.repository';
import {
  pickupLocationRepository,
  shippingProviderRepository,
} from '../src/repositories/shipment.repository';
import { settingService } from '../src/services/setting.service';

import { placeAndPayOrder, type PaidOrderFixture } from './helpers/paidOrder';
import { expectNoInfrastructureFailures, runConcurrently } from './helpers/concurrency';
import { expectLedgerOk } from './helpers/ledger';
import { setStockForProduct } from './helpers/stock';

/**
 * Prompt 9B - returns.
 *
 * The rules under test: only delivered goods come back, only once; the window binds customers and
 * not staff; approval and inspection are separate decisions; and ONLY resellable goods go back on
 * sale, through inventory.service so the movement is ledgered.
 */

const mock = paymentDriver as MockPaymentDriver;
const SLUG = 'mahseer-counter-stool';

const ADMIN = { actorType: 'ADMIN' as const, actorId: null };
const CUSTOMER = { actorType: 'CUSTOMER' as const, actorId: null };

type Actor = { actorType: 'ADMIN' | 'CUSTOMER' | 'SYSTEM'; actorId: string | null };

/** Takes an order all the way to DELIVERED so a return is legitimate. */
async function deliveredOrder(qty = 3): Promise<PaidOrderFixture> {
  const order = await placeAndPayOrder({ qty, slug: SLUG });

  for (const status of ['PROCESSING', 'READY_TO_SHIP', 'SHIPPED', 'DELIVERED'] as const) {
    const current = await orderRepository.findById(order.orderId);
    await orderStateMachine.transition(current!, status, {
      actorType: 'SYSTEM',
      note: 'test fixture',
    });
  }

  return order;
}

async function raiseReturn(
  order: PaidOrderFixture,
  qty: number,
  actor: Actor = CUSTOMER,
  options: { outsideWindow?: boolean } = {},
) {
  return returnService.create(
    order.orderNumber,
    {
      items: [{ orderItemId: order.itemId, qty }],
      reason: 'DEFECTIVE',
      resolution: 'REFUND',
      isExchange: false,
      ...options,
    },
    actor,
  );
}

/** Approve everything requested. */
async function approveAll(returnNumber: string) {
  return returnService.approve(returnNumber, { schedulePickup: false }, ADMIN);
}

/** What refunding `qty` units of the fixture's line would pay now, as the refund calculator says. */
async function refundPreview(order: PaidOrderFixture, qty: number) {
  const preview = await refundService.preview(order.orderNumber, {
    lines: [{ orderItemId: order.itemId, qty }],
    reason: 'CUSTOMER_REQUEST',
    includeShipping: false,
    restock: false,
    reversalPolicy: 'PROPORTIONAL',
  });
  return preview.computation;
}

async function variantOf(orderItemId: string): Promise<string | null> {
  const item = await prisma.orderItem.findUniqueOrThrow({ where: { id: orderItemId } });
  return item.variantId;
}

async function stockOf(variantId: string): Promise<number> {
  const variant = await prisma.productVariant.findUniqueOrThrow({ where: { id: variantId } });
  return variant.stockQty;
}

beforeAll(async () => {
  mock.setScenario('success');
  mock.setReversesTransfersWithRefund(false);

  await setStockForProduct(SLUG, 900);

  if (!(await shippingProviderRepository.findByCode('MANUAL'))) {
    await shippingProviderRepository.create({
      code: 'MANUAL',
      name: 'Own truck',
      driver: 'manual',
      isActive: true,
      isDefault: true,
    });
  }
  if (!(await pickupLocationRepository.findByCode('MAIN'))) {
    await pickupLocationRepository.create({
      code: 'MAIN',
      name: 'Main warehouse',
      contactName: 'Dispatch',
      phone: '919810000010',
      line1: '1 Industrial Estate',
      city: 'Mumbai',
      state: 'Maharashtra',
      stateCode: 'MH',
      pincode: '400001',
      isActive: true,
      isDefault: true,
    });
  }
});

/* ----------------------------------------------------------------- raising */

describe('raising a return', () => {
  it('prices the units from the frozen order lines, as their refund will (A-186)', async () => {
    const order = await deliveredOrder(3);
    // What refunding two units pays, read while no return holds them (S-1: once one does, a
    // refund by hand cannot take them).
    const refund = await refundPreview(order, 2);
    const request = await raiseReturn(order, 2);

    expect(request.status).toBe('REQUESTED');
    expect(request.items).toHaveLength(1);
    expect(request.items[0]!.qtyRequested).toBe(2);

    expect(refund.totalPaise).toBeGreaterThan(0);
    expect(request.items[0]!.refundableAmountPaise).toBe(refund.lines[0]!.amountPaise);
    expect(request.items[0]!.refundableTaxPaise).toBe(refund.lines[0]!.taxPaise);
    expect(request.requestedAmountPaise).toBe(refund.totalPaise);
  });

  it('moves the order to RETURN_REQUESTED', async () => {
    const order = await deliveredOrder(2);
    await raiseReturn(order, 1);

    const after = await orderRepository.findById(order.orderId);
    expect(after!.status).toBe('RETURN_REQUESTED');
  });

  it('refuses more units than were bought', async () => {
    const order = await deliveredOrder(2);

    await expect(raiseReturn(order, 5)).rejects.toThrow(/can still be returned/);
    // UX-58: the refusal names the quantity of the line, by its place in `items`.
    await expect(raiseReturn(order, 5)).rejects.toMatchObject({
      code: 'RETURN_OVER_QUANTITY',
      details: { field: 'items.0.qty' },
    });
  });

  it('will not let the same unit come back twice', async () => {
    const order = await deliveredOrder(2);

    await raiseReturn(order, 2);
    // Both units are already spoken for by the open request.
    await expect(raiseReturn(order, 1)).rejects.toThrow(/can still be returned/);
  });

  it('refuses an order that was never delivered', async () => {
    const order = await placeAndPayOrder({ qty: 1, slug: SLUG });

    await expect(raiseReturn(order, 1)).rejects.toThrow(/cannot be returned/);
  });

  it('closes the window for customers, and for staff unless they raise a late return (A-047)', async () => {
    const order = await deliveredOrder(2);

    // Backdate the delivery well past the window.
    await prisma.orderStatusHistory.updateMany({
      where: { orderId: order.orderId, toStatus: 'DELIVERED' },
      data: { createdAt: new Date(Date.now() - 90 * 86_400_000) },
    });

    await expect(raiseReturn(order, 1, CUSTOMER)).rejects.toThrow(/Returns close/);
    // A customer cannot ask for a late return.
    await expect(raiseReturn(order, 1, CUSTOMER, { outsideWindow: true })).rejects.toMatchObject({
      code: 'RETURN_WINDOW_CLOSED',
    });
    // Staff are held to it as well...
    await expect(raiseReturn(order, 1, ADMIN)).rejects.toMatchObject({
      code: 'RETURN_WINDOW_CLOSED',
    });

    // ...and may still accept one on purpose: goodwill is a business decision.
    const staffRaised = await raiseReturn(order, 1, ADMIN, { outsideWindow: true });
    expect(staffRaised.status).toBe('REQUESTED');
  });

  it('keeps the window the admin set in fulfilment.return_window_days, not the env (A-185)', async () => {
    const DAY = 86_400_000;
    const deliveredDaysAgo = async (order: PaidOrderFixture, days: number) =>
      prisma.orderStatusHistory.updateMany({
        where: { orderId: order.orderId, toStatus: 'DELIVERED' },
        data: { createdAt: new Date(Date.now() - days * DAY) },
      });
    const setWindow = async (days: number) => {
      await prisma.appSetting.update({
        where: { key: 'fulfilment.return_window_days' },
        data: { value: String(days) },
      });
      await settingService.invalidate();
    };

    // G1: the env's window is neither of the two the admin sets below.
    expect([2, 30]).not.toContain(env.RETURN_WINDOW_DAYS);

    try {
      // Widened to 30 days: a delivery 10 days ago is still returnable.
      await setWindow(30);
      const late = await deliveredOrder(1);
      await deliveredDaysAgo(late, 10);
      expect(
        await returnService.isWithinWindow((await orderRepository.findById(late.orderId))!),
      ).toBe(true);
      expect((await raiseReturn(late, 1, CUSTOMER)).status).toBe('REQUESTED');

      // Narrowed to 2 days: a delivery 3 days ago is not, and the refusal names the 2 days.
      await setWindow(2);
      const closed = await deliveredOrder(1);
      await deliveredDaysAgo(closed, 3);
      expect(
        await returnService.isWithinWindow((await orderRepository.findById(closed.orderId))!),
      ).toBe(false);
      await expect(raiseReturn(closed, 1, CUSTOMER)).rejects.toMatchObject({
        statusCode: 422,
        code: 'RETURN_WINDOW_CLOSED',
        details: { windowDays: 2 },
      });
    } finally {
      await setWindow(env.RETURN_WINDOW_DAYS);
    }
  });
});

/* --------------------------------------------------------------- approval */

describe('approving a return', () => {
  it('can approve fewer units than were asked for', async () => {
    const order = await deliveredOrder(3);
    const request = await raiseReturn(order, 3);

    const approved = await returnService.approve(
      request.returnNumber,
      { schedulePickup: false, items: [{ returnItemId: request.items[0]!.id, qtyApproved: 1 }] },
      ADMIN,
    );

    expect(approved.status).toBe('APPROVED');
    expect(approved.items[0]!.qtyApproved).toBe(1);

    // The money follows the approved quantity, not the requested one: what refunding it pays.
    const refund = await refundPreview(order, 1);
    expect(refund.totalPaise).toBeGreaterThan(0);
    expect(approved.approvedAmountPaise).toBe(refund.totalPaise);
  });

  it('refuses to approve more than was requested', async () => {
    const order = await deliveredOrder(2);
    const request = await raiseReturn(order, 1);

    await expect(
      returnService.approve(
        request.returnNumber,
        { schedulePickup: false, items: [{ returnItemId: request.items[0]!.id, qtyApproved: 2 }] },
        ADMIN,
      ),
    ).rejects.toThrow(/more units than were requested/);
  });

  it('rejecting puts the order back to DELIVERED', async () => {
    const order = await deliveredOrder(2);
    const request = await raiseReturn(order, 1);

    await returnService.reject(request.returnNumber, { reason: 'Outside policy' }, ADMIN);

    const after = await orderRepository.findById(order.orderId);
    expect(after!.status).toBe('DELIVERED');
  });
});

/* ------------------------------------------------------------- inspection */

describe('inspecting and completing', () => {
  it('restocks ONLY resellable goods, through inventory.service', async () => {
    const order = await deliveredOrder(2);
    const variantId = await variantOf(order.itemId);
    if (!variantId) return;

    const request = await raiseReturn(order, 2);
    await approveAll(request.returnNumber);
    await returnService.markReceived(request.returnNumber, ADMIN);

    const before = await stockOf(variantId);

    const inspected = await returnService.inspect(
      request.returnNumber,
      {
        refundNow: false,
        items: [
          {
            returnItemId: request.items[0]!.id,
            qtyReceived: 2,
            condition: 'RESELLABLE',
            restock: true,
          },
        ],
      },
      ADMIN,
    );

    expect(inspected.status).toBe('INSPECTED');

    await returnService.complete(request.returnNumber, ADMIN);

    expect(await stockOf(variantId)).toBe(before + 2);

    // The point of routing through inventory.service: the movement is auditable.
    const ledger = await prisma.inventoryLedger.findFirst({
      where: { refType: 'ReturnRequest', refId: request.id },
    });
    expect(ledger).not.toBeNull();
    expect(ledger!.delta).toBe(2);
  });

  it('finishes in the reconciliation run, once, a restock that failed at the completion (the Part C sweep, class 4)', async () => {
    const order = await deliveredOrder(2);
    const variantId = await variantOf(order.itemId);
    expect(variantId).not.toBeNull();

    const request = await raiseReturn(order, 2, ADMIN);
    await approveAll(request.returnNumber);
    await returnService.markReceived(request.returnNumber, ADMIN);
    await returnService.inspect(
      request.returnNumber,
      {
        refundNow: false,
        items: [
          {
            returnItemId: request.items[0]!.id,
            qtyReceived: 2,
            condition: 'RESELLABLE',
            restock: true,
          },
        ],
      },
      ADMIN,
    );
    const before = await stockOf(variantId!);

    // The stock change fails at the completion: the refund still goes, and the return completes.
    const failing = vi
      .spyOn(inventoryService, 'restockReturnItem')
      .mockRejectedValueOnce(new Error('Lock wait timeout exceeded'));
    const completed = await returnService.complete(request.returnNumber, ADMIN);
    failing.mockRestore();
    expect(completed.status).toBe('COMPLETED');
    expect(completed.refundId).not.toBeNull();
    expect(completed.items[0]!.qtyRestocked).toBe(0);
    expect(await stockOf(variantId!)).toBe(before);

    // The reconciliation run puts the units back on sale, once, however often it runs.
    await reconciliationService.run({ limit: 50 });
    await reconciliationService.run({ limit: 50 });
    expect(await stockOf(variantId!)).toBe(before + 2);
    expect((await returnService.getByNumber(request.returnNumber)).items[0]!.qtyRestocked).toBe(2);
    expect(
      await prisma.inventoryLedger.count({
        where: { refType: 'ReturnRequest', refId: request.id },
      }),
    ).toBe(1);
  });

  it('does NOT restock damaged goods', async () => {
    const order = await deliveredOrder(2);
    const variantId = await variantOf(order.itemId);
    if (!variantId) return;

    const request = await raiseReturn(order, 2);
    await approveAll(request.returnNumber);
    await returnService.markReceived(request.returnNumber, ADMIN);

    const before = await stockOf(variantId);

    await returnService.inspect(
      request.returnNumber,
      {
        refundNow: false,
        items: [
          {
            returnItemId: request.items[0]!.id,
            qtyReceived: 2,
            condition: 'DAMAGED',
            restock: true,
          },
        ],
      },
      ADMIN,
    );

    await returnService.complete(request.returnNumber, ADMIN);

    // A scratched stool put back on the shelf is a scratched stool sold to somebody else.
    expect(await stockOf(variantId)).toBe(before);
  });

  it('does NOT restock resellable goods the inspector did not ask back', async () => {
    const order = await deliveredOrder(2);
    const variantId = await variantOf(order.itemId);
    if (!variantId) return;

    const request = await raiseReturn(order, 2);
    await approveAll(request.returnNumber);
    await returnService.markReceived(request.returnNumber, ADMIN);

    const before = await stockOf(variantId);

    await returnService.inspect(
      request.returnNumber,
      {
        refundNow: false,
        items: [
          // Fit to sell, but a discontinued line we do not want back on the shelf.
          {
            returnItemId: request.items[0]!.id,
            qtyReceived: 2,
            condition: 'RESELLABLE',
            restock: false,
          },
        ],
      },
      ADMIN,
    );

    await returnService.complete(request.returnNumber, ADMIN);

    expect(await stockOf(variantId)).toBe(before);
  });

  it('refuses an inspection claiming more arrived than was approved', async () => {
    const order = await deliveredOrder(3);
    const request = await raiseReturn(order, 3);

    await returnService.approve(
      request.returnNumber,
      { schedulePickup: false, items: [{ returnItemId: request.items[0]!.id, qtyApproved: 1 }] },
      ADMIN,
    );
    await returnService.markReceived(request.returnNumber, ADMIN);

    await expect(
      returnService.inspect(
        request.returnNumber,
        {
          refundNow: false,
          items: [
            {
              returnItemId: request.items[0]!.id,
              qtyReceived: 3,
              condition: 'RESELLABLE',
              restock: true,
            },
          ],
        },
        ADMIN,
      ),
    ).rejects.toThrow(/More units arrived than were approved/);
  });

  it('completing raises a refund for what actually came back', async () => {
    const order = await deliveredOrder(3);
    const request = await raiseReturn(order, 3);

    await approveAll(request.returnNumber);
    await returnService.markReceived(request.returnNumber, ADMIN);
    await returnService.inspect(
      request.returnNumber,
      {
        refundNow: false,
        items: [
          // Only two of the three actually arrived.
          {
            returnItemId: request.items[0]!.id,
            qtyReceived: 2,
            condition: 'RESELLABLE',
            restock: true,
          },
        ],
      },
      ADMIN,
    );

    const completed = await returnService.complete(request.returnNumber, ADMIN);

    expect(completed.status).toBe('COMPLETED');
    expect(completed.refundId).toBeTruthy();

    const refund = await prisma.refund.findUniqueOrThrow({
      where: { id: completed.refundId! },
      include: { items: true },
    });

    expect(refund.items[0]!.qty).toBe(2);
    expect(refund.status).toBe('REQUESTED');
  });

  it('an exchange completes without refunding', async () => {
    const order = await deliveredOrder(2);

    const request = await returnService.create(
      order.orderNumber,
      {
        items: [{ orderItemId: order.itemId, qty: 1 }],
        reason: 'SIZE_OR_FIT',
        resolution: 'EXCHANGE',
        isExchange: true,
      },
      CUSTOMER,
    );

    await approveAll(request.returnNumber);
    await returnService.markReceived(request.returnNumber, ADMIN);
    await returnService.inspect(
      request.returnNumber,
      {
        refundNow: false,
        items: [
          {
            returnItemId: request.items[0]!.id,
            qtyReceived: 1,
            condition: 'RESELLABLE',
            restock: true,
          },
        ],
      },
      ADMIN,
    );

    const completed = await returnService.complete(request.returnNumber, ADMIN);

    expect(completed.status).toBe('COMPLETED');
    expect(completed.refundId).toBeNull();
  });

  it('the ledger still balances after a returned-and-refunded order', async () => {
    const order = await deliveredOrder(2);
    const request = await raiseReturn(order, 2);

    await approveAll(request.returnNumber);
    await returnService.markReceived(request.returnNumber, ADMIN);
    await returnService.inspect(
      request.returnNumber,
      {
        refundNow: false,
        items: [
          {
            returnItemId: request.items[0]!.id,
            qtyReceived: 2,
            condition: 'RESELLABLE',
            restock: true,
          },
        ],
      },
      ADMIN,
    );

    const completed = await returnService.complete(request.returnNumber, ADMIN);

    await refundService.approve(completed.refundId!, ADMIN);
    await refundService.execute(completed.refundId!);

    expectLedgerOk(await ledgerIntegrityService.verifyOrder(order.orderId), { minChecks: 10 });
    // A-048 - every unit came back: the order is RETURNED, and its refund moved paymentStatus.
    const after = (await orderRepository.findById(order.orderId))!;
    expect(after.status).toBe('RETURNED');
    expect(after.refundedPaise).toBeGreaterThan(0);
    expect(after.paymentStatus).toBe(
      after.refundedPaise === after.paidPaise ? 'REFUNDED' : 'PARTIALLY_REFUNDED',
    );
  });
});

/* ------------------------------------------------------- completing once */

describe('a return is completed once (A-017)', () => {
  /** Delivered, returned, received and inspected: one resellable unit to restock and refund. */
  async function inspectedReturn() {
    const order = await deliveredOrder(2);
    const variantId = await variantOf(order.itemId);
    expect(variantId, 'the fixture must have stock to restock').not.toBeNull();

    const request = await raiseReturn(order, 1);
    await approveAll(request.returnNumber);
    await returnService.markReceived(request.returnNumber, ADMIN);
    await returnService.inspect(
      request.returnNumber,
      {
        refundNow: false,
        items: [
          {
            returnItemId: request.items[0]!.id,
            qtyReceived: 1,
            condition: 'RESELLABLE',
            restock: true,
          },
        ],
      },
      ADMIN,
    );

    return { order, request, variantId: variantId! };
  }

  it('restocks and refunds once when "Complete" is clicked three times at once', async () => {
    const { order, request, variantId } = await inspectedReturn();
    const before = await stockOf(variantId);

    const result = await runConcurrently(3, () =>
      returnService.complete(request.returnNumber, ADMIN),
    );

    expectNoInfrastructureFailures(result);
    expect(result.ok).toBe(1);
    expect(result.refused).toBe(2);
    for (const reason of result.reasons) {
      expect([
        'AppError RETURN_ALREADY_COMPLETING',
        'AppError RETURN_TRANSITION_INVALID',
      ]).toContain(reason);
    }

    expect(await stockOf(variantId), 'the unit went back on sale more than once').toBe(before + 1);
    expect(await prisma.refund.count({ where: { orderId: order.orderId } })).toBe(1);

    const done = await returnService.getByNumber(request.returnNumber);
    expect(done.status).toBe('COMPLETED');
    expect(done.items[0]!.qtyRestocked).toBe(1);
  });

  it('finishes a completion a dead request left half way, without a second refund', async () => {
    const { order, request, variantId } = await inspectedReturn();
    const before = await stockOf(variantId);

    // A request that claimed the return and raised its refund, then died.
    await prisma.returnRequest.update({
      where: { id: request.id },
      data: { status: 'COMPLETING' },
    });
    const raised = await refundService.request(
      order.orderNumber,
      {
        lines: [{ orderItemId: order.itemId, qty: 1 }],
        reason: 'CUSTOMER_REQUEST',
        includeShipping: false,
        restock: false,
        reversalPolicy: 'PROPORTIONAL',
      },
      ADMIN,
      { clientReference: `${request.returnNumber}/REFUND` },
    );

    // Still fresh: somebody may be working on it.
    await expect(returnService.complete(request.returnNumber, ADMIN)).rejects.toMatchObject({
      statusCode: 409,
      code: 'RETURN_ALREADY_COMPLETING',
    });

    await prisma.returnRequest.update({
      where: { id: request.id },
      data: { updatedAt: new Date(Date.now() - 10 * 60_000) },
    });
    const finished = await returnService.complete(request.returnNumber, ADMIN);

    expect(finished.status).toBe('COMPLETED');
    expect(finished.refundId).toBe(raised.id);
    expect(await prisma.refund.count({ where: { orderId: order.orderId } })).toBe(1);
    expect(await stockOf(variantId)).toBe(before + 1);
  });
});

/* ------------------------------------------- S1: a step and the order's move are one */

describe("a return step and the order's move it causes commit together (S1)", () => {
  afterEach(() => vi.restoreAllMocks());

  /** The order's half of the next move fails once, after the return's half was written. */
  function failTheOrdersMoveOnce(): { failed: () => boolean } {
    const real = auditService.recordStatusChangeIn.bind(auditService);
    let failed = false;
    vi.spyOn(auditService, 'recordStatusChangeIn').mockImplementation(async (tx, change) => {
      if (change.entity === 'Order' && !failed) {
        failed = true;
        throw new Error('the order could not be written');
      }
      return real(tx, change);
    });
    return { failed: () => failed };
  }

  it('raises nothing when the order cannot move to RETURN_REQUESTED with it', async () => {
    const order = await deliveredOrder(2);
    const injected = failTheOrdersMoveOnce();

    await expect(raiseReturn(order, 1, ADMIN)).rejects.toThrow('the order could not be written');
    expect(injected.failed()).toBe(true);
    vi.restoreAllMocks();

    // Neither moved: no return, and the order is still delivered.
    expect(await prisma.returnRequest.count({ where: { orderId: order.orderId } })).toBe(0);
    expect((await orderRepository.findById(order.orderId))!.status).toBe('DELIVERED');

    // The same raise again: both move.
    const raised = await raiseReturn(order, 1, ADMIN);
    expect(raised.status).toBe('REQUESTED');
    expect((await orderRepository.findById(order.orderId))!.status).toBe('RETURN_REQUESTED');
  });

  it('rejects nothing when the order cannot go back to DELIVERED with it', async () => {
    const order = await deliveredOrder(2);
    const request = await raiseReturn(order, 1, ADMIN);
    const injected = failTheOrdersMoveOnce();

    await expect(
      returnService.reject(request.returnNumber, { reason: 'Outside the policy' }, ADMIN),
    ).rejects.toThrow('the order could not be written');
    expect(injected.failed()).toBe(true);
    vi.restoreAllMocks();

    expect((await returnService.getByNumber(request.returnNumber)).status).toBe('REQUESTED');
    expect((await orderRepository.findById(order.orderId))!.status).toBe('RETURN_REQUESTED');

    const rejected = await returnService.reject(
      request.returnNumber,
      { reason: 'Outside the policy' },
      ADMIN,
    );
    expect(rejected.status).toBe('REJECTED');
    expect((await orderRepository.findById(order.orderId))!.status).toBe('DELIVERED');
  });

  it('gives the last unit to one of two returns raised at once (A-081: the order is locked)', async () => {
    const order = await deliveredOrder(1);

    // Each raise waits here, after it decided what can come back and before it writes, for the
    // other to arrive (or 1.5 s, which a raise that waits for the order's lock never does).
    const real = fulfilmentNumberService.return.bind(fulfilmentNumberService);
    let arrived = 0;
    let release!: () => void;
    const together = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(fulfilmentNumberService, 'return').mockImplementation(async (now) => {
      arrived += 1;
      if (arrived === 2) release();
      await Promise.race([together, new Promise((resolve) => setTimeout(resolve, 1_500))]);
      return real(now);
    });

    const result = await runConcurrently(2, () => raiseReturn(order, 1, ADMIN));
    vi.restoreAllMocks();

    expectNoInfrastructureFailures(result);
    expect(result.ok, 'exactly one return takes the unit').toBe(1);
    expect(result.refused).toBe(1);
    expect(result.reasons).toEqual(['AppError RETURN_OVER_QUANTITY']);
    expect(
      await prisma.returnItem.aggregate({
        where: { returnRequest: { orderId: order.orderId } },
        _sum: { qtyRequested: true },
      }),
    ).toEqual({ _sum: { qtyRequested: 1 } });
  });
});

/* ------------------------------------------------- A-081: what can still come back */

describe('only delivered units come back, once, within one window (A-081)', () => {
  /** Approve, receive and inspect every unit requested, resellable but not restocked. */
  async function receiveAll(returnNumber: string) {
    const approved = await approveAll(returnNumber);
    await returnService.markReceived(returnNumber, ADMIN);
    return returnService.inspect(
      returnNumber,
      {
        refundNow: false,
        items: approved.items.map((item) => ({
          returnItemId: item.id,
          qtyReceived: item.qtyApproved,
          condition: 'RESELLABLE' as const,
          restock: false,
        })),
      },
      ADMIN,
    );
  }

  it('refuses a CONFIRMED order with a partial refund, whatever status an old refund gave it', async () => {
    const order = await placeAndPayOrder({ qty: 2, slug: SLUG });
    const refund = await refundService.request(
      order.orderNumber,
      {
        lines: [{ orderItemId: order.itemId, qty: 1 }],
        reason: 'CUSTOMER_REQUEST',
        restock: false,
        reversalPolicy: 'PROPORTIONAL',
      },
      ADMIN,
    );
    await refundService.approve(refund.id, ADMIN);
    await refundService.execute(refund.id);

    const confirmed = (await orderRepository.findById(order.orderId))!;
    expect([confirmed.status, confirmed.paymentStatus]).toEqual([
      'CONFIRMED',
      'PARTIALLY_REFUNDED',
    ]);
    await expect(raiseReturn(order, 1, ADMIN)).rejects.toMatchObject({
      code: 'ORDER_NOT_RETURNABLE',
    });

    // Before A-078 the refund moved the status itself, and that status took returns: nothing of
    // this order was ever delivered.
    await orderStateMachine.transition(confirmed, 'PARTIALLY_REFUNDED', {
      actorType: 'SYSTEM',
      note: 'as a refund before A-078 left it',
    });
    await expect(raiseReturn(order, 1, ADMIN)).rejects.toMatchObject({
      code: 'ORDER_NOT_RETURNABLE',
    });
    expect(await prisma.returnRequest.count({ where: { orderId: order.orderId } })).toBe(0);
  });

  it('takes back only the units a delivered parcel carried', async () => {
    const order = await placeAndPayOrder({ qty: 2, slug: SLUG });
    const parcel = await shipmentService.create(
      order.orderNumber,
      { manual: true, items: [{ orderItemId: order.itemId, qty: 1 }] },
      ADMIN,
    );
    await shipmentService.assignAwb(
      parcel.shipmentNumber,
      { manualAwb: `A081-${Date.now()}`, manualCourierName: 'Own truck' },
      ADMIN,
    );
    for (const status of ['PICKED_UP', 'OUT_FOR_DELIVERY', 'DELIVERED'] as const) {
      await trackingService.setStatus(
        parcel.shipmentNumber,
        { status, isCustomerVisible: true },
        ADMIN,
      );
    }
    // Staff call the order delivered while its second unit was never shipped.
    const shipped = (await orderRepository.findById(order.orderId))!;
    expect(shipped.status).toBe('SHIPPED');
    await orderStateMachine.transition(shipped, 'DELIVERED', {
      actorType: 'ADMIN',
      note: 'by hand',
    });

    await expect(raiseReturn(order, 2, ADMIN)).rejects.toMatchObject({
      code: 'RETURN_OVER_QUANTITY',
      details: { remaining: 1, field: 'items.0.qty' },
    });
    expect((await raiseReturn(order, 1, ADMIN)).items[0]!.qtyRequested).toBe(1);
  });

  it('gives no fresh window when a return is rejected', async () => {
    const order = await deliveredOrder(2);
    // Delivered 90 days ago.
    await prisma.orderStatusHistory.updateMany({
      where: { orderId: order.orderId, toStatus: 'DELIVERED' },
      data: { createdAt: new Date(Date.now() - 90 * 86_400_000) },
    });

    const late = await raiseReturn(order, 1, ADMIN, { outsideWindow: true });
    await returnService.reject(late.returnNumber, { reason: 'Outside the policy' }, ADMIN);
    // The rejection took the order back to DELIVERED today; the goods arrived 90 days ago.
    expect((await orderRepository.findById(order.orderId))!.status).toBe('DELIVERED');

    await expect(raiseReturn(order, 1, CUSTOMER)).rejects.toMatchObject({
      code: 'RETURN_WINDOW_CLOSED',
    });
  });

  it('counts a unit once when its return was refunded, so the rest of the line can still come back', async () => {
    const order = await deliveredOrder(3);
    const first = await raiseReturn(order, 1, ADMIN);
    await receiveAll(first.returnNumber);
    const completed = await returnService.complete(first.returnNumber, ADMIN);
    await refundService.approve(completed.refundId!, ADMIN);
    await refundService.execute(completed.refundId!);
    expect(
      (await prisma.orderItem.findUniqueOrThrow({ where: { id: order.itemId } })).refundedQty,
    ).toBe(1);

    // Two of the three are still with the customer.
    const second = await raiseReturn(order, 2, ADMIN);
    expect(second.items[0]!.qtyRequested).toBe(2);
    await expect(raiseReturn(order, 1, ADMIN)).rejects.toMatchObject({
      code: 'RETURN_OVER_QUANTITY',
    });
  });

  it('frees the units an approval did not take', async () => {
    const order = await deliveredOrder(3);
    const asked = await raiseReturn(order, 3, ADMIN);
    await returnService.approve(
      asked.returnNumber,
      { schedulePickup: false, items: [{ returnItemId: asked.items[0]!.id, qtyApproved: 1 }] },
      ADMIN,
    );

    const rest = await raiseReturn(order, 2, ADMIN);
    expect(rest.items[0]!.qtyRequested).toBe(2);
  });
});

/* -------------------------------------------- A-186: a return's money is its refund's */

describe("a return's amounts are its refund's, paisa for paisa (A-186)", () => {
  const SLUGS = [
    SLUG,
    'ortho-zen-pocket-spring-mattress',
    'konark-storage-bench',
    'arjun-wingback-lounge-chair',
  ];

  beforeAll(async () => {
    for (const slug of SLUGS) await setStockForProduct(slug, 900);
  });

  /** A small seeded generator (mulberry32), so a failing case can be replayed. */
  function seeded(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
      mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
      return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
    };
  }

  async function deliveredOf(slug: string, qty: number): Promise<PaidOrderFixture> {
    const order = await placeAndPayOrder({ qty, slug });
    for (const status of ['PROCESSING', 'READY_TO_SHIP', 'SHIPPED', 'DELIVERED'] as const) {
      const current = await orderRepository.findById(order.orderId);
      await orderStateMachine.transition(current!, status, {
        actorType: 'SYSTEM',
        note: 'fixture',
      });
    }
    return order;
  }

  /** The line's goods and their tax: what its refunds split between its units (A-036). */
  async function poolOf(orderItemId: string): Promise<number> {
    const line = await prisma.orderItem.findUniqueOrThrow({ where: { id: orderItemId } });
    return lineTaxParts({ ...line, orderItemId: line.id }, false).amountPoolPaise;
  }

  /** Raise `qty` units, approve, receive and inspect all of them, complete: the return and refund. */
  async function returnedAndRefunded(order: PaidOrderFixture, qty: number) {
    const raised = await raiseReturn(order, qty, ADMIN);
    await approveAll(raised.returnNumber);
    await returnService.markReceived(raised.returnNumber, ADMIN);
    await returnService.inspect(
      raised.returnNumber,
      {
        refundNow: false,
        items: [
          {
            returnItemId: raised.items[0]!.id,
            qtyReceived: qty,
            condition: 'RESELLABLE',
            restock: false,
          },
        ],
      },
      ADMIN,
    );
    const completed = await returnService.complete(raised.returnNumber, ADMIN);
    const refund = await prisma.refund.findUniqueOrThrow({
      where: { id: completed.refundId! },
      include: { items: true },
    });
    return { completed, refund };
  }

  function expectAgreement(
    { completed, refund }: Awaited<ReturnType<typeof returnedAndRefunded>>,
    label: string,
  ): void {
    expect(refund.amountPaise, label).toBeGreaterThan(0);
    expect(completed.requestedAmountPaise, `${label}: asked`).toBe(refund.amountPaise);
    expect(completed.approvedAmountPaise, `${label}: approved`).toBe(refund.amountPaise);
    expect(refund.items).toHaveLength(1);
    expect(completed.items[0]!.refundableAmountPaise, `${label}: line`).toBe(
      refund.items[0]!.amountPaise,
    );
    expect(completed.items[0]!.refundableTaxPaise, `${label}: tax`).toBe(refund.items[0]!.taxPaise);
  }

  it('a line of 3 whose total does not divide by 3 returns exactly its refund, for every quantity', async () => {
    for (const qty of [1, 2, 3]) {
      const order = await deliveredOrder(3);
      expect((await poolOf(order.itemId)) % 3, 'the line does not split evenly').not.toBe(0);

      expectAgreement(await returnedAndRefunded(order, qty), `${qty} of 3`);
    }
  });

  it('agrees over generated orders and quantities whose totals do not divide', async () => {
    const random = seeded(0xa186);
    let uneven = 0;

    for (let index = 0; index < 6; index += 1) {
      const slug = SLUGS[Math.floor(random() * SLUGS.length)]!;
      const ordered = 2 + Math.floor(random() * 5);
      const returned = 1 + Math.floor(random() * ordered);
      const order = await deliveredOf(slug, ordered);
      if ((await poolOf(order.itemId)) % ordered !== 0) uneven += 1;

      expectAgreement(
        await returnedAndRefunded(order, returned),
        `case ${index}: ${returned} of ${ordered} ${slug}`,
      );
    }

    // G1: the generator reached lines whose money does not split evenly over their units.
    expect(uneven).toBeGreaterThan(0);
  }, 120_000);

  /** Receives and inspects every approved unit of a return: resellable, not put back on sale. */
  async function receiveApproved(returnNumber: string): Promise<void> {
    const approved = await returnService.getByNumber(returnNumber);
    await returnService.markReceived(returnNumber, ADMIN);
    await returnService.inspect(
      returnNumber,
      {
        refundNow: false,
        items: approved.items.map((item) => ({
          returnItemId: item.id,
          qtyReceived: item.qtyApproved,
          condition: 'RESELLABLE' as const,
          restock: false,
        })),
      },
      ADMIN,
    );
  }

  /** Completes a return: the return and the refund it raised. */
  async function completedWithRefund(returnNumber: string) {
    const completed = await returnService.complete(returnNumber, ADMIN);
    const refund = await prisma.refund.findUniqueOrThrow({
      where: { id: completed.refundId! },
      include: { items: true },
    });
    return { completed, refund };
  }

  /** `total` units as `parts` returns of at least one unit each. */
  function split(total: number, parts: number, random: () => number): number[] {
    const sizes = new Array<number>(parts).fill(1);
    for (let left = total - parts; left > 0; left -= 1) {
      const at = Math.floor(random() * parts);
      sizes[at] = (sizes[at] ?? 0) + 1;
    }
    return sizes;
  }

  /** The positions 0..count-1 in a seeded order (Fisher-Yates). */
  function shuffled(count: number, random: () => number): number[] {
    const positions = [...Array(count).keys()];
    for (let index = count - 1; index > 0; index -= 1) {
      const other = Math.floor(random() * (index + 1));
      [positions[index], positions[other]] = [positions[other]!, positions[index]!];
    }
    return positions;
  }

  it('prices two and three returns open at once as their refunds pay them, whichever completes first (R-1)', async () => {
    const random = seeded(0xa186);
    let uneven = 0;
    let rounded = 0;

    for (let index = 0; index < 8; index += 1) {
      const slug = SLUGS[Math.floor(random() * SLUGS.length)]!;
      const count = 2 + Math.floor(random() * 2);
      const ordered = count + Math.floor(random() * 4);
      // Half the cases take every unit back, so the last return raised closes the order.
      const returning =
        random() < 0.5 ? ordered : count + Math.floor(random() * (ordered - count + 1));
      const sizes = split(returning, count, random);

      const order = await deliveredOf(slug, ordered);
      if ((await poolOf(order.itemId)) % ordered !== 0) uneven += 1;
      const { roundingPaise } = await prisma.order.findUniqueOrThrow({
        where: { id: order.orderId },
        select: { roundingPaise: true },
      });
      if (returning === ordered && roundingPaise !== 0) rounded += 1;

      // Raised one after another, all approved and back with us before any is completed.
      const raised = [];
      for (const qty of sizes) raised.push(await raiseReturn(order, qty, ADMIN));
      for (const request of raised) await approveAll(request.returnNumber);
      for (const request of raised) await receiveApproved(request.returnNumber);

      const sequence = shuffled(raised.length, random);
      for (const [turn, position] of sequence.entries()) {
        expectAgreement(
          await completedWithRefund(raised[position]!.returnNumber),
          `case ${index}: return ${position + 1} of ${sizes.join(' + ')} (${returning} of ` +
            `${ordered} ${slug}), completed ${turn + 1}`,
        );
      }
    }

    // G1: lines whose money does not split evenly, and whole orders taken back with a rounding.
    expect(uneven, 'uneven lines').toBeGreaterThan(0);
    expect(rounded, 'orders returned whole with a rounding').toBeGreaterThan(0);
  }, 120_000);

  /** The audit row of a return's completion: its severity and what it recorded. */
  async function completionAudit(returnId: string) {
    const row = await prisma.auditLog.findFirstOrThrow({
      where: { entity: 'ReturnRequest', entityId: returnId, action: 'UPDATE' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    return { severity: row.severity, ...(JSON.parse(row.changesJson!) as object) };
  }

  it('re-prices a refund that cannot be what was approved, and tells staff why (R-1)', async () => {
    // Two of the three approved units arrived: the refund pays for those two, what refunding two
    // units pays while no return holds them (read first: S-1).
    const order = await deliveredOrder(3);
    const owed = (await refundPreview(order, 2)).totalPaise;
    const short = await raiseReturn(order, 3, ADMIN);
    const approved = await approveAll(short.returnNumber);
    await returnService.markReceived(short.returnNumber, ADMIN);
    await returnService.inspect(
      short.returnNumber,
      {
        refundNow: false,
        items: [
          {
            returnItemId: short.items[0]!.id,
            qtyReceived: 2,
            condition: 'RESELLABLE',
            restock: false,
          },
        ],
      },
      ADMIN,
    );
    expect(owed).toBeGreaterThan(0);
    expect(owed).toBeLessThan(approved.approvedAmountPaise);

    const fewer = await completedWithRefund(short.returnNumber);
    const fewerWords =
      `Return ${short.returnNumber}: 2 of the 3 approved units arrived, so this refund is ` +
      `${formatINR(owed)}, not the ${formatINR(approved.approvedAmountPaise)} approved.`;
    expect(fewer.refund).toMatchObject({ amountPaise: owed, reasonNote: fewerWords });
    expect(fewer.completed).toMatchObject({
      approvedAmountPaise: approved.approvedAmountPaise,
      refundedAmountPaise: owed,
    });
    expect(await completionAudit(short.id)).toMatchObject({
      severity: 'WARNING',
      after: {
        status: 'COMPLETED',
        refundedAmountPaise: owed,
        approvedAmountPaise: approved.approvedAmountPaise,
        repriced: fewerWords,
      },
    });

    // The return raised before it was cancelled after both were approved: the line's top shares,
    // which that one held, are free again, and this one's unit takes one of them.
    const other = await deliveredOrder(3);
    expect((await poolOf(other.itemId)) % 3, 'the line does not split evenly').not.toBe(0);
    const first = await raiseReturn(other, 2, ADMIN);
    const second = await raiseReturn(other, 1, ADMIN);
    await approveAll(first.returnNumber);
    const promised = await approveAll(second.returnNumber);
    await returnService.cancel(first.returnNumber, ADMIN, 'The customer keeps it');
    await receiveApproved(second.returnNumber);
    const owedNow = (await refundPreview(other, 1)).totalPaise;
    expect(owedNow, 'the share moved').not.toBe(promised.approvedAmountPaise);

    const moved = await completedWithRefund(second.returnNumber);
    const movedWords =
      `Return ${second.returnNumber}: this refund is ${formatINR(owedNow)}, not the ` +
      `${formatINR(promised.approvedAmountPaise)} approved, because the order's other returns ` +
      'or refunds changed after the approval: its units are priced as the order stands now.';
    expect(moved.refund).toMatchObject({ amountPaise: owedNow, reasonNote: movedWords });
    expect(await completionAudit(second.id)).toMatchObject({
      severity: 'WARNING',
      after: { status: 'COMPLETED', refundedAmountPaise: owedNow, repriced: movedWords },
    });

    // G1: a refund that is what was approved keeps the plain note and a plain audit row.
    const plain = await deliveredOrder(2);
    const whole = await raiseReturn(plain, 1, ADMIN);
    await approveAll(whole.returnNumber);
    await receiveApproved(whole.returnNumber);
    const agreed = await completedWithRefund(whole.returnNumber);
    expect(agreed.refund).toMatchObject({
      amountPaise: agreed.completed.approvedAmountPaise,
      reasonNote: `Return ${whole.returnNumber}`,
    });
    expect((await completionAudit(whole.id)).severity).toBe('INFO');
  });
});

/* ------------------------------- S-1: a refund by hand leaves what an open return holds */

describe('a refund by hand never takes a unit an open return holds (S-1)', () => {
  /**
   * A refund staff ask for by hand, as `POST /admin/orders/{orderNumber}/refunds` does, leaving the
   * delivery charge to the calculator (it goes back with a refund that closes the order).
   */
  const byHand = (order: PaidOrderFixture, qty: number) => ({
    lines: [{ orderItemId: order.itemId, qty }],
    reason: 'CUSTOMER_REQUEST' as const,
    restock: false,
    reversalPolicy: 'PROPORTIONAL' as const,
  });

  it('refuses the units a return holds by naming it, and refunds the rest as the order stands', async () => {
    const order = await deliveredOrder(3);
    const { sku } = await prisma.orderItem.findUniqueOrThrow({ where: { id: order.itemId } });
    // Every unit of the line back, the rounding with the last of them (no delivery charge).
    const whole = (await refundPreview(order, 3)).totalPaise;
    const held = await raiseReturn(order, 1, ADMIN);
    const approved = await approveAll(held.returnNumber);
    expect(approved.approvedAmountPaise).toBeGreaterThan(0);

    const refused = {
      statusCode: 409,
      code: 'REFUND_UNITS_IN_RETURN',
      message:
        `1 unit of ${sku} is coming back in return ${held.returnNumber}: refund it through that ` +
        'return, or cancel that return first. 2 can be refunded here.',
      details: {
        returnId: held.id,
        returnNumber: held.returnNumber,
        requested: 3,
        available: 2,
        held: 1,
        field: 'lines.0.qty',
      },
    };
    await expect(
      refundService.request(order.orderNumber, byHand(order, 3), ADMIN),
    ).rejects.toMatchObject(refused);
    await expect(refundService.preview(order.orderNumber, byHand(order, 3))).rejects.toMatchObject(
      refused,
    );
    expect(await prisma.refund.count({ where: { orderId: order.orderId } })).toBe(0);

    // The two units still with the customer are staff's to refund by hand, as the order stands:
    // the unit coming back is not back yet, so this refund does not close the order - no delivery
    // charge, no rounding.
    const rest = await refundService.request(order.orderNumber, byHand(order, 2), ADMIN);
    expect(rest.items).toEqual([expect.objectContaining({ orderItemId: order.itemId, qty: 2 })]);
    expect(rest).toMatchObject({ shippingPaise: 0, roundingPaise: 0 });

    // The return, completed after it, takes what is left: no unit and no paisa goes back twice.
    // The refund by hand took the line's top shares, so (R-1) the return's refund says so when
    // that moved it off what was approved.
    await returnService.markReceived(held.returnNumber, ADMIN);
    await returnService.inspect(
      held.returnNumber,
      {
        refundNow: false,
        items: [
          {
            returnItemId: held.items[0]!.id,
            qtyReceived: 1,
            condition: 'RESELLABLE',
            restock: false,
          },
        ],
      },
      ADMIN,
    );
    const completed = await returnService.complete(held.returnNumber, ADMIN);
    const paid = await prisma.refund.findUniqueOrThrow({ where: { id: completed.refundId! } });
    expect(rest.amountPaise + paid.amountPaise).toBe(whole);
    expect(paid.reasonNote).toBe(
      paid.amountPaise === approved.approvedAmountPaise
        ? `Return ${held.returnNumber}`
        : `Return ${held.returnNumber}: this refund is ${formatINR(paid.amountPaise)}, not the ` +
            `${formatINR(approved.approvedAmountPaise)} approved, because the order's other ` +
            'returns or refunds changed after the approval: its units are priced as the order ' +
            'stands now.',
    );
  });

  it('offers no refund by hand while every unit left is in an open return', async () => {
    const actionsOf = async (order: PaidOrderFixture) =>
      ((await orderService.detailForAdmin(order.orderId)).allowedActions ?? []).map(
        (entry) => entry.action,
      );

    const order = await deliveredOrder(1);
    // G1: offered while the unit is with the customer.
    expect(await actionsOf(order)).toContain('REFUND');

    await raiseReturn(order, 1, ADMIN);
    expect(await actionsOf(order)).not.toContain('REFUND');
    await expect(
      refundService.request(order.orderNumber, byHand(order, 1), ADMIN),
    ).rejects.toMatchObject({ code: 'REFUND_UNITS_IN_RETURN', details: { available: 0 } });
  });

  it('refuses the retry of a failed refund by hand whose unit a return took meanwhile (the Part C sweep, class 2)', async () => {
    const order = await deliveredOrder(1);
    const { sku } = await prisma.orderItem.findUniqueOrThrow({ where: { id: order.itemId } });

    // A refund by hand of the only unit, refused by the provider: FAILED gives the unit back.
    const refund = await refundService.request(order.orderNumber, byHand(order, 1), ADMIN);
    await refundService.approve(refund.id, ADMIN);
    mock.setScenario('refund-failure');
    try {
      await expect(refundService.execute(refund.id, {}, ADMIN)).rejects.toMatchObject({
        code: 'REFUND_PROVIDER_FAILED',
      });
    } finally {
      mock.setScenario('success');
    }
    expect((await prisma.refund.findUniqueOrThrow({ where: { id: refund.id } })).status).toBe(
      'FAILED',
    );

    // The customer sends the unit back instead: staff raise a return for it.
    const held = await raiseReturn(order, 1, ADMIN);

    // Retried, the failed refund would pay for the unit the return holds: refused, naming it. The
    // execution route sends no lines, so the refusal names no request field.
    const retried = await refundService
      .execute(refund.id, {}, ADMIN)
      .catch((error: unknown) => error);
    expect(retried).toMatchObject({
      statusCode: 409,
      code: 'REFUND_UNITS_IN_RETURN',
      message:
        `1 unit of ${sku} is coming back in return ${held.returnNumber}: refund it through that ` +
        'return, or cancel that return first. None can be refunded here.',
      details: {
        returnId: held.id,
        returnNumber: held.returnNumber,
        requested: 1,
        available: 0,
        held: 1,
      },
    });
    expect((retried as { details: object }).details).not.toHaveProperty('field');
    const refused = await prisma.refund.findUniqueOrThrow({ where: { id: refund.id } });
    expect(refused).toMatchObject({
      status: 'FAILED',
      capacityReserved: false,
      executionLockedAt: null,
      providerRefundId: null,
    });
    const untouched = await prisma.order.findUniqueOrThrow({ where: { id: order.orderId } });
    expect(untouched.paidPaise).toBeGreaterThan(0);
    expect(untouched).toMatchObject({ refundedPaise: 0, refundReservedPaise: 0 });

    // The return refunds the unit, once.
    await approveAll(held.returnNumber);
    await returnService.markReceived(held.returnNumber, ADMIN);
    await returnService.inspect(
      held.returnNumber,
      {
        refundNow: false,
        items: [
          {
            returnItemId: held.items[0]!.id,
            qtyReceived: 1,
            condition: 'RESELLABLE',
            restock: false,
          },
        ],
      },
      ADMIN,
    );
    const completed = await returnService.complete(held.returnNumber, ADMIN);
    expect(completed.status).toBe('COMPLETED');
    const paid = await prisma.refund.findUniqueOrThrow({ where: { id: completed.refundId! } });
    expect(paid.amountPaise).toBeGreaterThan(0);
    expect(paid.amountPaise).toBe(completed.approvedAmountPaise);
  });
});

/* ---------------------------------------------- A-048: the order ends RETURNED */

describe('a completed return leaves the order RETURNED, and its refund the payment (A-048)', () => {
  const CHAIR = 'nilgiri-rocking-chair';

  beforeAll(async () => {
    await setStockForProduct(CHAIR, 900);
  });

  afterEach(() => vi.restoreAllMocks());

  /** Approve, receive, inspect and complete every unit of the return. */
  async function completeAll(returnNumber: string) {
    const approved = await approveAll(returnNumber);
    await returnService.markReceived(returnNumber, ADMIN);
    await returnService.inspect(
      returnNumber,
      {
        refundNow: false,
        items: approved.items.map((item) => ({
          returnItemId: item.id,
          qtyReceived: item.qtyApproved,
          condition: 'RESELLABLE' as const,
          restock: false,
        })),
      },
      ADMIN,
    );
    return returnService.complete(returnNumber, ADMIN);
  }

  const statusOf = async (orderId: string) => (await orderRepository.findById(orderId))!.status;

  it('is RETURNED once its last return completes, and REFUNDED once that refund is paid', async () => {
    // Three chairs are past the free-delivery threshold, so the goods are everything paid.
    const order = await placeAndPayOrder({ qty: 3, slug: CHAIR });
    for (const status of ['PROCESSING', 'READY_TO_SHIP', 'SHIPPED', 'DELIVERED'] as const) {
      await orderStateMachine.transition((await orderRepository.findById(order.orderId))!, status, {
        actorType: 'SYSTEM',
        note: 'fixture',
      });
    }
    const placed = (await orderRepository.findById(order.orderId))!;
    expect([placed.shippingPaise, placed.paidPaise > 0]).toEqual([0, true]);

    const completed = await completeAll((await raiseReturn(order, 3, ADMIN)).returnNumber);
    expect(await statusOf(order.orderId)).toBe('RETURNED');
    // The return names what its refund pays.
    const refund = await prisma.refund.findUniqueOrThrow({ where: { id: completed.refundId! } });
    expect(refund.amountPaise).toBeGreaterThan(0);
    expect(completed.refundedAmountPaise).toBe(refund.amountPaise);

    await refundService.approve(completed.refundId!, ADMIN);
    await refundService.execute(completed.refundId!);

    const refunded = (await orderRepository.findById(order.orderId))!;
    expect(refunded).toMatchObject({ status: 'RETURNED', paymentStatus: 'REFUNDED' });
    expect(refunded.refundedPaise).toBe(refunded.paidPaise);
  });

  it('stays RETURN_REQUESTED while another return is open, and is RETURNED when it completes', async () => {
    const order = await deliveredOrder(2);
    const first = await raiseReturn(order, 1, ADMIN);
    const second = await raiseReturn(order, 1, ADMIN);

    await completeAll(first.returnNumber);
    expect(await statusOf(order.orderId)).toBe('RETURN_REQUESTED');

    await completeAll(second.returnNumber);
    expect(await statusOf(order.orderId)).toBe('RETURNED');
  });

  it('takes a further return after one completed, and is RETURNED again when that one is rejected', async () => {
    const order = await deliveredOrder(3);
    await completeAll((await raiseReturn(order, 1, ADMIN)).returnNumber);
    expect(await statusOf(order.orderId)).toBe('RETURNED');

    const another = await raiseReturn(order, 1, ADMIN);
    expect(await statusOf(order.orderId)).toBe('RETURN_REQUESTED');

    await returnService.reject(another.returnNumber, { reason: 'Outside the policy' }, ADMIN);
    // Goods did come back on this order: it is not merely delivered.
    expect(await statusOf(order.orderId)).toBe('RETURNED');
  });

  it('completes nothing when the order cannot move to RETURNED with it (S1)', async () => {
    const order = await deliveredOrder(1);
    const request = await raiseReturn(order, 1, ADMIN);
    await approveAll(request.returnNumber);
    await returnService.markReceived(request.returnNumber, ADMIN);
    await returnService.inspect(
      request.returnNumber,
      {
        refundNow: false,
        items: [
          {
            returnItemId: request.items[0]!.id,
            qtyReceived: 1,
            condition: 'RESELLABLE',
            restock: false,
          },
        ],
      },
      ADMIN,
    );

    const real = auditService.recordStatusChangeIn.bind(auditService);
    let failed = false;
    vi.spyOn(auditService, 'recordStatusChangeIn').mockImplementation(async (tx, change) => {
      if (change.entity === 'Order' && !failed) {
        failed = true;
        throw new Error('the order could not be written');
      }
      return real(tx, change);
    });
    await expect(returnService.complete(request.returnNumber, ADMIN)).rejects.toThrow(
      'the order could not be written',
    );
    vi.restoreAllMocks();

    // Neither moved: the return is still being completed, the order still has it open.
    expect((await returnService.getByNumber(request.returnNumber)).status).toBe('COMPLETING');
    expect(await statusOf(order.orderId)).toBe('RETURN_REQUESTED');

    // The next completion, once the dead one's claim is stale, finishes both, with one refund.
    await prisma.returnRequest.update({
      where: { id: request.id },
      data: { updatedAt: new Date(Date.now() - 10 * 60_000) },
    });
    const finished = await returnService.complete(request.returnNumber, ADMIN);
    expect(finished.status).toBe('COMPLETED');
    expect(await statusOf(order.orderId)).toBe('RETURNED');
    expect(await prisma.refund.count({ where: { orderId: order.orderId } })).toBe(1);
  });
});
