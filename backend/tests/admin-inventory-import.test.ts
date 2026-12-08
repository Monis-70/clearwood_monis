import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { privateStorage } from '../src/container';
import { adminJobRunner } from '../src/jobs/adminJobRunner';
import { adminJobsJob } from '../src/jobs/definitions';
import { runJob } from '../src/jobs/jobRunner';
import {
  csvToPaise,
  escapeCsvValue,
  paiseToCsv,
} from '../src/modules/catalog-admin/import-export/csv';
import {
  importService,
  keptImportFileKey,
} from '../src/modules/catalog-admin/import-export/import.service';
import { inventoryService } from '../src/modules/catalog-admin/inventory.service';
import { passwordService } from '../src/modules/auth/password.service';
import { adminJobRepository } from '../src/repositories/adminJob.repository';
import { resetClock, setClock } from '../src/utils/clock';

import { expectNoInfrastructureFailures, runConcurrently } from './helpers/concurrency';

/**
 * Prompt 5 — the stock ledger (including concurrency and reservation invariants) and CSV
 * import/export (including formula-injection escaping and money parsing).
 */

const app = createApp();
const TEST_PASSWORD = 'Rosewood-Teak-2026';

interface Session {
  header: string;
  csrf: string;
}

async function admin(email: string, roleCode: string): Promise<Session> {
  const role = await prisma.role.findUniqueOrThrow({ where: { code: roleCode } });
  const user = await prisma.adminUser.upsert({
    where: { email },
    update: { status: 'ACTIVE', failedLoginCount: 0, lockedUntil: null, deletedAt: null },
    create: {
      email,
      name: `Inventory ${roleCode}`,
      passwordHash: await passwordService.hash(TEST_PASSWORD),
      status: 'ACTIVE',
    },
  });

  await prisma.adminUserRole.upsert({
    where: { adminUserId_roleId: { adminUserId: user.id, roleId: role.id } },
    update: {},
    create: { adminUserId: user.id, roleId: role.id },
  });

  const login = await request(app)
    .post('/api/v1/admin/auth/login')
    .send({ email, password: TEST_PASSWORD });

  const raw = login.headers['set-cookie'];
  const cookies = Array.isArray(raw) ? raw : raw ? [raw] : [];

  return {
    header: cookies.map((cookie) => cookie.split(';')[0]).join('; '),
    csrf:
      cookies
        .find((c) => c.startsWith('cw_adm_csrf='))
        ?.split(';')[0]
        ?.split('=')[1] ?? '',
  };
}

let superAdmin: Session;
let contentManager: Session;

/** Every fixture this file creates lives under here and is removed again afterwards. */
let hostProductId: string;
const createdCategorySlugs: string[] = [];
const createdProductSkus: string[] = [];

beforeAll(async () => {
  superAdmin = await admin('inventory.super@clearwood.local', 'SUPER_ADMIN');
  contentManager = await admin('inventory.content@clearwood.local', 'CONTENT_MANAGER');

  const host = await prisma.product.create({
    data: {
      sku: `TEST-HOST-${Date.now()}`,
      slug: `test-host-${Date.now()}`,
      name: 'Inventory Test Host',
      status: 'DRAFT',
    },
    select: { id: true },
  });
  hostProductId = host.id;
});

afterAll(async () => {
  await prisma.product.deleteMany({ where: { id: hostProductId } });
  await prisma.product.deleteMany({ where: { sku: { in: createdProductSkus } } });
  await prisma.category.deleteMany({ where: { slug: { in: createdCategorySlugs } } });
  await prisma.importJob.deleteMany({ where: { fileName: { contains: '.csv' } } });
});

async function freshVariant(overrides: { allowBackorder?: boolean } = {}) {
  return prisma.productVariant.create({
    data: {
      productId: hostProductId,
      sku: `TEST-VAR-${Date.now()}-${Math.floor(Math.random() * 10_000)}`,
      stockQty: 0,
      stockStatus: 'OUT_OF_STOCK',
      allowBackorder: overrides.allowBackorder ?? false,
    },
  });
}

