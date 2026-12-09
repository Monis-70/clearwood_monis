import { createHmac, randomBytes } from 'node:crypto';

import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { LedgerCheckDto } from '@shared/types/order';

import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { payment as paymentDriver } from '../src/container';
import {
  MOCK_WEBHOOK_SECRET,
  ProviderCallError,
  type MockPaymentDriver,
} from '../src/drivers/payment';
import { passwordService } from '../src/modules/auth/password.service';
import { paymentAdminService } from '../src/modules/payments/paymentAdmin.service';

import { processFollowUps } from './helpers/followUps';
import {
  Shopper,
  placeAndPayOrder,
  recordAmountOnlyRefunds,
  type PaidOrderFixture,
} from './helpers/paidOrder';
import { setStockForProduct } from './helpers/stock';
import { processWebhooks } from './helpers/webhooks';

/**
 * The reconciliation sweep (`POST /api/v1/admin/orders/reconcile`), the safety net that asks the
 * provider before deciding anything: expired checkouts are confirmed when the provider has the
 * money and released when it does not, and refunds whose outcome nobody could confirm are resolved
 * against what the provider actually holds.
 *
 * Open findings this file deliberately does not pin (docs/AUDIT.md, all fixed in Phase 3):
 *  - A-018: adopting a provider refund is asserted for `processed` refunds only, and nothing is
 *    asserted about transfer reversals on that path.
 *  - A-034: every sweep here runs alone; overlapping runs are not exercised.
 * A-015 (a `paid` or `attempted` Razorpay order) is pinned in `razorpay-flows.test.ts`.
 */

const app = createApp();
const API = '/api/v1';
const PASSWORD = 'Rosewood-Teak-2026';
const TAG = randomBytes(4).toString('hex');
const mock = paymentDriver as MockPaymentDriver;

const UNPAID_SLUG = 'ashoka-nesting-table-set';
const PAID_SLUG = 'arjun-wingback-lounge-chair';

const ADDRESS = {
  fullName: 'Sweep Buyer',
  phone: '919810000654',
  line1: '8 Lavelle Road',
  city: 'Bengaluru',
  state: 'Karnataka',
  stateCode: 'KA',
  pincode: '560001',
};

interface AdminSession {
  cookie: string;
  csrf: string;
}

interface PlacedOrder {
  orderId: string;
  orderNumber: string;
  providerOrderId: string;
  amountPaise: number;
}

interface ReconciliationReport {
  scanned: number;
  confirmed: number;
  released: number;
  expired: number;
  waiting: number;
  unreachable: number;
  capturedWithoutTransfers: string[];
  allocationMismatches: string[];
  orphanReservations: number;
}

interface RefundRow {
  id: string;
  refundNumber: string;
  clientReference: string | null;
  amountPaise: number;
  status: string;
}

let superAdmin: AdminSession;
let orderManager: AdminSession;

/* ------------------------------------------------------------------ helpers */

function cookiesOf(response: request.Response): string[] {
  const raw = response.headers['set-cookie'];
  return Array.isArray(raw) ? raw : raw ? [raw] : [];
}

async function signIn(roleCode: string): Promise<AdminSession> {
  const email = `payments.sweep.${roleCode.toLowerCase()}.${TAG}@clearwood.local`;
  const role = await prisma.role.findUniqueOrThrow({ where: { code: roleCode } });
  const user = await prisma.adminUser.create({
    data: {
      email,
      name: `Sweep ${roleCode}`,
      passwordHash: await passwordService.hash(PASSWORD),
      status: 'ACTIVE',
    },
  });
  await prisma.adminUserRole.create({ data: { adminUserId: user.id, roleId: role.id } });

  const login = await request(app)
    .post(`${API}/admin/auth/login`)
    .send({ email, password: PASSWORD });
  expect(login.status, JSON.stringify(login.body)).toBe(200);

  const cookies = cookiesOf(login);
  return {
    cookie: cookies.map((cookie) => cookie.split(';')[0]).join('; '),
    csrf:
      cookies
        .find((cookie) => cookie.startsWith('cw_adm_csrf='))
        ?.split(';')[0]
        ?.split('=')[1] ?? '',
  };
}

function as(session: AdminSession) {
  return {
    get: (path: string) => request(app).get(`${API}/admin${path}`).set('Cookie', session.cookie),
    post: (path: string, body: object = {}) =>
      request(app)
        .post(`${API}/admin${path}`)
        .set('Cookie', session.cookie)
        .set('X-CSRF-Token', session.csrf)
        .send(body),
  };
}

