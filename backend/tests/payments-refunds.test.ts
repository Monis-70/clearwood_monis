import { randomBytes } from 'node:crypto';

import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { payment as paymentDriver } from '../src/container';
import { ProviderCallError, type MockPaymentDriver } from '../src/drivers/payment';
import { passwordService } from '../src/modules/auth/password.service';
import { inventoryService } from '../src/modules/catalog-admin/inventory.service';

import { placeAndPayOrder, type PaidOrderFixture } from './helpers/paidOrder';
import { setStockForProduct } from './helpers/stock';

/**
 * Refund execution at its edges, driven through the admin refund API
 * (`/api/v1/admin/orders/:orderNumber/refunds`, `/refunds/:id/approve`, `/refunds/:id/execute`) and
 * read back through `/api/v1/admin/payments/attention`: an approval that comes too late, a retry
 * that must adopt rather than pay twice, partner reversals the provider times out or rejects, the
 * provider reversing transfers itself, and the queue that tells an operator what needs a person.
 *
 * Open findings this file deliberately does not pin (docs/AUDIT.md, fixed in Phase 3):
 *  - A-011: provider failures are injected at the driver boundary; nothing here asserts how the
 *    Razorpay driver classifies or retries a call.
 *  - A-018: for a reversal that timed out or was rejected, nothing is asserted about the transfer's
 *    reversal reservation or about later refunds on the same order.
 */

const app = createApp();
const API = '/api/v1';
const PASSWORD = 'Rosewood-Teak-2026';
const TAG = randomBytes(4).toString('hex');
const mock = paymentDriver as MockPaymentDriver;
const realCreateRefund = mock.createRefund.bind(mock);

const SLUG = 'nilgiri-rocking-chair';

interface AdminSession {
  cookie: string;
  csrf: string;
}

interface RefundRow {
  id: string;
  refundNumber: string;
  clientReference: string | null;
  amountPaise: number;
  status: string;
  providerRefundId: string | null;
  approvedAt: string | null;
  reversalStrategy: string;
}

interface AttentionQueue {
  refunds: {
    id: string;
    refundNumber: string;
    orderNumber: string;
    status: string;
    amountPaise: number;
    capacityHeldPaise: number;
    reason: string;
    canRetry: boolean;
  }[];
  reversals: {
    id: string;
    refundNumber: string | null;
    status: string;
    amountPaise: number;
    error: string | null;
    canRetry: boolean;
  }[];
  total: number;
}

let superAdmin: AdminSession;

/* ------------------------------------------------------------------ helpers */

function cookiesOf(response: request.Response): string[] {
  const raw = response.headers['set-cookie'];
  return Array.isArray(raw) ? raw : raw ? [raw] : [];
}