describe('inventory ledger', () => {
  it('writes the ledger and the balance in one transaction', async () => {
    const variant = await freshVariant();

    const { snapshot, entry } = await inventoryService.adjust(variant.id, {
      delta: 10,
      reason: 'PURCHASE',
    });

    expect(snapshot.stockQty).toBe(10);
    expect(entry.delta).toBe(10);
    expect(entry.balanceAfter).toBe(10);
    expect(
      (await prisma.productVariant.findUniqueOrThrow({ where: { id: variant.id } })).stockQty,
    ).toBe(10);
  });

  it('keeps balanceAfter equal to the running sum of deltas', async () => {
    const variant = await freshVariant();

    for (const delta of [5, 3, -2, 7, -1]) {
      await inventoryService.adjust(variant.id, { delta, reason: 'CORRECTION' });
    }

    const entries = await prisma.inventoryLedger.findMany({
      where: { variantId: variant.id },
      orderBy: { createdAt: 'asc' },
    });

    let running = 0;
    for (const entry of entries) {
      running += entry.delta;
      expect(entry.balanceAfter).toBe(running);
    }
    expect(running).toBe(12);
  });

  it('blocks negative stock unless the variant allows backorders', async () => {
    const strict = await freshVariant();
    await inventoryService.adjust(strict.id, { delta: 2, reason: 'PURCHASE' });

    await expect(
      inventoryService.adjust(strict.id, { delta: -5, reason: 'DAMAGE' }),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_STOCK' });

    const relaxed = await freshVariant({ allowBackorder: true });
    const { snapshot } = await inventoryService.adjust(relaxed.id, {
      delta: -3,
      reason: 'CORRECTION',
    });
    expect(snapshot.stockQty).toBe(-3);
  });

  it('refuses a write whose expected balance no longer matches', async () => {
    const variant = await freshVariant();
    await inventoryService.adjust(variant.id, { delta: 4, reason: 'PURCHASE' });

    await expect(
      inventoryService.adjust(variant.id, { delta: 1, expectedBalance: 99 }),
    ).rejects.toMatchObject({ code: 'INVENTORY_CONFLICT' });
  });

  it('never loses an update when two adjustments run at the same time', async () => {
    const variant = await freshVariant();
    await inventoryService.adjust(variant.id, { delta: 100, reason: 'INITIAL_STOCK' });

    // Ten concurrent -1 adjustments: with a read-then-write this would lose several.
    const result = await runConcurrently(10, () =>
      inventoryService.adjust(variant.id, { delta: -1, reason: 'CORRECTION' }),
    );

    expectNoInfrastructureFailures(result);
    console.log(`[concurrency] inventory 10x-1: ${JSON.stringify(result.outcomes)}`);

    expect(result.ok, 'an adjustment was rejected; stock writes must queue, not race').toBe(10);
    expect(result.contended).toBe(0);

    const after = await prisma.productVariant.findUniqueOrThrow({ where: { id: variant.id } });
    expect(after.stockQty).toBe(90);

    const entries = await prisma.inventoryLedger.findMany({ where: { variantId: variant.id } });
    expect(entries).toHaveLength(11);
    expect(entries.reduce((sum, entry) => sum + entry.delta, 0)).toBe(90);

    // Every balanceAfter is distinct, which is only possible if the writes serialised.
    const balances = entries.map((entry) => entry.balanceAfter).sort((a, b) => a - b);
    expect(new Set(balances).size).toBe(balances.length);
  });

  it('recomputes the stock status from the threshold', async () => {
    const variant = await prisma.productVariant.update({
      where: { id: (await freshVariant()).id },
      data: { lowStockThreshold: 3 },
    });

    await inventoryService.adjust(variant.id, { delta: 2, reason: 'PURCHASE' });
    expect(
      (await prisma.productVariant.findUniqueOrThrow({ where: { id: variant.id } })).stockStatus,
    ).toBe('LOW_STOCK');

    await inventoryService.adjust(variant.id, { delta: 20, reason: 'PURCHASE' });
    expect(
      (await prisma.productVariant.findUniqueOrThrow({ where: { id: variant.id } })).stockStatus,
    ).toBe('IN_STOCK');
  });
});

describe('reservations', () => {
  it('reserves only what is available and never exceeds stock', async () => {
    const variant = await freshVariant();
    await inventoryService.adjust(variant.id, { delta: 5, reason: 'PURCHASE' });

    expect(await inventoryService.reserve(variant.id, 3)).toBe(3);

    await expect(inventoryService.reserve(variant.id, 3)).rejects.toMatchObject({
      code: 'INSUFFICIENT_STOCK',
    });

    const snapshot = await inventoryService.snapshot(variant.id);
    expect(snapshot.reservedQty).toBe(3);
    expect(snapshot.availableQty).toBe(2);
    expect(snapshot.reservedQty).toBeLessThanOrEqual(snapshot.stockQty);
  });

  it('allows reserving beyond stock only when backorders are enabled', async () => {
    const variant = await freshVariant({ allowBackorder: true });
    await inventoryService.adjust(variant.id, { delta: 1, reason: 'PURCHASE' });

    expect(await inventoryService.reserve(variant.id, 4)).toBe(4);
    expect((await inventoryService.snapshot(variant.id)).reservedQty).toBe(4);
  });

  it('release is idempotent and can never release more than is reserved', async () => {
    const variant = await freshVariant();
    await inventoryService.adjust(variant.id, { delta: 10, reason: 'PURCHASE' });
    await inventoryService.reserve(variant.id, 4);

    expect(await inventoryService.release(variant.id, 10)).toBe(4);
    expect((await inventoryService.snapshot(variant.id)).reservedQty).toBe(0);

    // Repeating it is a harmless no-op rather than a negative reservation.
    expect(await inventoryService.release(variant.id, 4)).toBe(0);
    expect((await inventoryService.snapshot(variant.id)).reservedQty).toBe(0);
  });

  it('refuses to drop stock below what is reserved', async () => {
    const variant = await freshVariant();
    await inventoryService.adjust(variant.id, { delta: 6, reason: 'PURCHASE' });
    await inventoryService.reserve(variant.id, 5);

    await expect(
      inventoryService.adjust(variant.id, { absolute: 2, reason: 'CORRECTION' }),
    ).rejects.toMatchObject({ code: 'STOCK_BELOW_RESERVED' });
  });

  it('adjusts through the API and audits it', async () => {
    const variant = await freshVariant();

    const response = await request(app)
      .post(`/api/v1/admin/catalog/variants/${variant.id}/inventory/adjust`)
      .set('Cookie', superAdmin.header)
      .set('X-CSRF-Token', superAdmin.csrf)
      .send({ delta: 12, reason: 'PURCHASE', note: 'Container arrived' });

    expect(response.status).toBe(200);
    expect(response.body.data.snapshot.stockQty).toBe(12);
    expect(response.body.data.entry.balanceAfter).toBe(12);

    const history = await request(app)
      .get(`/api/v1/admin/catalog/variants/${variant.id}/inventory`)
      .set('Cookie', superAdmin.header);

    expect(history.status).toBe(200);
    expect(history.body.data).toHaveLength(1);

    // UX-58: a refused adjustment names the field it came in (delta here, absolute when sent).
    for (const [body, field] of [
      [{ delta: -20, reason: 'DAMAGE' }, 'delta'],
      [{ absolute: 0, reason: 'CORRECTION', expectedBalance: 99 }, null],
    ] as const) {
      const refused = await request(app)
        .post(`/api/v1/admin/catalog/variants/${variant.id}/inventory/adjust`)
        .set('Cookie', superAdmin.header)
        .set('X-CSRF-Token', superAdmin.csrf)
        .send(body);
      expect(refused.status).toBe(409);
      expect(refused.body.error.details.field ?? null).toBe(field);
    }
  });

  it('names the order a stock move is about beside its id, through its return or refund too (UX-54)', async () => {
    const variant = await freshVariant();
    const [order, returned, refund] = await Promise.all([
      prisma.order.findFirstOrThrow({ orderBy: { createdAt: 'asc' } }),
      prisma.returnRequest.findFirstOrThrow({ include: { order: true } }),
      prisma.refund.findFirstOrThrow({ include: { order: true } }),
    ]);

    await inventoryService.adjust(variant.id, { delta: 4, reason: 'PURCHASE' });
    await inventoryService.adjust(variant.id, {
      delta: -1,
      reason: 'ORDER_FULFILLED',
      refType: 'ORDER',
      refId: order.id,
    });
    await inventoryService.adjust(variant.id, {
      delta: 1,
      reason: 'RETURN',
      refType: 'ReturnRequest',
      refId: returned.id,
    });
    await inventoryService.adjust(variant.id, {
      delta: 1,
      reason: 'CANCELLATION',
      refType: 'Refund',
      refId: refund.id,
    });

    const history = await request(app)
      .get(`/api/v1/admin/catalog/variants/${variant.id}/inventory`)
      .set('Cookie', superAdmin.header);
    expect(history.status).toBe(200);

    const byReason = new Map(
      (
        history.body.data as {
          reason: string;
          orderId: string | null;
          orderNumber: string | null;
        }[]
      ).map((row) => [row.reason, { orderId: row.orderId, orderNumber: row.orderNumber }]),
    );
    expect(byReason.get('PURCHASE')).toEqual({ orderId: null, orderNumber: null });
    expect(byReason.get('ORDER_FULFILLED')).toEqual({
      orderId: order.id,
      orderNumber: order.orderNumber,
    });
    expect(byReason.get('RETURN')).toEqual({
      orderId: returned.orderId,
      orderNumber: returned.order.orderNumber,
    });
    expect(byReason.get('CANCELLATION')).toEqual({
      orderId: refund.orderId,
      orderNumber: refund.order.orderNumber,
    });
  });

  it('applies five identical keyed adjustments once when every key read beats every insert (A-003)', async () => {
    const variant = await freshVariant();
    const key = `adjust-race-${variant.id}`;

    // Hold the first five reads of this key until all five have read "no such key", so every
    // request reaches the insert believing it is first - the race the ledger must settle.
    const read = prisma.idempotencyKey.findUnique.bind(prisma.idempotencyKey);
    let reads = 0;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const spy = vi.spyOn(prisma.idempotencyKey, 'findUnique').mockImplementation((async (
      args: Parameters<typeof read>[0],
    ) => {
      const row = await read(args);
      if (args.where.scope_key?.key !== key || reads >= 5) return row;

      reads += 1;
      if (reads === 5) open();
      await gate;
      return row;
    }) as never);

    try {
      const result = await runConcurrently(5, () =>
        request(app)
          .post(`/api/v1/admin/catalog/variants/${variant.id}/inventory/adjust`)
          .set('Cookie', superAdmin.header)
          .set('X-CSRF-Token', superAdmin.csrf)
          .set('Idempotency-Key', key)
          .send({ delta: 3, reason: 'PURCHASE', note: 'one delivery, five clicks' }),
      );
      expectNoInfrastructureFailures(result);

      expect(reads).toBe(5);
      expect(await prisma.inventoryLedger.count({ where: { variantId: variant.id } })).toBe(1);
      expect((await inventoryService.snapshot(variant.id)).stockQty).toBe(3);

      const executed = result.values.filter(
        (response) => response.status === 200 && response.headers['idempotent-replay'] !== 'true',
      );
      expect(executed).toHaveLength(1);
      for (const response of result.values.filter((value) => value !== executed[0])) {
        // A twin either replays the stored answer or says the first is still running - by code.
        if (response.status === 409)
          expect(response.body.error.code).toBe('IDEMPOTENCY_IN_PROGRESS');
        else expect(response.headers['idempotent-replay']).toBe('true');
      }
    } finally {
      spy.mockRestore();
    }
  }, 60_000);
});

describe('CSV safety', () => {
  it('neutralises formula injection', () => {
    expect(escapeCsvValue('=HYPERLINK("http://evil","click")')).toBe(
      `"'=HYPERLINK(""http://evil"",""click"")"`,
    );
    expect(escapeCsvValue('+1-800-SCAM')).toBe("'+1-800-SCAM");
    expect(escapeCsvValue('-2+3')).toBe("'-2+3");
    expect(escapeCsvValue('@SUM(A1)')).toBe("'@SUM(A1)");

    // Ordinary values are untouched.
    expect(escapeCsvValue('Teak Sideboard')).toBe('Teak Sideboard');
    expect(escapeCsvValue('Sofa, 3 seater')).toBe('"Sofa, 3 seater"');
  });

  it('round-trips money and rejects more than two decimals', () => {
    expect(paiseToCsv(1_299_950)).toBe('12999.50');
    expect(csvToPaise('12,999.50')).toBe(1_299_950);
    expect(csvToPaise('₹ 1200')).toBe(120_000);
    expect(csvToPaise('')).toBeNull();
    expect(() => csvToPaise('12.345')).toThrow(/two decimal places/);
    expect(() => csvToPaise('abc')).toThrow();
  });
});

describe('import / export', () => {
  function post(session: Session, url: string) {
    return request(app).post(url).set('Cookie', session.header).set('X-CSRF-Token', session.csrf);
  }

  it('exports products as CSV with a stable header', async () => {
    const response = await request(app)
      .get('/api/v1/admin/catalog/export/PRODUCT?limit=5')
      .set('Cookie', superAdmin.header);

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('text/csv');

    const [header] = response.text.replace('\uFEFF', '').split('\r\n');
    expect(header).toContain('sku');
    expect(header).toContain('basePriceRupees');
  });

  it('names an export by the IST day it was taken on (A-035 class)', async () => {
    // 1 April 2027, 00:30 IST: still 31 March in UTC.
    setClock(new Date('2027-03-31T19:00:00.000Z'));
    let response: request.Response;
    try {
      response = await request(app)
        .get('/api/v1/admin/catalog/export/PRODUCT?limit=1')
        .set('Cookie', superAdmin.header);
    } finally {
      resetClock();
    }

    expect(response.status).toBe(200);
    expect(response.headers['content-disposition']).toContain('clearwood-product-2027-04-01.csv');
  });

  it('a dry run reports errors and writes nothing', async () => {
    const before = await prisma.category.count();

    const csv = [
      'slug,name,parentSlug,kind,position,isActive,showInMenu,shortDescription,seoTitle,seoDescription',
      'import-test-one,Import Test One,,STANDARD,0,true,true,,,',
      'import-test-two,Import Test Two,does-not-exist,STANDARD,0,true,true,,,',
    ].join('\n');

    const response = await post(superAdmin, '/api/v1/admin/catalog/import/CATEGORY')
      .field('dryRun', 'true')
      .attach('files', Buffer.from(csv), 'categories.csv');

    expect(response.status).toBe(201);
    expect(response.body.data.dryRun).toBe(true);
    expect(response.body.data.status).toBe('FAILED_VALIDATION');

    const errors = response.body.data.errors as {
      row: number;
      column: string | null;
      message: string;
    }[];

    expect(errors).toContainEqual(expect.objectContaining({ row: 3, column: 'parentSlug' }));
    // The valid row in the same chunk is reported as rolled back rather than silently applied.
    expect(errors).toContainEqual(expect.objectContaining({ row: 2, column: null }));

    expect(await prisma.category.count()).toBe(before);
  });

  it('commits a valid file and is idempotent on re-run', async () => {
    const slug = `import-ok-${Date.now()}`;
    createdCategorySlugs.push(slug);
    const csv = [
      'slug,name,parentSlug,kind,position,isActive,showInMenu,shortDescription,seoTitle,seoDescription',
      `${slug},Imported Category,,STANDARD,0,true,true,,,`,
    ].join('\n');

    const dryRun = await post(superAdmin, '/api/v1/admin/catalog/import/CATEGORY')
      .field('dryRun', 'true')
      .attach('files', Buffer.from(csv), 'categories.csv');

    expect(dryRun.body.data.status).toBe('VALIDATED');
    expect(await prisma.category.count({ where: { slug } })).toBe(0);

    const commit = await post(
      superAdmin,
      `/api/v1/admin/catalog/import/jobs/${dryRun.body.data.id}/commit`,
    ).attach('files', Buffer.from(csv), 'categories.csv');

    expect(commit.status).toBe(200);
    expect(commit.body.data.status).toBe('COMPLETED');
    expect(await prisma.category.count({ where: { slug } })).toBe(1);

    const again = await post(
      superAdmin,
      `/api/v1/admin/catalog/import/jobs/${dryRun.body.data.id}/commit`,
    ).attach('files', Buffer.from(csv), 'categories.csv');

    expect(again.status).toBe(200);
    expect(await prisma.category.count({ where: { slug } })).toBe(1);
  });

  it('parses rupee amounts into paise on import', async () => {
    const sku = `IMP-${Date.now()}`;
    createdProductSkus.push(sku);
    const csv = [
      'sku,slug,name,productType,status,visibility,brandSlug,taxClassCode,basePriceRupees,compareAtPriceRupees,primaryCategorySlug,categorySlugs,shortDescription,description,warrantyMonths,weightGrams,lengthMm,widthMm,heightMm,seoTitle,seoDescription,searchKeywords',
      `${sku},,Imported Money Test,SIMPLE,DRAFT,PUBLIC,,,"12,999.50",,,,,,,,,,,,,`,
    ].join('\n');

    const dryRun = await post(superAdmin, '/api/v1/admin/catalog/import/PRODUCT')
      .field('dryRun', 'true')
      .attach('files', Buffer.from(csv), 'products.csv');

    expect(dryRun.body.data.status).toBe('VALIDATED');

    await post(superAdmin, `/api/v1/admin/catalog/import/jobs/${dryRun.body.data.id}/commit`)
      .attach('files', Buffer.from(csv), 'products.csv')
      .expect(200);

    const imported = await prisma.product.findFirstOrThrow({ where: { sku } });
    expect(imported.basePricePaise).toBe(1_299_950);
    // Imports never publish.
    expect(imported.status).toBe('DRAFT');
  });

  it('refuses at the dry run a cell longer than the admin API takes (A-023 class)', async () => {
    const header =
      'sku,slug,name,productType,status,visibility,brandSlug,taxClassCode,basePriceRupees,compareAtPriceRupees,primaryCategorySlug,categorySlugs,shortDescription,description,warrantyMonths,weightGrams,lengthMm,widthMm,heightMm,seoTitle,seoDescription,searchKeywords';
    const sku = `IMP-LONG-${Date.now()}`;
    createdProductSkus.push(sku);
    const cells: Record<string, string> = {
      sku,
      name: 'Imported Long Title',
      productType: 'SIMPLE',
      status: 'DRAFT',
      visibility: 'PUBLIC',
      basePriceRupees: '100',
      // Product.seoTitle holds 255 and the admin API takes 180: this passed the dry run and
      // failed only at commit, in the database's words and on no column.
      seoTitle: 't'.repeat(256),
    };
    const csv = [
      header,
      header
        .split(',')
        .map((column) => cells[column] ?? '')
        .join(','),
    ].join('\n');

    const dryRun = await post(superAdmin, '/api/v1/admin/catalog/import/PRODUCT')
      .field('dryRun', 'true')
      .attach('files', Buffer.from(csv), 'products.csv');

    expect(dryRun.status, JSON.stringify(dryRun.body).slice(0, 500)).toBe(201);
    expect(dryRun.body.data.status).toBe('FAILED_VALIDATION');
    expect(dryRun.body.data.errors).toEqual([
      expect.objectContaining({ row: 2, column: 'seoTitle' }),
    ]);
    expect(await prisma.product.count({ where: { sku } })).toBe(0);
  });

  it('requires the entity-specific permission', async () => {
    const csv = [
      'variantSku,stockQty,reservedQty,lowStockThreshold,allowBackorder',
      'X,1,0,0,false',
    ].join('\n');

    // CONTENT_MANAGER can manage media and pages but owns no inventory permission.
    const response = await post(contentManager, '/api/v1/admin/catalog/import/INVENTORY')
      .field('dryRun', 'true')
      .attach('files', Buffer.from(csv), 'inventory.csv');

    expect(response.status).toBe(403);
  });

  it('commits only the exact file that passed validation', async () => {
    const header =
      'slug,name,parentSlug,kind,position,isActive,showInMenu,shortDescription,seoTitle,seoDescription';
    const validated = `import-same-${Date.now()}`;
    const swapped = `import-swapped-${Date.now()}`;
    createdCategorySlugs.push(validated, swapped);
    const csv = [header, `${validated},Validated Category,,STANDARD,0,true,true,,,`].join('\n');
    const other = [header, `${swapped},Swapped Category,,STANDARD,0,true,true,,,`].join('\n');

    const dryRun = await post(superAdmin, '/api/v1/admin/catalog/import/CATEGORY')
      .field('dryRun', 'true')
      .attach('files', Buffer.from(csv), 'categories.csv');
    expect(dryRun.body.data.status).toBe('VALIDATED');
    const commitUrl = `/api/v1/admin/catalog/import/jobs/${dryRun.body.data.id}/commit`;

    const mismatch = await post(superAdmin, commitUrl).attach(
      'files',
      Buffer.from(other),
      'categories.csv',
    );
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.error.code).toBe('IMPORT_FILE_MISMATCH');
    // UX-58: the file part is the field the refusal is about.
    expect(mismatch.body.error.details).toMatchObject({ field: 'files' });
    expect(await prisma.category.count({ where: { slug: swapped } })).toBe(0);
    expect(
      (await prisma.importJob.findUniqueOrThrow({ where: { id: dryRun.body.data.id } })).status,
    ).toBe('VALIDATED');

    const match = await post(superAdmin, commitUrl).attach(
      'files',
      Buffer.from(csv),
      'renamed.csv',
    );
    expect(match.status).toBe(200);
    expect(match.body.data.status).toBe('COMPLETED');
    expect(await prisma.category.count({ where: { slug: validated } })).toBe(1);

    // A job validated before checksums were recorded must be validated again.
    await prisma.importJob.update({
      where: { id: dryRun.body.data.id },
      data: { fileChecksum: null },
    });
    const legacy = await post(superAdmin, commitUrl).attach(
      'files',
      Buffer.from(csv),
      'categories.csv',
    );
    expect(legacy.status).toBe(409);
    expect(legacy.body.error.code).toBe('IMPORT_FILE_MISMATCH');
  });

  it('refuses a commit without any import permission before looking the job up', async () => {
    const csv = [
      'slug,name,parentSlug,kind,position,isActive,showInMenu,shortDescription,seoTitle,seoDescription',
      `import-perm-${Date.now()},Permission Probe,,STANDARD,0,true,true,,,`,
    ].join('\n');

    const dryRun = await post(superAdmin, '/api/v1/admin/catalog/import/CATEGORY')
      .field('dryRun', 'true')
      .attach('files', Buffer.from(csv), 'categories.csv');
    expect(dryRun.status).toBe(201);

    // An existing job and a made-up id must be indistinguishable to someone with no import grant.
    for (const id of [dryRun.body.data.id as string, 'cnosuchimportjob000000000']) {
      const response = await post(
        contentManager,
        `/api/v1/admin/catalog/import/jobs/${id}/commit`,
      ).attach('files', Buffer.from(csv), 'categories.csv');
      expect(response.status).toBe(403);
      expect(response.body.error.code).toBe('FORBIDDEN');
    }

    const missing = await post(
      superAdmin,
      '/api/v1/admin/catalog/import/jobs/cnosuchimportjob000000000/commit',
    ).attach('files', Buffer.from(csv), 'categories.csv');
    expect(missing.status).toBe(404);
  });

  it('answers an unknown entity with 422, never a 500', async () => {
    for (const role of [superAdmin, contentManager]) {
      const imported = await post(role, '/api/v1/admin/catalog/import/NOT_AN_ENTITY')
        .field('dryRun', 'true')
        .attach('files', Buffer.from('a,b\n1,2'), 'x.csv');
      expect(imported.status).toBe(422);
      expect(imported.body.error.code).toBe('VALIDATION_ERROR');
    }

    for (const url of [
      '/api/v1/admin/catalog/import/templates/NOT_AN_ENTITY',
      '/api/v1/admin/catalog/export/NOT_AN_ENTITY',
    ]) {
      const response = await request(app).get(url).set('Cookie', superAdmin.header);
      expect(response.status).toBe(422);
    }
  });

  it('moves imported stock through the ledger', async () => {
    const variant = await freshVariant();
    const csv = [
      'variantSku,stockQty,reservedQty,lowStockThreshold,allowBackorder',
      `${variant.sku},25,0,0,false`,
    ].join('\n');

    const dryRun = await post(superAdmin, '/api/v1/admin/catalog/import/INVENTORY')
      .field('dryRun', 'true')
      .attach('files', Buffer.from(csv), 'inventory.csv');

    expect(dryRun.body.data.status).toBe('VALIDATED');
    expect(
      (await prisma.productVariant.findUniqueOrThrow({ where: { id: variant.id } })).stockQty,
    ).toBe(0);

    await post(superAdmin, `/api/v1/admin/catalog/import/jobs/${dryRun.body.data.id}/commit`)
      .attach('files', Buffer.from(csv), 'inventory.csv')
      .expect(200);

    expect(
      (await prisma.productVariant.findUniqueOrThrow({ where: { id: variant.id } })).stockQty,
    ).toBe(25);
    expect(await prisma.inventoryLedger.count({ where: { variantId: variant.id } })).toBe(1);
  });
});