/** R3 - asserts the success envelope and hands back `data`. */
function dataOf<T>(response: request.Response, status = 200): T {
  expect(response.status, JSON.stringify(response.body)).toBe(status);
  expect(response.body).toMatchObject({ success: true });
  return (response.body as { data: T }).data;
}

/** R3 - asserts the error envelope, code and trace id. */
function expectError(response: request.Response, status: number, code: string): void {
  expect(response.status, JSON.stringify(response.body)).toBe(status);
  expect(response.body).toMatchObject({ success: false, error: { code } });
  expect((response.body as { error: { traceId: unknown } }).error.traceId).toEqual(
    expect.any(String),
  );
}

async function reconcile(): Promise<ReconciliationReport> {
  return dataOf<ReconciliationReport>(await as(orderManager).post('/orders/reconcile', {}));
}

let eventSequence = 0;

/** A signed provider event, delivered the way Razorpay delivers it. */
async function deliverEvent(
  eventType: string,
  entity: Record<string, unknown>,
): Promise<{ status: string }> {
  eventSequence += 1;
  const hook = mock.buildWebhook(eventType, entity, { eventId: `evt_${TAG}_${eventSequence}` });
  // Signed with the webhook secret over the exact bytes sent, as the provider does.
  const signature = createHmac('sha256', MOCK_WEBHOOK_SECRET).update(hook.body).digest('hex');
  const response = await request(app)
    .post(`${API}/webhooks/razorpay`)
    .set('Content-Type', 'application/json')
    .set('X-Razorpay-Signature', signature)
    .set('X-Razorpay-Event-Id', hook.eventId)
    .send(hook.body.toString('utf8'));
  const ack = dataOf<{ status: string; eventId: string }>(response);
  // A-033 - the route stores it; the worker's next run processes it.
  return (await processWebhooks()).get(ack.eventId) ?? ack;
}

/** Cart to an unpaid RAZORPAY order, holding one unit; nothing is paid yet. */
async function placeOrder(slug: string): Promise<PlacedOrder> {
  const shopper = new Shopper();
  const product = await prisma.product.findUniqueOrThrow({
    where: { slug },
    include: { variants: { where: { deletedAt: null }, take: 1 } },
  });

  const added = await shopper.post('/cart/items', {
    productId: product.id,
    variantId: product.variants[0]?.id ?? null,
    qty: 1,
  });
  expect(added.status, JSON.stringify(added.body)).toBeLessThan(300);

  const init = await shopper.post('/checkout/init', {
    contact: { email: `sweep.buyer.${TAG}@example.com`, phone: ADDRESS.phone },
    shippingAddress: ADDRESS,
    sameAsShipping: true,
  });
  const session = dataOf<{ id: string }>(init, 201);

  const placed = await shopper.post(`/checkout/${session.id}/place`, {
    paymentProvider: 'RAZORPAY',
  });
  return dataOf<PlacedOrder>(placed, 201);
}

/** The payment window lapses; a test cannot wait out CHECKOUT_HOLD_MINUTES. */
async function lapse(orderId: string): Promise<void> {
  await prisma.order.update({
    where: { id: orderId },
    data: { expiresAt: new Date(Date.now() - 60_000) },
  });
}

function anHourAgo(): Date {
  return new Date(Date.now() - 3_600_000);
}

function orderRow(id: string) {
  return prisma.order.findUniqueOrThrow({ where: { id } });
}

function heldUnits(orderId: string) {
  return prisma.stockReservation.count({ where: { orderId, status: 'RESERVED' } });
}

async function reservedQtyOf(variantId: string): Promise<number> {
  const variant = await prisma.productVariant.findUniqueOrThrow({
    where: { id: variantId },
    select: { reservedQty: true },
  });
  return variant.reservedQty;
}

async function reversalReservedOn(orderId: string): Promise<number> {
  const transfers = await prisma.paymentTransfer.findMany({
    where: { payment: { orderId } },
    select: { reversalReservedPaise: true },
  });
  return transfers.reduce((sum, transfer) => sum + transfer.reversalReservedPaise, 0);
}

function capturedPaymentOf(orderId: string) {
  return prisma.payment.findFirstOrThrow({ where: { orderId, status: 'CAPTURED' } });
}

async function requestAndApprove(order: PaidOrderFixture, qty: number): Promise<RefundRow> {
  const requested = await as(superAdmin).post(
    `/orders/${encodeURIComponent(order.orderNumber)}/refunds`,
    { lines: [{ orderItemId: order.itemId, qty }], reason: 'CUSTOMER_REQUEST' },
  );
  const refund = dataOf<RefundRow>(requested, 201);
  return dataOf<RefundRow>(await as(superAdmin).post(`/refunds/${refund.id}/approve`, {}));
}

