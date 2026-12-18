import { randomBytes } from 'node:crypto';

import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../src/app';
import { env } from '../src/config/env';
import { prisma } from '../src/config/prisma';
import { passwordService } from '../src/modules/auth/password.service';

import { placeAndPayOrder } from './helpers/paidOrder';
import { setStockForProduct } from './helpers/stock';

/**
 * The payout side of the admin panel: split accounts (who can be paid) and split rules (who gets
 * what), driven through `/api/v1/admin/payments/*` the way the admin console calls them.
 *
 * These rows decide where money goes, so the guards are the point: one primary account, no two
 * admins silently overwriting each other (`version`), no rule paying an account that does not exist
 * or is switched off, one active REMAINDER rule, and no write without `payment.*.update`.
 */

const app = createApp();
const API = '/api/v1';
const PASSWORD = 'Rosewood-Teak-2026';
const TAG = randomBytes(4).toString('hex');

interface AdminSession {
  cookie: string;
  csrf: string;
}

interface SplitAccount {
  id: string;
  key: string;
  name: string;
  providerAccountId: string;
  isActive: boolean;
  isPrimary: boolean;
  notes: string | null;
  version: number;
}

interface SplitRule {
  id: string;
  code: string;
  name: string;
  scope: string;
  mode: string;
  valuePaise: number | null;
  valueBp: number | null;
  recipientKey: string;
  priority: number;
  isActive: boolean;
  version: number;
}

interface PageMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  hasNext: boolean;
}

let superAdmin: AdminSession;
let admin: AdminSession;

/* ------------------------------------------------------------------ helpers */

function cookiesOf(response: request.Response): string[] {
  const raw = response.headers['set-cookie'];
  return Array.isArray(raw) ? raw : raw ? [raw] : [];
}