async function signIn(roleCode: string): Promise<AdminSession> {
  const email = `payments.refunds.${roleCode.toLowerCase()}.${TAG}@clearwood.local`;
  const role = await prisma.role.findUniqueOrThrow({ where: { code: roleCode } });
  const user = await prisma.adminUser.create({
    data: {
      email,
      name: `Refunds ${roleCode}`,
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

/** R3 - asserts the error envelope and hands back the message. */
function errorOf(response: request.Response, status: number, code: string): string {
  expect(response.status, JSON.stringify(response.body)).toBe(status);
  expect(response.body).toMatchObject({ success: false, error: { code } });
  const error = (response.body as { error: { message: string; traceId: unknown } }).error;
  expect(error.traceId).toEqual(expect.any(String));
  return error.message;
}

async function requestRefund(
  order: PaidOrderFixture,
  qty: number,
  extra: Record<string, unknown> = {},
): Promise<RefundRow> {
  const response = await as(superAdmin).post(
    `/orders/${encodeURIComponent(order.orderNumber)}/refunds`,
    { lines: [{ orderItemId: order.itemId, qty }], reason: 'CUSTOMER_REQUEST', ...extra },
  );
  return dataOf<RefundRow>(response, 201);
}

const approve = (refundId: string) => as(superAdmin).post(`/refunds/${refundId}/approve`, {});
const execute = (refundId: string) => as(superAdmin).post(`/refunds/${refundId}/execute`, {});

async function requestAndApprove(
  order: PaidOrderFixture,
  qty: number,
  extra: Record<string, unknown> = {},
): Promise<RefundRow> {
  const refund = await requestRefund(order, qty, extra);
  return dataOf<RefundRow>(await approve(refund.id));
}

function orderRow(id: string) {
  return prisma.order.findUniqueOrThrow({ where: { id } });
}

function transfersOf(orderId: string) {
  return prisma.paymentTransfer.findMany({
    where: { payment: { orderId } },
    orderBy: { createdAt: 'asc' },
  });
}

async function providerRefundsFor(orderId: string, clientReference: string) {
  const payment = await prisma.payment.findFirstOrThrow({ where: { orderId, status: 'CAPTURED' } });
  const held = await paymentDriver.fetchRefundsForPayment(payment.providerPaymentId!);
  return held.filter((refund) => refund.clientReference === clientReference);
}

async function attention(): Promise<AttentionQueue> {
  return dataOf<AttentionQueue>(await as(superAdmin).get('/payments/attention'));
}

beforeAll(async () => {
  mock.setScenario('success');
  mock.setReversesTransfersWithRefund(false);

  superAdmin = await signIn('SUPER_ADMIN');
  await setStockForProduct(SLUG, 400);
});

afterEach(() => {
  vi.restoreAllMocks();
  mock.setScenario('success');
  mock.setReversesTransfersWithRefund(false);
});

/* -------------------------------------------------------------- approval */

describe('approval', () => {
  it('treats a second approval as a no-op and refuses one after the refund was executed', async () => {
    const paid = await placeAndPayOrder({ qty: 2, slug: SLUG });
    const requested = await requestRefund(paid, 1);
    expect(requested.status).toBe('REQUESTED');

    const approved = dataOf<RefundRow>(await approve(requested.id));
    expect(approved.status).toBe('APPROVED');
    expect(approved.approvedAt).toEqual(expect.any(String));

    const again = dataOf<RefundRow>(await approve(requested.id));
    expect(again).toMatchObject({ status: 'APPROVED', approvedAt: approved.approvedAt });

    expect(dataOf<RefundRow>(await execute(requested.id)).status).toBe('PROCESSED');

    const late = errorOf(await approve(requested.id), 409, 'REFUND_NOT_APPROVABLE');
    expect(late).toContain('PROCESSED');

    const stored = await prisma.refund.findUniqueOrThrow({ where: { id: requested.id } });
    expect(stored.status).toBe('PROCESSED');
    expect(stored.approvedAt?.toISOString()).toBe(approved.approvedAt);
  });
});

/* ----------------------------------------------------- provider failures */

describe('a retry never pays the customer twice', () => {
  it('adopts the refund the provider already holds under the same reference', async () => {
    const paid = await placeAndPayOrder({ qty: 2, slug: SLUG });
    const refund = await requestAndApprove(paid, 1);

    // The provider records the refund, but what comes back to us is a rejection.
    vi.spyOn(mock, 'createRefund').mockImplementationOnce(async (providerPaymentId, input) => {
      await realCreateRefund(providerPaymentId, input);
      throw new ProviderCallError('TERMINAL', 'Request failed after it was accepted', {
        status: 400,
      });
    });
    errorOf(await execute(refund.id), 502, 'REFUND_PROVIDER_FAILED');

    const retried = dataOf<RefundRow>(await execute(refund.id));
    expect(retried.status).toBe('PROCESSED');

    const atProvider = await providerRefundsFor(paid.orderId, refund.clientReference!);
    expect(atProvider).toHaveLength(1);
    expect(retried.providerRefundId).toBe(atProvider[0]!.providerRefundId);

    expect(await orderRow(paid.orderId)).toMatchObject({
      refundedPaise: refund.amountPaise,
      refundReservedPaise: 0,
      paymentStatus: 'PARTIALLY_REFUNDED',
    });
  });

  it('still refunds, exactly once, when the provider cannot be searched first', async () => {
    const paid = await placeAndPayOrder({ qty: 2, slug: SLUG });
    const refund = await requestAndApprove(paid, 1);

    vi.spyOn(mock, 'fetchRefundsForPayment').mockRejectedValueOnce(
      new ProviderCallError('RETRYABLE', 'refund search unavailable'),
    );
    const executed = dataOf<RefundRow>(await execute(refund.id));

    expect(executed.status).toBe('PROCESSED');
    expect(await providerRefundsFor(paid.orderId, refund.clientReference!)).toHaveLength(1);
    expect((await orderRow(paid.orderId)).refundedPaise).toBe(refund.amountPaise);
  });

  it('keeps a completed refund when putting its units back on sale fails', async () => {
    const paid = await placeAndPayOrder({ qty: 2, slug: SLUG });
    const refund = await requestAndApprove(paid, 1, { restock: true });

    vi.spyOn(inventoryService, 'adjust').mockRejectedValueOnce(new Error('variant row is locked'));
    const executed = dataOf<RefundRow>(await execute(refund.id));

    expect(executed.status).toBe('PROCESSED');
    expect(await orderRow(paid.orderId)).toMatchObject({
      refundedPaise: refund.amountPaise,
      paymentStatus: 'PARTIALLY_REFUNDED',
    });
    expect(await providerRefundsFor(paid.orderId, refund.clientReference!)).toHaveLength(1);
  });
});

/* -------------------------------------------------------------- reversals */

describe("taking a partner's share back", () => {
  it('keeps the refund when a reversal times out, and parks the reversal for verification', async () => {
    const paid = await placeAndPayOrder({ qty: 2, slug: SLUG });
    const refund = await requestAndApprove(paid, 1);

    mock.setScenario('reversal-timeout');
    const executed = dataOf<RefundRow>(await execute(refund.id));
    mock.setScenario('success');

    // The customer has their money; the partner's share is what is in doubt.
    expect(executed.status).toBe('PROCESSED');
    expect((await orderRow(paid.orderId)).refundedPaise).toBe(refund.amountPaise);

    const reversals = await prisma.transferReversal.findMany({ where: { refundId: refund.id } });
    expect(reversals.length).toBeGreaterThan(0);
    for (const reversal of reversals) {
      expect(reversal).toMatchObject({
        status: 'PENDING_VERIFICATION',
        providerReversalId: null,
        errorDescription: 'Simulated timeout during reversal',
      });
    }
    // An unconfirmed reversal took nothing from the partner.
    for (const transfer of await transfersOf(paid.orderId)) {
      expect(transfer.reversedPaise).toBe(0);
    }

    const queue = await attention();
    for (const reversal of reversals) {
      expect(queue.reversals).toContainEqual(
        expect.objectContaining({
          kind: 'REVERSAL_UNVERIFIED',
          orderId: paid.orderId,
          id: reversal.id,
          refundNumber: refund.refundNumber,
          status: 'PENDING_VERIFICATION',
          amountPaise: reversal.amountPaise,
          error: 'Simulated timeout during reversal',
          canRetry: false,
        }),
      );
    }
  });

  it('records a reversal the provider rejects as FAILED and offers it for a retry', async () => {
    const paid = await placeAndPayOrder({ qty: 2, slug: SLUG });
    const refund = await requestAndApprove(paid, 1);

    vi.spyOn(mock, 'reverseTransfer').mockRejectedValue(
      new ProviderCallError('TERMINAL', 'The linked account balance is too low', { status: 400 }),
    );
    const executed = dataOf<RefundRow>(await execute(refund.id));
    expect(executed.status).toBe('PROCESSED');

    const reversals = await prisma.transferReversal.findMany({ where: { refundId: refund.id } });
    expect(reversals.length).toBeGreaterThan(0);
    expect(reversals.every((reversal) => reversal.status === 'FAILED')).toBe(true);

    const queue = await attention();
    for (const reversal of reversals) {
      expect(queue.reversals).toContainEqual(
        expect.objectContaining({
          id: reversal.id,
          status: 'FAILED',
          error: 'The linked account balance is too low',
          canRetry: true,
        }),
      );
    }

    // A-018 - staff retry it once Razorpay takes it; a repeated click replays the first answer.
    vi.restoreAllMocks();
    const first = reversals[0]!;
    const key = `reversal-retry-${first.id}`;
    const retried = dataOf<{ id: string; status: string; providerReversalId: string | null }>(
      await as(superAdmin).post(`/reversals/${first.id}/retry`).set('Idempotency-Key', key),
    );
    expect(retried).toMatchObject({
      id: first.id,
      status: 'PROCESSED',
      providerReversalId: expect.any(String),
    });
    const replay = await as(superAdmin)
      .post(`/reversals/${first.id}/retry`)
      .set('Idempotency-Key', key);
    expect(replay.headers['idempotent-replay']).toBe('true');
    expect((replay.body as { data: unknown }).data).toEqual(retried);
    errorOf(
      await as(superAdmin).post(`/reversals/${first.id}/retry`),
      409,
      'REVERSAL_NOT_RETRYABLE',
    );
  });

  it("records the provider's own reversals on the rows an earlier attempt wrote, never beside them", async () => {
    const paid = await placeAndPayOrder({ qty: 1, slug: SLUG });
    const refund = await requestAndApprove(paid, 1, { includeShipping: true });
    const transfers = await transfersOf(paid.orderId);
    expect(transfers.length).toBeGreaterThan(1);

    // First attempt: we planned our own reversals, and the provider turned the refund down.
    vi.spyOn(mock, 'createRefund').mockRejectedValueOnce(
      new ProviderCallError('TERMINAL', 'Refund rejected', { status: 400 }),
    );
    errorOf(await execute(refund.id), 502, 'REFUND_PROVIDER_FAILED');
    const intents = await prisma.transferReversal.findMany({ where: { refundId: refund.id } });
    expect(intents).toHaveLength(transfers.length);

    // Second attempt, against a provider that reverses linked-account transfers itself.
    mock.setReversesTransfersWithRefund(true);
    const retried = dataOf<RefundRow>(await execute(refund.id));
    expect(retried).toMatchObject({ status: 'PROCESSED', reversalStrategy: 'PROVIDER' });

    const reversals = await prisma.transferReversal.findMany({ where: { refundId: refund.id } });
    expect(reversals.map((row) => row.id).sort()).toEqual(intents.map((row) => row.id).sort());
    for (const reversal of reversals) {
      expect(reversal.status).toBe('PROCESSED');
      expect(reversal.providerReversalId).toEqual(expect.any(String));
    }
    expect(reversals.reduce((sum, row) => sum + row.amountPaise, 0)).toBe(refund.amountPaise);

    for (const transfer of await transfersOf(paid.orderId)) {
      expect(transfer.reversedPaise).toBe(transfer.amountPaise);
    }
    expect(await orderRow(paid.orderId)).toMatchObject({
      refundedPaise: paid.paidPaise,
      paymentStatus: 'REFUNDED',
    });
  });
});

/* --------------------------------------------------------- attention queue */

describe('the needs-attention queue', () => {
  it('tells the operator why each stuck refund needs a person, and which may be retried', async () => {
    const paid = await placeAndPayOrder({ qty: 3, slug: SLUG });
    const stuck = await requestAndApprove(paid, 1);
    const unverified = await requestAndApprove(paid, 1);
    const rejected = await requestAndApprove(paid, 1);

    // A worker died holding the execution lock an hour ago.
    await prisma.refund.update({
      where: { id: stuck.id },
      data: {
        status: 'PROCESSING',
        executionLockedAt: new Date(Date.now() - 3_600_000),
        executionAttempt: 1,
      },
    });
    // An outcome nobody could confirm, recorded without holding capacity.
    await prisma.refund.update({
      where: { id: unverified.id },
      data: { status: 'PENDING_VERIFICATION', errorDescription: 'Unverified: socket hang up' },
    });
    // The provider considered the refund and said no.
    vi.spyOn(mock, 'createRefund').mockRejectedValueOnce(
      new ProviderCallError('TERMINAL', 'Refund amount exceeds the refundable balance', {
        status: 400,
      }),
    );
    errorOf(await execute(rejected.id), 502, 'REFUND_PROVIDER_FAILED');

    const queue = await attention();
    const entry = (id: string) => queue.refunds.find((row) => row.id === id);

    expect(entry(stuck.id)).toMatchObject({
      status: 'PROCESSING',
      orderNumber: paid.orderNumber,
      refundNumber: stuck.refundNumber,
      capacityHeldPaise: 0,
      canRetry: false,
    });
    expect(entry(stuck.id)?.reason).toMatch(/locked longer than the timeout/);

    expect(entry(unverified.id)).toMatchObject({
      status: 'PENDING_VERIFICATION',
      capacityHeldPaise: 0,
      canRetry: false,
    });
    expect(entry(unverified.id)?.reason).toMatch(/Verify it before doing anything else/);

    expect(entry(rejected.id)).toMatchObject({
      status: 'FAILED',
      amountPaise: rejected.amountPaise,
      capacityHeldPaise: 0,
      reason: 'Refund amount exceeds the refundable balance',
      canRetry: true,
    });
    expect(queue.total).toBeGreaterThanOrEqual(3);
  });
});

/* ---------------------------------------------------------- the audit trail */

describe('an admin money action that reaches Razorpay is audited whatever its outcome', () => {
  async function superAdminId(): Promise<string> {
    const email = `payments.refunds.super_admin.${TAG}@clearwood.local`;
    return (await prisma.adminUser.findUniqueOrThrow({ where: { email } })).id;
  }

  async function auditRows(entity: string, entityId: string) {
    const rows = await prisma.auditLog.findMany({
      where: { entity, entityId },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((row) => ({
      actorId: row.actorId,
      severity: row.severity,
      meta: row.meta ? (JSON.parse(row.meta) as Record<string, unknown>) : null,
    }));
  }

  it('names who executed a refund Razorpay never answered, or refused', async () => {
    const paid = await placeAndPayOrder({ qty: 2, slug: SLUG });
    const unanswered = await requestAndApprove(paid, 1);
    const refused = await requestAndApprove(paid, 1);

    vi.spyOn(mock, 'createRefund')
      .mockRejectedValueOnce(new ProviderCallError('UNKNOWN', 'socket hang up'))
      .mockRejectedValueOnce(
        new ProviderCallError('TERMINAL', 'Refund amount exceeds the refundable balance', {
          status: 400,
        }),
      );
    errorOf(await execute(unanswered.id), 502, 'REFUND_PENDING_VERIFICATION');
    errorOf(await execute(refused.id), 502, 'REFUND_PROVIDER_FAILED');

    const actorId = await superAdminId();
    expect(await auditRows('Refund', unanswered.id)).toContainEqual({
      actorId,
      severity: 'CRITICAL',
      meta: { outcome: 'FAILED', error: { status: 502, code: 'REFUND_PENDING_VERIFICATION' } },
    });
    expect(await auditRows('Refund', refused.id)).toContainEqual({
      actorId,
      severity: 'CRITICAL',
      meta: { outcome: 'FAILED', error: { status: 502, code: 'REFUND_PROVIDER_FAILED' } },
    });
  });

  it('names who retried a reversal when Razorpay could not be read back first', async () => {
    const paid = await placeAndPayOrder({ qty: 2, slug: SLUG });
    const refund = await requestAndApprove(paid, 1);
    vi.spyOn(mock, 'reverseTransfer').mockRejectedValue(
      new ProviderCallError('TERMINAL', 'The linked account balance is too low', { status: 400 }),
    );
    expect(dataOf<RefundRow>(await execute(refund.id)).status).toBe('PROCESSED');
    vi.restoreAllMocks();

    const failed = await prisma.transferReversal.findFirstOrThrow({
      where: { refundId: refund.id, status: 'FAILED' },
    });
    vi.spyOn(mock, 'fetchReversals').mockRejectedValueOnce(
      new ProviderCallError('RETRYABLE', 'Razorpay could not be reached'),
    );
    errorOf(
      await as(superAdmin).post(`/reversals/${failed.id}/retry`),
      502,
      'PAYMENT_PROVIDER_UNAVAILABLE',
    );

    expect(await auditRows('TransferReversal', failed.id)).toContainEqual({
      actorId: await superAdminId(),
      severity: 'INFO',
      meta: { outcome: 'FAILED', error: { status: 502, code: 'PAYMENT_PROVIDER_UNAVAILABLE' } },
    });
  });
});