/** Executes a refund whose provider call dies without saying whether the provider got it. */
async function executeWithUnknownOutcome(refund: RefundRow): Promise<void> {
  vi.spyOn(mock, 'createRefund').mockRejectedValueOnce(
    new ProviderCallError('UNKNOWN', 'socket hang up'),
  );
  expectError(
    await as(superAdmin).post(`/refunds/${refund.id}/execute`, {}),
    502,
    'REFUND_PENDING_VERIFICATION',
  );
  expect(await prisma.refund.findUniqueOrThrow({ where: { id: refund.id } })).toMatchObject({
    status: 'PENDING_VERIFICATION',
    capacityReserved: true,
  });
}

beforeAll(async () => {
  mock.setScenario('success');
  mock.setReversesTransfersWithRefund(false);

  superAdmin = await signIn('SUPER_ADMIN');
  orderManager = await signIn('ORDER_MANAGER');

  await setStockForProduct(UNPAID_SLUG, 300);
  await setStockForProduct(PAID_SLUG, 300);
});

afterEach(() => {
  vi.restoreAllMocks();
  mock.setScenario('success');
  mock.setPermissiveRefunds(false);
});

/* --------------------------------------------------------- expired orders */

describe('the sweep of expired checkouts asks the provider first', () => {
  it('expires an unpaid order the provider holds no payment for, and gives its unit back', async () => {
    const order = await placeOrder(UNPAID_SLUG);
    const hold = await prisma.stockReservation.findFirstOrThrow({
      where: { orderId: order.orderId, status: 'RESERVED' },
    });
    const reservedWhileHeld = await reservedQtyOf(hold.variantId);
    expect(reservedWhileHeld).toBeGreaterThanOrEqual(hold.qty);
    await lapse(order.orderId);

    const report = await reconcile();
    expect(report).toMatchObject({ expired: 1, released: 1, confirmed: 0 });
    expect(report.scanned).toBeGreaterThanOrEqual(1);

    expect(await orderRow(order.orderId)).toMatchObject({
      status: 'EXPIRED',
      paymentStatus: 'EXPIRED',
      paidPaise: 0,
    });
    expect(await heldUnits(order.orderId)).toBe(0);
    expect(await reservedQtyOf(hold.variantId)).toBe(reservedWhileHeld - hold.qty);
    expect(
      await prisma.orderStatusHistory.count({
        where: { orderId: order.orderId, toStatus: 'EXPIRED' },
      }),
    ).toBe(1);
  });

  it('confirms an expired order the provider reports paid, once an authorisation named the payment', async () => {
    const order = await placeOrder(UNPAID_SLUG);
    const { providerPaymentId } = mock.simulateCheckout(order.providerOrderId);

    // No verify call and no capture webhook ever arrived; only the authorisation did.
    const authorised = await deliverEvent('payment.authorized', {
      id: providerPaymentId,
      entity: 'payment',
      order_id: order.providerOrderId,
      amount: order.amountPaise,
      status: 'authorized',
    });
    expect(authorised.status).toBe('PROCESSED');
    await lapse(order.orderId);

    const report = await reconcile();
    expect(report).toMatchObject({ confirmed: 1, expired: 0, released: 0 });
    expect(report.capturedWithoutTransfers).not.toContain(order.orderId);

    expect(await orderRow(order.orderId)).toMatchObject({
      status: 'CONFIRMED',
      paymentStatus: 'CAPTURED',
      paidPaise: order.amountPaise,
    });
    expect(await capturedPaymentOf(order.orderId)).toMatchObject({ providerPaymentId });
    expect(await heldUnits(order.orderId)).toBe(0);
    expect(
      await prisma.inventoryLedger.count({
        where: { refType: 'ORDER', refId: order.orderId, reason: 'ORDER_FULFILLED' },
      }),
    ).toBe(1);
  });

  it('leaves an expired order and its hold alone while the provider cannot be reached', async () => {
    const order = await placeOrder(UNPAID_SLUG);
    await lapse(order.orderId);

    const realFetchOrder = mock.fetchOrder.bind(mock);
    vi.spyOn(mock, 'fetchOrder').mockImplementation(async (providerOrderId) => {
      if (providerOrderId === order.providerOrderId) {
        throw new ProviderCallError('RETRYABLE', 'connect ECONNREFUSED');
      }
      return realFetchOrder(providerOrderId);
    });

    const blind = await reconcile();
    expect(blind).toMatchObject({ expired: 0, confirmed: 0 });
    expect(blind.unreachable).toBeGreaterThanOrEqual(1);
    expect(await orderRow(order.orderId)).toMatchObject({
      status: 'PENDING_PAYMENT',
      paymentStatus: 'PENDING',
    });
    expect(await heldUnits(order.orderId)).toBe(1);

    // Once the provider answers again, the next sweep decides.
    vi.restoreAllMocks();
    const next = await reconcile();
    expect(next.expired).toBe(1);
    expect(await orderRow(order.orderId)).toMatchObject({ status: 'EXPIRED' });
    expect(await heldUnits(order.orderId)).toBe(0);
  });
});