async function signIn(roleCode: string): Promise<AdminSession> {
  const email = `payments.admin.${roleCode.toLowerCase()}.${TAG}@clearwood.local`;
  const role = await prisma.role.findUniqueOrThrow({ where: { code: roleCode } });
  const user = await prisma.adminUser.create({
    data: {
      email,
      name: `Payouts ${roleCode}`,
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
  const write = (test: request.Test, body: object) =>
    test.set('Cookie', session.cookie).set('X-CSRF-Token', session.csrf).send(body);

  return {
    get: (path: string) =>
      request(app).get(`${API}/admin/payments${path}`).set('Cookie', session.cookie),
    post: (path: string, body: object) =>
      write(request(app).post(`${API}/admin/payments${path}`), body),
    patch: (path: string, body: object) =>
      write(request(app).patch(`${API}/admin/payments${path}`), body),
    delete: (path: string) => write(request(app).delete(`${API}/admin/payments${path}`), {}),
  };
}

/** R3 - asserts the success envelope and hands back `data`. */
function dataOf<T>(response: request.Response, status = 200): T {
  expect(response.status, JSON.stringify(response.body)).toBe(status);
  expect(response.body).toMatchObject({ success: true });
  return (response.body as { data: T }).data;
}

/** R3 - asserts the error envelope and hands back the error. */
function errorOf(
  response: request.Response,
  status: number,
  code: string,
): { message: string; details: Record<string, unknown> | null } {
  expect(response.status, JSON.stringify(response.body)).toBe(status);
  expect(response.body).toMatchObject({ success: false, error: { code } });
  const error = (
    response.body as { error: { message: string; details: unknown; traceId: unknown } }
  ).error;
  expect(error.traceId).toEqual(expect.any(String));
  return { message: error.message, details: error.details as Record<string, unknown> | null };
}

async function listAccounts(session: AdminSession = superAdmin): Promise<SplitAccount[]> {
  return dataOf<SplitAccount[]>(await as(session).get('/split-accounts'));
}

async function createAccount(
  prefix: string,
  extra: Record<string, unknown> = {},
): Promise<SplitAccount> {
  const response = await as(superAdmin).post('/split-accounts', {
    key: `${prefix}_${TAG}`,
    name: `${prefix} workshop`,
    providerAccountId: `acc_test_${prefix.toLowerCase()}_${TAG}`,
    ...extra,
  });
  return dataOf<SplitAccount>(response, 201);
}

async function createRule(code: string, extra: Record<string, unknown> = {}): Promise<SplitRule> {
  const response = await as(superAdmin).post('/split-rules', {
    code: `${code}-${TAG}`,
    name: `Rule ${code}`,
    mode: 'FIXED',
    valuePaise: 25_000,
    recipientKey: 'PARTNER_A',
    priority: 50,
    isActive: false,
    ...extra,
  });
  return dataOf<SplitRule>(response, 201);
}

beforeAll(async () => {
  superAdmin = await signIn('SUPER_ADMIN');
  admin = await signIn('ADMIN');
});

/* -------------------------------------------------------------- accounts */

describe('split accounts', () => {
  it('creates a payout account under a normalised key, audits it and lists it after the primary', async () => {
    const created = await createAccount('polish', { notes: 'Finishing work on made-to-order' });

    expect(created).toMatchObject({
      key: `POLISH_${TAG.toUpperCase()}`,
      name: 'polish workshop',
      providerAccountId: `acc_test_polish_${TAG}`,
      isActive: true,
      isPrimary: false,
      notes: 'Finishing work on made-to-order',
      version: 0,
    });

    const accounts = await listAccounts();
    expect(accounts.find((account) => account.id === created.id)).toEqual(created);
    // The primary account always leads: it is the one the residue of every split goes to.
    expect(accounts[0]).toMatchObject({ key: 'PRIMARY', isPrimary: true });

    expect(
      await prisma.auditLog.findFirst({ where: { entity: 'SplitAccount', entityId: created.id } }),
    ).toMatchObject({ action: 'CREATE', severity: 'CRITICAL' });
  });

  it('refuses a second account under a key that is already taken', async () => {
    const first = await createAccount('carving');

    const second = await as(superAdmin).post('/split-accounts', {
      key: first.key.toLowerCase(),
      name: 'Another carving workshop',
      providerAccountId: `acc_test_other_${TAG}`,
    });

    const conflict = errorOf(second, 409, 'CONFLICT');
    expect(conflict.message).toContain(first.key);
    expect(conflict.details).toMatchObject({ field: 'key' });
    expect(await prisma.splitAccount.count({ where: { key: first.key } })).toBe(1);
  });

  it('keeps exactly one primary account whichever account is promoted', async () => {
    const original = (await listAccounts()).find((account) => account.key === 'PRIMARY')!;

    try {
      const promoted = await createAccount('upholstery', { isPrimary: true });
      expect(promoted.isPrimary).toBe(true);

      let primaries = (await listAccounts()).filter((account) => account.isPrimary);
      expect(primaries.map((account) => account.id)).toEqual([promoted.id]);

      const renamed = dataOf<SplitAccount>(
        await as(superAdmin).patch(`/split-accounts/${promoted.id}`, {
          name: 'Upholstery partner',
          notes: null,
          version: promoted.version,
        }),
      );
      expect(renamed).toMatchObject({
        name: 'Upholstery partner',
        notes: null,
        isPrimary: true,
        version: promoted.version + 1,
      });

      const restored = dataOf<SplitAccount>(
        await as(superAdmin).patch(`/split-accounts/${original.id}`, { isPrimary: true }),
      );
      expect(restored).toMatchObject({ key: 'PRIMARY', isPrimary: true });
      expect(restored.version).toBeGreaterThan(original.version);

      primaries = (await listAccounts()).filter((account) => account.isPrimary);
      expect(primaries.map((account) => account.id)).toEqual([original.id]);
    } finally {
      // Whatever happened above, the seeded account goes back to being the one primary.
      await prisma.splitAccount.updateMany({
        where: { id: { not: original.id } },
        data: { isPrimary: false },
      });
      await prisma.splitAccount.update({ where: { id: original.id }, data: { isPrimary: true } });
    }
  });

  it('refuses a stale version and an unknown account, changing nothing', async () => {
    const account = await createAccount('lacquer');

    const stale = await as(superAdmin).patch(`/split-accounts/${account.id}`, {
      name: 'Overwritten by a stale screen',
      version: account.version + 5,
    });
    expect(errorOf(stale, 409, 'STALE_RESOURCE').details).toEqual({
      expected: account.version + 5,
      actual: account.version,
    });

    const stored = await prisma.splitAccount.findUniqueOrThrow({ where: { id: account.id } });
    expect(stored).toMatchObject({ name: account.name, version: account.version });

    errorOf(
      await as(superAdmin).patch(`/split-accounts/missing_${TAG}`, { name: 'Nobody here' }),
      404,
      'NOT_FOUND',
    );
  });

  it('lets an ADMIN read payout accounts but never create or change one', async () => {
    const account = await createAccount('cane');

    expect((await listAccounts(admin)).map((row) => row.id)).toContain(account.id);

    errorOf(
      await as(admin).post('/split-accounts', {
        key: `SNEAKY_${TAG}`,
        name: 'Unauthorised payee',
        providerAccountId: `acc_test_sneaky_${TAG}`,
      }),
      403,
      'FORBIDDEN',
    );
    errorOf(
      await as(admin).patch(`/split-accounts/${account.id}`, {
        providerAccountId: 'acc_elsewhere',
      }),
      403,
      'FORBIDDEN',
    );

    expect(await prisma.splitAccount.count({ where: { key: `SNEAKY_${TAG.toUpperCase()}` } })).toBe(
      0,
    );
    expect(
      await prisma.splitAccount.findUniqueOrThrow({ where: { id: account.id } }),
    ).toMatchObject({ providerAccountId: account.providerAccountId });
  });
});

/* ----------------------------------------------------------------- rules */

describe('split rules', () => {
  it('lists rules a page at a time, filtered by scope and activity, in the order asked for', async () => {
    const expected = await prisma.splitRule.findMany({
      where: { scope: 'GLOBAL', isActive: true },
      orderBy: [{ code: 'asc' }, { id: 'asc' }],
    });
    expect(expected.length).toBeGreaterThanOrEqual(2);

    const query = '/split-rules?scope=GLOBAL&isActive=true&sort=code&order=asc&limit=1';
    const first = await as(superAdmin).get(query);
    expect(dataOf<SplitRule[]>(first).map((rule) => rule.code)).toEqual([expected[0]!.code]);
    expect((first.body as { meta: PageMeta }).meta).toEqual({
      page: 1,
      limit: 1,
      total: expected.length,
      totalPages: expected.length,
      hasNext: true,
    });

    const second = await as(superAdmin).get(`${query}&page=2`);
    expect(dataOf<SplitRule[]>(second).map((rule) => rule.code)).toEqual([expected[1]!.code]);

    // The default order is evaluation order: priority first.
    const all = dataOf<SplitRule[]>(await as(superAdmin).get('/split-rules?limit=100'));
    const priorities = all.map((rule) => rule.priority);
    expect(priorities).toEqual([...priorities].sort((a, b) => a - b));

    const scoped = dataOf<SplitRule[]>(await as(superAdmin).get('/split-rules?scope=CATEGORY'));
    expect(scoped.length).toBeGreaterThan(0);
    expect(scoped.every((rule) => rule.scope === 'CATEGORY')).toBe(true);
    expect(scoped).toContainEqual(
      expect.objectContaining({ code: 'sofas-partner-percent', isActive: false, valueBp: 1_500 }),
    );

    errorOf(await as(superAdmin).get('/split-rules?sort=recipientKey'), 422, 'VALIDATION_ERROR');
  });

  it('updates a rule, bumps its version and audits it, refusing a stale edit', async () => {
    const rule = await createRule('polishing-fee');
    expect(rule).toMatchObject({ valuePaise: 25_000, isActive: false, version: 0 });

    const updated = dataOf<SplitRule>(
      await as(superAdmin).patch(`/split-rules/${rule.id}`, {
        name: 'Polishing fee (revised)',
        valuePaise: 30_000,
        version: rule.version,
      }),
    );
    expect(updated).toMatchObject({
      id: rule.id,
      name: 'Polishing fee (revised)',
      valuePaise: 30_000,
      mode: 'FIXED',
      recipientKey: 'PARTNER_A',
      version: rule.version + 1,
    });
    expect(
      await prisma.auditLog.findFirst({
        where: { entity: 'SplitRule', entityId: rule.id, action: 'UPDATE' },
      }),
    ).not.toBeNull();

    const stale = await as(superAdmin).patch(`/split-rules/${rule.id}`, {
      valuePaise: 1,
      version: rule.version,
    });
    expect(errorOf(stale, 409, 'STALE_RESOURCE').details).toEqual({
      expected: rule.version,
      actual: rule.version + 1,
    });
    expect(await prisma.splitRule.findUniqueOrThrow({ where: { id: rule.id } })).toMatchObject({
      valuePaise: 30_000,
      version: rule.version + 1,
    });
  });

  it('refuses to pay a rule to an account that does not exist or is switched off', async () => {
    const rule = await createRule('inlay-fee');
    const nobody = `NOBODY_${TAG}`.toUpperCase();

    const unknown = await as(superAdmin).patch(`/split-rules/${rule.id}`, {
      recipientKey: nobody,
    });
    // UX-58: the refusal names the field the request sent.
    expect(errorOf(unknown, 422, 'VALIDATION_ERROR').details).toEqual({
      key: nobody,
      field: 'recipientKey',
    });

    const dormant = await createAccount('dormant', { isActive: false });
    expect(dormant.isActive).toBe(false);

    const switchedOff = await as(superAdmin).patch(`/split-rules/${rule.id}`, {
      recipientKey: dormant.key,
    });
    expect(errorOf(switchedOff, 422, 'VALIDATION_ERROR').message).toContain('inactive');

    errorOf(
      await as(superAdmin).post('/split-rules', {
        code: `dormant-fee-${TAG}`,
        name: 'Pays a dormant account',
        mode: 'FIXED',
        valuePaise: 10_000,
        recipientKey: dormant.key,
      }),
      422,
      'VALIDATION_ERROR',
    );

    expect(await prisma.splitRule.findUniqueOrThrow({ where: { id: rule.id } })).toMatchObject({
      recipientKey: 'PARTNER_A',
      version: rule.version,
    });
    expect(await prisma.splitRule.count({ where: { code: `dormant-fee-${TAG}` } })).toBe(0);
  });

  it('refuses to switch on a second REMAINDER rule', async () => {
    const spare = await createRule('spare-remainder', {
      mode: 'REMAINDER',
      valuePaise: null,
      recipientKey: 'PARTNER_A',
    });
    expect(spare).toMatchObject({ mode: 'REMAINDER', isActive: false });

    const activated = await as(superAdmin).patch(`/split-rules/${spare.id}`, { isActive: true });
    errorOf(activated, 409, 'DUPLICATE_REMAINDER_RULE');

    expect(await prisma.splitRule.findUniqueOrThrow({ where: { id: spare.id } })).toMatchObject({
      isActive: false,
      version: spare.version,
    });
    expect(await prisma.splitRule.count({ where: { mode: 'REMAINDER', isActive: true } })).toBe(1);

    dataOf(await as(superAdmin).delete(`/split-rules/${spare.id}`));
    expect(await prisma.splitRule.count({ where: { id: spare.id } })).toBe(0);
  });

  it('answers 404 for a rule that does not exist', async () => {
    errorOf(
      await as(superAdmin).patch(`/split-rules/missing_${TAG}`, { name: 'Nobody here' }),
      404,
      'NOT_FOUND',
    );
  });

  it('reads a rule window and a hold typed in India time, on a UTC server (A-082 class)', async () => {
    const before = process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    process.env.TZ = 'UTC';
    let rule: SplitRule;
    try {
      // G1: this process reads a zone-less time as UTC, as the VPS does.
      expect(new Date('2027-04-01T10:00').toISOString()).toBe('2027-04-01T10:00:00.000Z');
      rule = await createRule('april-window', {
        startsAt: '2027-04-01T10:00',
        endsAt: '2027-04-30',
        onHold: true,
        onHoldUntil: '2027-05-15',
      });
    } finally {
      process.env.TZ = before;
    }

    expect(rule).toMatchObject({
      startsAt: '2027-04-01T04:30:00.000Z',
      // A rule is in force while `endsAt >= now`: the whole IST 30th, to its last millisecond.
      endsAt: '2027-04-30T18:29:59.999Z',
      // Held through the whole IST 15th: released at 00:00 IST on 16 May.
      onHoldUntil: '2027-05-15T18:30:00.000Z',
    });
  });
});

/* ------------------------------------------------------ the attention queue */

describe("the needs-attention queue's words", () => {
  interface AttentionEntry {
    id?: string;
    orderId: string | null;
    kind: string;
    reason: string;
  }

  /** A paid order of ours, and a FAILED Route leg on its payment to a payout account of ours. */
  async function refusedLegs(prefix: string, errors: (string | null)[]) {
    await setStockForProduct('nilgiri-rocking-chair', 50);
    const order = await placeAndPayOrder({ qty: 1 });
    const payment = await prisma.payment.findFirstOrThrow({
      where: { orderId: order.orderId, status: 'CAPTURED' },
    });
    const account = await createAccount(prefix);

    const legs: { id: string }[] = [];
    for (const errorDescription of errors) {
      legs.push(
        await prisma.paymentTransfer.create({
          data: {
            paymentId: payment.id,
            splitAccountId: account.id,
            providerRecipientId: account.providerAccountId,
            amountPaise: 10_000,
            status: 'FAILED',
            failedAt: new Date(),
            errorDescription,
          },
        }),
      );
    }
    return { order, account, legs };
  }

  it("ends a refused Route transfer's first sentence with one full stop, whatever Razorpay said (TRANSFER_FAILED)", async () => {
    const { account, legs } = await refusedLegs('activation', [
      'The linked account is not activated yet.',
      'The linked account is not activated yet',
      null,
    ]);

    const queue = dataOf<{ transfers: AttentionEntry[] }>(await as(superAdmin).get('/attention'));
    const reasons = legs.map((leg) => queue.transfers.find((entry) => entry.id === leg.id));
    const then = "Check the linked account, then retry the order's transfers.";
    expect(reasons).toEqual([
      expect.objectContaining({
        kind: 'TRANSFER_FAILED',
        reason: `Razorpay refused this Route transfer to ${account.key}: The linked account is not activated yet. ${then}`,
      }),
      expect.objectContaining({
        kind: 'TRANSFER_FAILED',
        reason: `Razorpay refused this Route transfer to ${account.key}: The linked account is not activated yet. ${then}`,
      }),
      expect.objectContaining({
        kind: 'TRANSFER_FAILED',
        reason: `Razorpay refused this Route transfer to ${account.key}. ${then}`,
      }),
    ]);
  });

  it('ends the first sentence of every other reason quoting a cause with one full stop (the class)', async () => {
    const { order, legs } = await refusedLegs('reversals', [null]);
    const cause = 'Deadlock found when trying to get lock.';

    const reversal = await prisma.transferReversal.create({
      data: {
        paymentTransferId: legs[0]!.id,
        amountPaise: 5_000,
        status: 'FAILED',
        errorDescription: 'The reversal amount exceeds the transfer.',
      },
    });
    const event = await prisma.webhookEvent.create({
      data: {
        provider: 'RAZORPAY',
        providerEventId: `evt_words_${TAG}`,
        eventType: 'payment.captured',
        signatureValid: true,
        payloadJson: '{}',
        status: 'FAILED',
        attempts: env.WEBHOOK_MAX_ATTEMPTS,
        errorMessage: cause,
        relatedEntityType: 'Order',
        relatedEntityId: order.orderId,
      },
    });
    await prisma.order.update({
      where: { id: order.orderId },
      data: {
        followUpAt: new Date(Date.now() + 60 * 60_000),
        followUpAttempts: 3,
        followUpError: cause,
      },
    });

    const queue = dataOf<{
      reversals: AttentionEntry[];
      webhooks: AttentionEntry[];
      orders: AttentionEntry[];
    }>(await as(superAdmin).get('/attention'));

    expect([
      queue.reversals.find((entry) => entry.id === reversal.id)?.reason,
      queue.webhooks.find((entry) => entry.id === event.id)?.reason,
      queue.orders.find((entry) => entry.orderId === order.orderId)?.reason,
    ]).toEqual([
      "Razorpay refused to take this partner's share back: The reversal amount exceeds the transfer. Retry it once the cause is fixed.",
      `Razorpay's payment.captured event failed on every attempt: ${cause} Fix the cause, then replay it.`,
      `What follows this order's confirmation (its stock, its Route transfers, the confirmation email) has failed 3 times: ${cause} It keeps retrying on its own; fix the cause.`,
    ]);
  });
});

describe('the needs-attention queue past its caps (A-318)', () => {
  /** The lists read 200 at a time. */
  const CAPPED = ['refunds', 'reversals', 'transfers', 'webhooks', 'orders'] as const;
  const CAP = 200;
  const PAST = CAP + 1;

  interface Count {
    total: number;
    truncated: boolean;
  }
  type Queue = Record<(typeof CAPPED)[number], unknown[]> & {
    counts?: Record<string, Count>;
    total: number;
  };

  it('says beside each list of 200 how many entries it has in all and that it is cut, and counts them all in total', async () => {
    await setStockForProduct('nilgiri-rocking-chair', 50);
    const order = await placeAndPayOrder({ qty: 1 });
    const payment = await prisma.payment.findFirstOrThrow({
      where: { orderId: order.orderId, status: 'CAPTURED' },
    });
    const account = await createAccount('capped');
    const tag = `cap-${TAG}`;
    const many = <T>(make: (index: number) => T): T[] =>
      Array.from({ length: PAST }, (_, index) => make(index));

    const before = dataOf<Queue>(await as(superAdmin).get('/attention'));
    for (const list of CAPPED) expect(before[list].length, list).toBeLessThan(CAP);

    // 201 of each: refused Route legs, refused reversals, failed refunds, exhausted events, orders
    // whose follow-up steps keep failing.
    await prisma.paymentTransfer.createMany({
      data: many(() => ({
        paymentId: payment.id,
        splitAccountId: account.id,
        providerRecipientId: account.providerAccountId,
        amountPaise: 10_000,
        status: 'FAILED',
        failedAt: new Date(),
      })),
    });
    const leg = await prisma.paymentTransfer.findFirstOrThrow({
      where: { paymentId: payment.id, splitAccountId: account.id },
    });
    await prisma.transferReversal.createMany({
      data: many(() => ({ paymentTransferId: leg.id, amountPaise: 100, status: 'FAILED' })),
    });
    await prisma.refund.createMany({
      data: many((index) => ({
        orderId: order.orderId,
        paymentId: payment.id,
        refundNumber: `RF-${tag}-${index}`,
        amountPaise: 100,
        reason: 'A-318',
        status: 'FAILED',
      })),
    });
    await prisma.webhookEvent.createMany({
      data: many((index) => ({
        provider: 'RAZORPAY',
        providerEventId: `evt_${tag}_${index}`,
        eventType: 'payment.captured',
        signatureValid: true,
        payloadJson: '{}',
        status: 'FAILED',
        attempts: env.WEBHOOK_MAX_ATTEMPTS,
      })),
    });
    await prisma.order.createMany({
      data: many((index) => ({
        orderNumber: `CW-${tag}-${index}`,
        placeOfSupply: 'KA',
        sellerStateCode: 'KA',
        subtotalPaise: 100,
        discountPaise: 0,
        shippingPaise: 0,
        taxPaise: 0,
        grandTotalPaise: 100,
        breakdownJson: '{}',
        pricingEngineVersion: 'a-318',
        pricingContextHash: '0'.repeat(64),
        followUpAttempts: 3,
        followUpError: 'A-318',
      })),
    });

    const after = dataOf<Queue>(await as(superAdmin).get('/attention'));
    for (const list of CAPPED) expect(after[list], list).toHaveLength(CAP);
    expect(after.counts).toMatchObject(
      Object.fromEntries(
        CAPPED.map((list) => [list, { total: before[list].length + PAST, truncated: true }]),
      ),
    );
    expect(after.total).toBe(before.total + CAPPED.length * PAST);
  });

  it('says the same of the lists read 100 at a time: stock, background updates, sign-ins and one-time codes (the class)', async () => {
    const LISTS = ['stock', 'outbox', 'signIns', 'oneTimeCodes'] as const;
    type Lists = Record<(typeof LISTS)[number], unknown[]> & {
      counts?: Record<string, Count>;
      total: number;
    };
    const past = 101;
    const tag = `cap100-${TAG}`;
    const many = <T>(count: number, make: (index: number) => T): T[] =>
      Array.from({ length: count }, (_, index) => make(index));
    const now = new Date();
    const order = await prisma.order.create({
      data: {
        orderNumber: `CW-${tag}`,
        status: 'CONFIRMED',
        placeOfSupply: 'KA',
        sellerStateCode: 'KA',
        subtotalPaise: 100,
        discountPaise: 0,
        shippingPaise: 0,
        taxPaise: 0,
        grandTotalPaise: 100,
        breakdownJson: '{}',
        pricingEngineVersion: 'a-318',
        pricingContextHash: '0'.repeat(64),
      },
    });

    const before = dataOf<Lists>(await as(superAdmin).get('/attention'));
    for (const list of LISTS) expect(before[list].length, list).toBeLessThan(100);

    // 101 holds a confirmed order never took off, background updates out of attempts, accounts
    // failing from many clients, and numbers sent the hourly ceiling of codes.
    await prisma.stockReservation.createMany({
      data: many(past, () => ({
        orderId: order.id,
        variantId: `variant-${tag}`,
        qty: 1,
        status: 'RESERVED',
        expiresAt: new Date(now.getTime() + 60 * 60_000),
      })),
    });
    await prisma.outboxEvent.createMany({
      data: many(past, (index) => ({
        topic: 'product.changed',
        aggregateType: 'Product',
        aggregateId: `product-${tag}-${index}`,
        payloadJson: '{}',
        dedupeKey: `a318:${tag}:${index}`,
        status: 'DEAD',
        attempts: 5,
        lastError: 'A-318',
      })),
    });
    await prisma.signInThrottle.createMany({
      data: many(past, (index) => ({
        realm: 'ADMIN:ALARM',
        accountKey: `admin-${tag}-${index}`,
        clientHash: '*',
        clientLabel: 'many clients',
        failures: env.LOGIN_ALARM_CLIENTS + 1,
        level: 1,
        lastFailureAt: now,
      })),
    });
    const ceiling = env.OTP_DESTINATION_MAX_PER_HOUR;
    await prisma.otpChallenge.createMany({
      data: many(past * ceiling, (index) => ({
        channel: 'EMAIL',
        purpose: 'LOGIN',
        destination: `otp-${tag}-${Math.floor(index / ceiling)}@clearwood.test`,
        codeHash: '0'.repeat(64),
        expiresAt: new Date(now.getTime() + 10 * 60_000),
      })),
    });

    const after = dataOf<Lists>(await as(superAdmin).get('/attention'));
    expect(after.outbox).toHaveLength(100);
    expect(after.signIns).toHaveLength(100);
    expect(after.oneTimeCodes).toHaveLength(100);
    expect(after.counts).toMatchObject(
      Object.fromEntries(
        LISTS.map((list) => [list, { total: before[list].length + past, truncated: true }]),
      ),
    );
    expect(after.total).toBe(before.total + LISTS.length * past);
  });
});