/**
 * A-132 (D12) - an import that passed validation is committed by the job runner through the job
 * form (`catalog.import.commit`): the request answers 202 at once and writes nothing; the validated
 * bytes were kept, privately, so nothing is attached again. It refuses what the synchronous commit
 * refuses, before anything is queued.
 */
describe('committing a validated import as a job (A-132)', () => {
  const header =
    'slug,name,parentSlug,kind,position,isActive,showInMenu,shortDescription,seoTitle,seoDescription';
  let orderManager: Session;

  beforeAll(async () => {
    orderManager = await admin('inventory.orders@clearwood.local', 'ORDER_MANAGER');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function post(session: Session, url: string) {
    return request(app).post(url).set('Cookie', session.header).set('X-CSRF-Token', session.csrf);
  }

  async function dryRun(rows: string[]): Promise<{ id: string; status: string }> {
    const response = await post(superAdmin, '/api/v1/admin/catalog/import/CATEGORY')
      .field('dryRun', 'true')
      .attach('files', Buffer.from([header, ...rows].join('\n')), 'categories.csv');
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    return response.body.data as { id: string; status: string };
  }

  async function validated(slug: string): Promise<string> {
    createdCategorySlugs.push(slug);
    const job = await dryRun([`${slug},Job Category,,STANDARD,0,true,true,,,`]);
    expect(job.status).toBe('VALIDATED');
    return job.id;
  }

  const queue = (session: Session, importJobId: string) =>
    post(session, '/api/v1/admin/jobs').send({
      kind: 'catalog.import.commit',
      options: { importJobId },
    });

  const jobOf = async (id: string) =>
    (await request(app).get(`/api/v1/admin/jobs/${id}`).set('Cookie', superAdmin.header)).body.data;

  it('commits the validated file in the job runner, with nothing attached again', async () => {
    const slug = `import-job-${Date.now()}`;
    const importJobId = await validated(slug);
    // The bytes that passed are kept for it, privately.
    expect(await privateStorage.exists(keptImportFileKey(importJobId))).toBe(true);

    const queued = await queue(superAdmin, importJobId);
    expect(queued.status, JSON.stringify(queued.body)).toBe(202);
    expect(queued.body.data).toMatchObject({
      kind: 'catalog.import.commit',
      status: 'QUEUED',
      options: { importJobId },
    });
    // The request wrote nothing.
    expect(await prisma.category.count({ where: { slug } })).toBe(0);
    expect((await prisma.importJob.findUniqueOrThrow({ where: { id: importJobId } })).status).toBe(
      'VALIDATED',
    );

    const run = await runJob(adminJobsJob, { owner: 'import-worker' });
    expect(run.result?.ran).toEqual({
      id: queued.body.data.id,
      kind: 'catalog.import.commit',
      outcome: 'SUCCEEDED',
    });

    expect(await jobOf(queued.body.data.id)).toMatchObject({
      status: 'SUCCEEDED',
      progress: { processed: 1, total: 1 },
      error: null,
      result: { id: importJobId, status: 'COMPLETED', successRows: 1, errorRows: 0 },
    });
    expect(await prisma.category.count({ where: { slug } })).toBe(1);
    // Committed: the kept copy is gone.
    expect(await privateStorage.exists(keptImportFileKey(importJobId))).toBe(false);
  });

  it('refuses what the synchronous commit refuses, before queueing anything', async () => {
    const before = await prisma.adminJob.count();
    const importJobId = await validated(`import-job-refused-${Date.now()}`);

    // No import grant at all.
    expect((await queue(contentManager, importJobId)).status).toBe(403);
    // An inventory importer sees the kind, but may not commit categories.
    const entity = await queue(orderManager, importJobId);
    expect(entity.status).toBe(403);
    expect(entity.body.error.details).toMatchObject({
      entity: 'CATEGORY',
      missing: expect.arrayContaining(['catalog.category.update']),
    });

    expect((await queue(superAdmin, 'cnosuchimportjob000000000')).status).toBe(404);

    const refused = await dryRun([
      `refused-${Date.now()},Refused,does-not-exist,STANDARD,0,true,true,,,`,
    ]);
    expect(refused.status).toBe('FAILED_VALIDATION');
    const notValidated = await queue(superAdmin, refused.id);
    expect(notValidated.status).toBe(409);
    expect(notValidated.body.error.code).toBe('IMPORT_NOT_VALIDATED');

    // A job validated before files were kept has nothing to commit from.
    await privateStorage.delete(keptImportFileKey(importJobId));
    const missing = await queue(superAdmin, importJobId);
    expect(missing.status).toBe(409);
    expect(missing.body.error).toMatchObject({
      code: 'IMPORT_FILE_MISSING',
      details: { id: importJobId, fileName: 'categories.csv' },
    });

    expect(await prisma.adminJob.count()).toBe(before);
  });

  it('resumes a commit whose worker died part-way, from the import it left IMPORTING', async () => {
    const slug = `import-job-resumed-${Date.now()}`;
    const importJobId = await validated(slug);
    const queued = await queue(superAdmin, importJobId);
    const jobId = queued.body.data.id as string;

    // A worker took the job, started the import, and died: its lease ran out a second ago.
    await adminJobRepository.claim(
      jobId,
      'catalog.import.commit',
      'worker-that-died',
      new Date(Date.now() - 61_000),
      new Date(Date.now() - 1_000),
    );
    await prisma.importJob.update({ where: { id: importJobId }, data: { status: 'IMPORTING' } });

    const tick = await adminJobRunner.tick('import-worker-2');
    expect(tick.requeued).toBe(1);
    expect(tick.ran).toEqual({ id: jobId, kind: 'catalog.import.commit', outcome: 'SUCCEEDED' });
    expect((await prisma.importJob.findUniqueOrThrow({ where: { id: importJobId } })).status).toBe(
      'COMPLETED',
    );
    expect(await prisma.category.count({ where: { slug } })).toBe(1);
    expect((await prisma.adminJob.findUniqueOrThrow({ where: { id: jobId } })).attempts).toBe(2);
  });

  it('leaves an import FAILED, never IMPORTING, when its commit run fails', async () => {
    const importJobId = await validated(`import-job-failed-${Date.now()}`);
    const queued = await queue(superAdmin, importJobId);
    vi.spyOn(importService, 'run').mockRejectedValueOnce(new Error('disk full'));

    await runJob(adminJobsJob, { owner: 'import-worker-3' });

    expect((await prisma.importJob.findUniqueOrThrow({ where: { id: importJobId } })).status).toBe(
      'FAILED',
    );
    expect(await jobOf(queued.body.data.id)).toMatchObject({
      status: 'FAILED',
      error: { code: 'JOB_FAILED' },
    });
  });
});