/* ------------------------------------------------------ refund verification */

describe('refunds nobody could confirm are resolved against the provider', () => {
  it('releases what an unverified refund held once the provider shows it never had it', async () => {
    const paid = await placeAndPayOrder({ qty: 2, slug: PAID_SLUG });
    const refund = await requestAndApprove(paid, 1);
    await executeWithUnknownOutcome(refund);

    expect(await orderRow(paid.orderId)).toMatchObject({
      refundReservedPaise: refund.amountPaise,
      refundedPaise: 0,
    });
    expect(await reversalReservedOn(paid.orderId)).toBe(refund.amountPaise);

    await reconcile();

    const resolved = await prisma.refund.findUniqueOrThrow({ where: { id: refund.id } });
    expect(resolved).toMatchObject({
      status: 'FAILED',
      capacityReserved: false,
      executionLockedAt: null,
      errorDescription: 'Verified with the provider: no refund was created',
    });
    expect(resolved.failedAt).not.toBeNull();
    expect(await orderRow(paid.orderId)).toMatchObject({
      refundReservedPaise: 0,
      refundedPaise: 0,
    });
    expect(await reversalReservedOn(paid.orderId)).toBe(0);

    // The capacity is genuinely back: the same unit can now be refunded for real.
    const retry = await requestAndApprove(paid, 1);
    const executed = dataOf<RefundRow>(
      await as(superAdmin).post(`/refunds/${retry.id}/execute`, {}),
    );
    expect(executed.status).toBe('PROCESSED');
    expect((await orderRow(paid.orderId)).refundedPaise).toBe(retry.amountPaise);
  });

  it('leaves an unverified refund exactly as it is while the provider cannot be searched', async () => {
    const paid = await placeAndPayOrder({ qty: 2, slug: PAID_SLUG });
    const refund = await requestAndApprove(paid, 1);
    await executeWithUnknownOutcome(refund);
    const held = await prisma.refund.findUniqueOrThrow({ where: { id: refund.id } });

    vi.spyOn(mock, 'fetchRefundsForPayment').mockRejectedValue(
      new ProviderCallError('RETRYABLE', 'refund search unavailable'),
    );
    await reconcile();

    expect(await prisma.refund.findUniqueOrThrow({ where: { id: refund.id } })).toMatchObject({
      status: 'PENDING_VERIFICATION',
      capacityReserved: true,
      version: held.version,
    });
    expect((await orderRow(paid.orderId)).refundReservedPaise).toBe(refund.amountPaise);

    vi.restoreAllMocks();
    await reconcile();

    expect(await prisma.refund.findUniqueOrThrow({ where: { id: refund.id } })).toMatchObject({
      status: 'FAILED',
      capacityReserved: false,
    });
    expect((await orderRow(paid.orderId)).refundReservedPaise).toBe(0);
  });

  it('books a refund the provider processed after its worker died, even one that never reserved capacity', async () => {
    const paid = await placeAndPayOrder({ qty: 2, slug: PAID_SLUG });
    const refund = await requestAndApprove(paid, 1);
    const payment = await capturedPaymentOf(paid.orderId);

    // A worker claimed it, the provider took it, and the worker died before writing anything back.
    await prisma.refund.update({
      where: { id: refund.id },
      data: { status: 'PROCESSING', executionLockedAt: anHourAgo(), executionAttempt: 1 },
    });
    const atProvider = await mock.createRefund(payment.providerPaymentId!, {
      amountPaise: refund.amountPaise,
      clientReference: refund.clientReference!,
      speed: 'NORMAL',
    });

    await reconcile();

    expect(await prisma.refund.findUniqueOrThrow({ where: { id: refund.id } })).toMatchObject({
      status: 'PROCESSED',
      providerRefundId: atProvider.providerRefundId,
      capacityConfirmed: true,
      executionLockedAt: null,
    });
    expect(await orderRow(paid.orderId)).toMatchObject({
      refundedPaise: refund.amountPaise,
      refundReservedPaise: 0,
      status: 'CONFIRMED',
      paymentStatus: 'PARTIALLY_REFUNDED',
    });
    expect(await prisma.orderItem.findUniqueOrThrow({ where: { id: paid.itemId } })).toMatchObject({
      refundedQty: 1,
    });
  });

  it('never books adopted refunds beyond what was paid, and the ledger check shows the gap', async () => {
    const paid = await placeAndPayOrder({ qty: 2, slug: PAID_SLUG });
    const share = Math.ceil(paid.paidPaise * 0.6);
    const refunds = await recordAmountOnlyRefunds(paid, 2, share);
    const payment = await capturedPaymentOf(paid.orderId);

    // Two workers died after a provider that refunds anything accepted 60 % each.
    mock.setPermissiveRefunds(true);
    for (const refund of refunds) {
      const stuck = await prisma.refund.update({
        where: { id: refund.id },
        data: { status: 'PROCESSING', executionLockedAt: anHourAgo(), executionAttempt: 1 },
      });
      await mock.createRefund(payment.providerPaymentId!, {
        amountPaise: share,
        clientReference: stuck.clientReference!,
        speed: 'NORMAL',
      });
    }
    mock.setPermissiveRefunds(false);

    await reconcile();

    const order = await orderRow(paid.orderId);
    expect(order.refundedPaise).toBe(share);
    expect(order.refundedPaise).toBeLessThanOrEqual(order.paidPaise);

    const rows = await prisma.refund.findMany({
      where: { id: { in: refunds.map((refund) => refund.id) } },
    });
    expect(rows.filter((row) => row.capacityConfirmed)).toHaveLength(1);

    const ledger = dataOf<LedgerCheckDto>(
      await as(orderManager).get(`/orders/${paid.orderId}/ledger-check`),
    );
    expect(ledger.ok).toBe(false);
    expect(ledger.checks).toContainEqual(
      expect.objectContaining({ name: 'processed_refunds_equal_order_refunded', ok: false }),
    );
  });
});

/* ------------------------------------------------------- Route transfers */

describe('the Route transfers the sweep repairs (A-040)', () => {
  it('never makes an order with nothing to transfer due again, so its confirmation is not sent twice (A-205 class)', async () => {
    // Placed while the admin's split switch is off: no linked account is owed anything, so the
    // order has no Route legs, and never will.
    const { splitEnabled } = await paymentAdminService.readSettings();
    await paymentAdminService.updateSettings({ splitEnabled: false });
    let paid: PaidOrderFixture;
    try {
      paid = await placeAndPayOrder({ qty: 1, slug: PAID_SLUG });
    } finally {
      await paymentAdminService.updateSettings({ splitEnabled });
    }
    expect(await prisma.splitAllocation.count({ where: { orderId: paid.orderId } })).toBe(0);
    const confirmation = { orderId: paid.orderId, event: 'ORDER_CONFIRMED' };
    expect(await prisma.notificationLog.count({ where: confirmation })).toBe(1);

    // RETENTION_NOTIFICATION_LOG_DAYS on, the purge has taken the email's log row.
    await prisma.notificationLog.deleteMany({ where: confirmation });

    const report = await reconcile();
    await processFollowUps();

    expect(await prisma.notificationLog.count({ where: confirmation })).toBe(0);
    expect((await orderRow(paid.orderId)).followUpAt).toBeNull();
    expect(report.capturedWithoutTransfers).not.toContain(paid.orderId);
  });

  it('lists an order whose legs this server cannot make, and never makes it due for them', async () => {
    const paid = await placeAndPayOrder({ qty: 1, slug: PAID_SLUG });
    expect(
      await prisma.splitAllocation.count({
        where: { orderId: paid.orderId, amountPaise: { gt: 0 } },
      }),
    ).toBeGreaterThan(0);
    // Its legs were never made, and this server's driver cannot make them.
    await prisma.paymentTransfer.deleteMany({ where: { payment: { orderId: paid.orderId } } });
    vi.spyOn(mock, 'capabilities').mockReturnValue({
      ...mock.capabilities(),
      supportsSplit: false,
    });

    const report = await reconcile();

    expect((await orderRow(paid.orderId)).followUpAt).toBeNull();
    expect(report.capturedWithoutTransfers).toContain(paid.orderId);
  });
});
