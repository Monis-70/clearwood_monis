import { randomUUID } from 'node:crypto';

import { Prisma } from '@prisma/client';
import { parse } from 'csv-parse/sync';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { ImportEntity } from '@shared/enums';

import { createApp } from '../src/app';
import { env } from '../src/config/env';
import { logger } from '../src/config/logger';
import { prisma } from '../src/config/prisma';
import { privateStorage } from '../src/container';
import { catalogEvents } from '../src/events/catalogEvents';
import { catalogOutbox } from '../src/events/catalogOutbox';
import { passwordService } from '../src/modules/auth/password.service';
import {
  EXPORT_HEADERS,
  exportService,
} from '../src/modules/catalog-admin/import-export/export.service';
import {
  importService,
  keptImportFileKey,
  keptImportJobIdOf,
} from '../src/modules/catalog-admin/import-export/import.service';
import { inventoryService } from '../src/modules/catalog-admin/inventory.service';
import { combinationKeyOf } from '../src/modules/catalog-admin/variantOptions';
import { listingReconciler } from '../src/modules/storefront/listingReconciler.service';

/**
 * The catalog CSV exports (every entity, their filters and the row cap, parsed back as rows) and
 * imports (every writer's refusals, each on its column; creates, partial updates and moves; the
 * job list; the commit's refusals and the validated file it keeps).
 *
 * Fixtures live under names of their own, so exact sets can be asserted.
 */

const app = createApp();
const API = '/api/v1';
const PASSWORD = 'Rosewood-Teak-2026';
const tag = randomUUID().slice(0, 6);
const TAG = tag.toUpperCase().replace(/[^A-Z0-9]/g, 'X');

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
      name: `Import ${roleCode}`,
      passwordHash: await passwordService.hash(PASSWORD),
      status: 'ACTIVE',
    },
  });
  await prisma.adminUserRole.upsert({
    where: { adminUserId_roleId: { adminUserId: user.id, roleId: role.id } },
    update: {},
    create: { adminUserId: user.id, roleId: role.id },
  });

  const login = await request(app)
    .post(`${API}/admin/auth/login`)
    .send({ email, password: PASSWORD });
  expect(login.status, JSON.stringify(login.body)).toBe(200);
  const raw = login.headers['set-cookie'];
  const cookies = Array.isArray(raw) ? raw : raw ? [raw] : [];

  return {
    header: cookies.map((cookie) => cookie.split(';')[0]).join('; '),
    csrf:
      cookies
        .find((cookie) => cookie.startsWith('cw_adm_csrf='))
        ?.split(';')[0]
        ?.split('=')[1] ?? '',
  };
}

let manager: Session;

const post = (url: string) =>
  request(app).post(`${API}${url}`).set('Cookie', manager.header).set('X-CSRF-Token', manager.csrf);

/** Every event handler and background reconcile this process started has finished. */
async function settle(): Promise<void> {
  await catalogEvents.settled();
  await listingReconciler.idle();
  await catalogEvents.settled();
}

type Method = (...args: unknown[]) => unknown;

/**
 * One method of a Prisma delegate replaced while `work` runs, then put back. Not `vi.spyOn`: on the
 * extended client a spy's call-through answers nothing and its restore deletes the method.
 */
async function patched<T>(
  delegate: object,
  method: string,
  replace: (original: Method) => Method,
  work: () => Promise<T>,
): Promise<T> {
  const original = (delegate as Record<string, Method>)[method]!;
  const define = (value: Method) =>
    Object.defineProperty(delegate, method, { configurable: true, writable: true, value });
  define(replace(original));
  try {
    return await work();
  } finally {
    define(original);
  }
}

beforeAll(async () => {
  manager = await admin(`ix.catalog.${tag}@clearwood.local`, 'CATALOG_MANAGER');
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await settle();
});

/* ---------------------------------------------------------------- fixtures */

async function category(
  name: string,
  parent?: { id: string; path: string; depth: number },
  data: Partial<Prisma.CategoryUncheckedCreateInput> = {},
) {
  const slug = `ix-${name}-${tag}`;
  return prisma.category.create({
    data: {
      name: `IX ${name} ${tag}`,
      slug,
      parentId: parent?.id ?? null,
      path: parent ? `${parent.path}/${slug}` : slug,
      depth: parent ? parent.depth + 1 : 0,
      ...data,
    },
  });
}

async function product(name: string, data: Partial<Prisma.ProductUncheckedCreateInput> = {}) {
  return prisma.product.create({
    data: {
      sku: `IX-${name.toUpperCase()}-${TAG}`,
      slug: `ix-${name}-${tag}`,
      name: `IX ${name} ${tag}`,
      status: 'DRAFT',
      basePricePaise: 1_000_00,
      ...data,
    },
  });
}

async function attribute(
  code: string,
  values: { code: string; label?: string; position?: number; colorHex?: string }[],
  isVariantDefining = true,
) {
  return prisma.attribute.create({
    data: {
      code: `${code}_${TAG}`,
      name: `${code} ${tag}`,
      inputType: 'SELECT',
      isVariantDefining,
      values: {
        create: values.map((value) => ({
          code: value.code,
          label: value.label ?? value.code,
          position: value.position ?? 0,
          colorHex: value.colorHex ?? null,
        })),
      },
    },
    include: { values: true },
  });
}

const valueOf = (attr: { values: { id: string; code: string }[] }, code: string) =>
  attr.values.find((value) => value.code === code)!.id;

/* ------------------------------------------------------------ import helpers */

/** Each row in a chunk of its own, so every refused row reports its own reason. */
async function oneRowPerChunk<T>(work: () => Promise<T>): Promise<T> {
  const chunkSize = env.IMPORT_CHUNK_SIZE;
  (env as { IMPORT_CHUNK_SIZE: number }).IMPORT_CHUNK_SIZE = 1;
  try {
    return await work();
  } finally {
    (env as { IMPORT_CHUNK_SIZE: number }).IMPORT_CHUNK_SIZE = chunkSize;
  }
}

const fileOf = (entity: ImportEntity, lines: string[]) => ({
  buffer: Buffer.from(lines.join('\n')),
  originalName: `${entity.toLowerCase()}-${tag}.csv`,
});

async function commit(entity: ImportEntity, lines: string[]) {
  const job = await importService.createJob(entity, fileOf(entity, lines), false, null);
  await settle();
  return job;
}

function csv(header: readonly string[], rows: Record<string, string>[]): string[] {
  return [
    header.join(','),
    ...rows.map((cells) => header.map((column) => cells[column] ?? '').join(',')),
  ];
}

interface Refusal {
  cells: Record<string, string>;
  column: string;
  message: string;
}

/** A dry run of the refused rows (then the valid ones): each refusal on its row and column. */
async function expectRefusals(
  entity: ImportEntity,
  header: readonly string[],
  refusals: Refusal[],
  valid: Record<string, string>[] = [],
) {
  const job = await oneRowPerChunk(() =>
    importService.createJob(
      entity,
      fileOf(entity, csv(header, [...refusals.map((refusal) => refusal.cells), ...valid])),
      true,
      null,
    ),
  );
  expect(job.status).toBe('FAILED_VALIDATION');
  expect(job.errors.map((error) => [error.row, error.column])).toEqual(
    refusals.map((refusal, index) => [index + 2, refusal.column]),
  );
  refusals.forEach((refusal, index) => {
    expect(job.errors[index]!.message, `row ${index + 2}`).toContain(refusal.message);
  });
  expect(job.successRows).toBe(valid.length);
  return job;
}

/* ------------------------------------------------------------------ exports */

type Row = Record<string, string>;

async function exported(entity: ImportEntity, query: Record<string, string | number> = {}) {
  const response = await request(app)
    .get(`${API}/admin/catalog/export/${entity}`)
    .query(query)
    .set('Cookie', manager.header);
  expect(response.status, String(response.text).slice(0, 300)).toBe(200);
  expect(response.headers['content-type']).toContain('text/csv');
  const [header, ...rows] = parse(response.text.replace('\uFEFF', ''), {
    skip_empty_lines: true,
  }) as string[][];
  return {
    header: header!,
    records: rows.map((cells): Row =>
      Object.fromEntries(header!.map((column, index) => [column, cells[index]!])),
    ),
    disposition: String(response.headers['content-disposition']),
    /** The file as it was served, to import back. */
    text: response.text,
  };
}

const pairsOf = (record: Row) => {
  const codes = record.attributeCodes!.split('|');
  const values = record.attributeValueCodes!.split('|');
  return Object.fromEntries(codes.map((code, index) => [code, values[index]]));
};

describe('catalog exports', () => {
  let brandSlug: string;
  let taxClassCode: string;
  let parent: Awaited<ReturnType<typeof category>>;
  let child: Awaited<ReturnType<typeof category>>;
  let gone: Awaited<ReturnType<typeof category>>;
  let productA: Awaited<ReturnType<typeof product>>;
  let productB: Awaited<ReturnType<typeof product>>;
  let productC: Awaited<ReturnType<typeof product>>;
  let finish: Awaited<ReturnType<typeof attribute>>;
  let size: Awaited<ReturnType<typeof attribute>>;
  const sku = { a1: `IX-EXP-${TAG}-A1`, a2: `IX-EXP-${TAG}-A2`, a3: `IX-EXP-${TAG}-A3` };

  beforeAll(async () => {
    const brand = await prisma.brand.create({
      data: { name: `IX Brand ${tag}`, slug: `ix-brand-${tag}` },
    });
    brandSlug = brand.slug;
    const taxClass = await prisma.taxClass.findFirstOrThrow({
      where: { isDefault: true, deletedAt: null },
    });
    taxClassCode = taxClass.code;

    parent = await category('exp-parent', undefined, { position: 1 });
    child = await category('exp-child', parent, {
      position: 2,
      isActive: false,
      showInMenu: false,
      shortDescription: 'Child, "quoted"',
      seoTitle: '=HYPERLINK("x")',
    });
    gone = await category('exp-gone', undefined, { deletedAt: new Date() });

    productA = await product('exp-a', {
      sku: `IX-EXP-${TAG}-A`,
      status: 'ACTIVE',
      brandId: brand.id,
      taxClassId: taxClass.id,
      basePricePaise: 12_999_50,
      compareAtPricePaise: 15_000_00,
      warrantyMonths: 24,
      weightGrams: 18_000,
      categories: {
        create: [
          { categoryId: child.id, isPrimary: true, primaryMark: true },
          { categoryId: parent.id },
        ],
      },
    });
    productB = await product('exp-b', {
      sku: `IX-EXP-${TAG}-B`,
      categories: { create: [{ categoryId: parent.id }] },
    });
    productC = await product('exp-c', {
      sku: `IX-EXP-${TAG}-C`,
      status: 'ACTIVE',
      deletedAt: new Date(),
    });

    finish = await attribute('IXE_FINISH', [
      { code: 'TEAK', label: 'Teak', position: 1, colorHex: '#8B5A2B' },
      { code: 'WALNUT', label: 'Walnut', position: 2 },
    ]);
    size = await attribute('IXE_SIZE', [{ code: 'S' }, { code: 'L' }]);
    const options = (finishCode: string, sizeCode: string) => ({
      create: [
        { attributeId: finish.id, attributeValueId: valueOf(finish, finishCode) },
        { attributeId: size.id, attributeValueId: valueOf(size, sizeCode) },
      ],
    });

    const a1 = await prisma.productVariant.create({
      data: {
        productId: productA.id,
        sku: sku.a1,
        pricePaise: 13_500_00,
        barcode: `890${TAG}`,
        position: 1,
        isDefault: true,
        defaultMark: true,
        lowStockThreshold: 3,
        attributeValues: options('TEAK', 'S'),
      },
    });
    const a2 = await prisma.productVariant.create({
      data: {
        productId: productA.id,
        sku: sku.a2,
        position: 2,
        isActive: false,
        attributeValues: options('WALNUT', 'L'),
      },
    });
    await prisma.productVariant.create({
      data: { productId: productA.id, sku: sku.a3, deletedAt: new Date() },
    });
    await prisma.productVariant.create({
      data: { productId: productB.id, sku: `IX-EXP-${TAG}-B1` },
    });

    await inventoryService.adjust(a1.id, { absolute: 7, reason: 'INITIAL_STOCK' });
    await inventoryService.reserve(a1.id, 2);

    await prisma.priceAdjustment.createMany({
      data: [
        {
          name: `IX rule product ${tag}`,
          scope: 'PRODUCT',
          adjustmentType: 'PERCENT',
          priority: 5,
          valueBp: 1_000,
          productId: productA.id,
          startsAt: new Date('2027-01-01T00:00:00.000Z'),
          endsAt: new Date('2027-02-01T00:00:00.000Z'),
          isActive: false,
        },
        {
          name: `IX rule variant ${tag}`,
          scope: 'VARIANT',
          adjustmentType: 'FIXED_AMOUNT',
          valuePaise: 500_00,
          variantId: a2.id,
          isActive: false,
        },
        {
          name: `IX rule category ${tag}`,
          scope: 'CATEGORY',
          adjustmentType: 'PERCENT',
          valueBp: 200,
          categoryId: child.id,
          isActive: false,
        },
        {
          name: `IX rule value ${tag}`,
          scope: 'ATTRIBUTE_VALUE',
          adjustmentType: 'PERCENT',
          valueBp: 300,
          attributeId: finish.id,
          attributeValueId: valueOf(finish, 'TEAK'),
          isActive: false,
        },
        {
          name: `IX rule gone ${tag}`,
          scope: 'PRODUCT',
          adjustmentType: 'PERCENT',
          valueBp: 400,
          productId: productA.id,
          isActive: false,
          deletedAt: new Date(),
        },
      ],
    });
  });

  it('exports products with brand, tax class, rupees and categories, filtered as asked', async () => {
    const q = `IX-EXP-${TAG}`;
    const all = await exported('PRODUCT', { q });
    expect(all.header).toEqual(EXPORT_HEADERS.PRODUCT);
    expect(all.disposition).toMatch(/filename="clearwood-product-\d{4}-\d{2}-\d{2}\.csv"/);
    // Live products only, by SKU.
    expect(all.records.map((record) => record.sku)).toEqual([productA.sku, productB.sku]);

    const [a, b] = all.records;
    expect(a).toMatchObject({
      slug: productA.slug,
      name: productA.name,
      status: 'ACTIVE',
      brandSlug,
      taxClassCode,
      basePriceRupees: '12999.50',
      compareAtPriceRupees: '15000.00',
      primaryCategorySlug: child.slug,
      warrantyMonths: '24',
      weightGrams: '18000',
      lengthMm: '',
    });
    expect(a!.categorySlugs!.split('|').sort()).toEqual([child.slug, parent.slug].sort());
    expect(b).toMatchObject({
      status: 'DRAFT',
      brandSlug: '',
      compareAtPriceRupees: '',
      primaryCategorySlug: '',
      categorySlugs: parent.slug,
    });

    const skus = async (query: Record<string, string | number>) =>
      (await exported('PRODUCT', { q, ...query })).records.map((record) => record.sku);
    expect(await skus({ includeDeleted: 'true' })).toEqual([
      productA.sku,
      productB.sku,
      productC.sku,
    ]);
    expect(await skus({ status: 'DRAFT' })).toEqual([productB.sku]);
    expect(await skus({ brandId: productA.brandId! })).toEqual([productA.sku]);
    expect(await skus({ categoryId: child.id })).toEqual([productA.sku]);
    expect(await skus({ limit: 1 })).toEqual([productA.sku]);
  });

  it('exports variants with their options as aligned code lists, by category', async () => {
    const live = await exported('VARIANT', { categoryId: child.id });
    expect(live.header).toEqual(EXPORT_HEADERS.VARIANT);
    expect(live.records.map((record) => record.sku)).toEqual([sku.a1, sku.a2]);

    const [a1, a2] = live.records;
    expect(a1).toMatchObject({
      productSku: productA.sku,
      priceRupees: '13500.00',
      compareAtPriceRupees: '',
      barcode: `890${TAG}`,
      position: '1',
      isDefault: 'true',
      isActive: 'true',
      lowStockThreshold: '3',
      allowBackorder: 'false',
    });
    expect(pairsOf(a1!)).toEqual({ [finish.code]: 'TEAK', [size.code]: 'S' });
    expect(a2).toMatchObject({ isDefault: 'false', isActive: 'false', priceRupees: '' });
    expect(pairsOf(a2!)).toEqual({ [finish.code]: 'WALNUT', [size.code]: 'L' });

    const withDeleted = await exported('VARIANT', { categoryId: child.id, includeDeleted: 'true' });
    expect(withDeleted.records.map((record) => record.sku)).toEqual([sku.a1, sku.a2, sku.a3]);
  });

  it("exports categories parent first with the parent's slug, and deleted ones only when asked", async () => {
    const { header, records } = await exported('CATEGORY');
    expect(header).toEqual(EXPORT_HEADERS.CATEGORY);
    const slugs = records.map((record) => record.slug);
    expect(slugs.indexOf(parent.slug)).toBeGreaterThanOrEqual(0);
    expect(slugs.indexOf(parent.slug)).toBeLessThan(slugs.indexOf(child.slug));
    expect(slugs).not.toContain(gone.slug);

    expect(records.find((record) => record.slug === child.slug)).toEqual({
      slug: child.slug,
      name: child.name,
      parentSlug: parent.slug,
      kind: 'STANDARD',
      position: '2',
      isActive: 'false',
      showInMenu: 'false',
      shortDescription: 'Child, "quoted"',
      // A cell a spreadsheet would run as a formula is neutralised (PROJECT_CONTEXT).
      seoTitle: `'=HYPERLINK("x")`,
      seoDescription: '',
    });
    expect(records.find((record) => record.slug === parent.slug)?.parentSlug).toBe('');

    const withDeleted = await exported('CATEGORY', { includeDeleted: 'true' });
    expect(withDeleted.records.map((record) => record.slug)).toContain(gone.slug);
  });

  it('exports attribute values with their attribute code, in position order', async () => {
    const { header, records } = await exported('ATTRIBUTE_VALUE');
    expect(header).toEqual(EXPORT_HEADERS.ATTRIBUTE_VALUE);
    const ours = records.filter((record) => record.attributeCode === finish.code);
    expect(ours.map((record) => [record.code, record.label, record.position])).toEqual([
      ['TEAK', 'Teak', '1'],
      ['WALNUT', 'Walnut', '2'],
    ]);
    expect(ours[0]).toMatchObject({ colorHex: '#8B5A2B', isActive: 'true' });
    expect(ours[1]!.colorHex).toBe('');
  });

  it('exports price rules with the SKU, slug or value code each one targets', async () => {
    const { header, records, disposition } = await exported('PRICE_ADJUSTMENT');
    expect(header).toEqual(EXPORT_HEADERS.PRICE_ADJUSTMENT);
    expect(disposition).toMatch(/filename="clearwood-price-adjustment-\d{4}-\d{2}-\d{2}\.csv"/);
    const rule = (name: string) => records.find((record) => record.name === `${name} ${tag}`);

    expect(rule('IX rule product')).toMatchObject({
      scope: 'PRODUCT',
      adjustmentType: 'PERCENT',
      basis: 'BASE',
      priority: '5',
      isActive: 'false',
      valueRupees: '',
      valueBp: '1000',
      productSku: productA.sku,
      variantSku: '',
      startsAt: '2027-01-01T00:00:00.000Z',
      endsAt: '2027-02-01T00:00:00.000Z',
    });
    expect(rule('IX rule variant')).toMatchObject({
      valueRupees: '500.00',
      valueBp: '',
      variantSku: sku.a2,
      productSku: '',
    });
    expect(rule('IX rule category')).toMatchObject({ categorySlug: child.slug, productSku: '' });
    expect(rule('IX rule value')).toMatchObject({ attributeValueCode: 'TEAK', categorySlug: '' });
    expect(rule('IX rule gone')).toBeUndefined();

    const withDeleted = await exported('PRICE_ADJUSTMENT', { includeDeleted: 'true' });
    expect(withDeleted.records.some((record) => record.name === `IX rule gone ${tag}`)).toBe(true);
  });

  it('exports the stock and reservations of every live variant', async () => {
    const { header, records } = await exported('INVENTORY');
    expect(header).toEqual(EXPORT_HEADERS.INVENTORY);
    const a1 = records.find((record) => record.variantSku === sku.a1);
    expect([a1?.stockQty, a1?.reservedQty, a1?.lowStockThreshold, a1?.allowBackorder]).toEqual([
      '7',
      '2',
      '3',
      'false',
    ]);
    expect(records.some((record) => record.variantSku === sku.a3)).toBe(false);
  });

  it('refuses an export past EXPORT_MAX_ROWS before the first byte, counted by its own filters (A-319)', async () => {
    // Each request names itself, so its audit row (or none) is found whatever else is written.
    const named = (label: string) => `a319-${label}-${tag}`;
    const auditedAs = (requestId: string) =>
      prisma.auditLog.count({ where: { action: 'EXPORT', entity: 'Catalog', requestId } });
    const download = (
      entity: ImportEntity,
      query: Record<string, string | number>,
      requestId: string,
    ) =>
      request(app)
        .get(`${API}/admin/catalog/export/${entity}`)
        .query(query)
        .set('Cookie', manager.header)
        .set('X-Request-Id', requestId);
    const live = await prisma.category.count({ where: { deletedAt: null } });
    expect(live).toBeGreaterThan(2);

    const cap = env.EXPORT_MAX_ROWS;
    (env as { EXPORT_MAX_ROWS: number }).EXPORT_MAX_ROWS = 2;
    try {
      // Asked for nothing, or for more than the cap: no file, the reason and the numbers.
      const refusals = [
        { entity: 'CATEGORY', query: {}, id: named('all') },
        { entity: 'CATEGORY', query: { limit: 50 }, id: named('limit') },
      ] as const;
      for (const { entity, query, id } of refusals) {
        const refused = await download(entity, query, id);
        expect(refused.status, String(refused.text).slice(0, 300)).toBe(422);
        expect(refused.headers['content-type']).toContain('application/json');
        expect(refused.headers['content-disposition']).toBeUndefined();
        expect(refused.body.error).toMatchObject({
          code: 'EXPORT_TOO_LARGE',
          message: `This export matches ${live} rows, more than the 2 one export may hold. Narrow it with a filter (a status, a date range or a search) and export again.`,
          details: { cap: 2, matched: live },
        });
      }
      // The export's own filters are counted: three of this test's products with the deleted one.
      const q = `IX-EXP-${TAG}`;
      const three = await download('PRODUCT', { q, includeDeleted: 'true' }, named('three'));
      expect(three.status, String(three.text).slice(0, 300)).toBe(422);
      expect(three.body.error.details).toEqual({ cap: 2, matched: 3 });

      // Two live ones fit, audited as an export; a `limit` within the cap is the cut asked for.
      const two = await download('PRODUCT', { q }, named('two'));
      expect(two.status).toBe(200);
      expect((parse(two.text.replace('\uFEFF', '')) as string[][]).slice(1)).toHaveLength(2);
      expect((await exported('CATEGORY', { limit: 2 })).records).toHaveLength(2);
      await vi.waitFor(async () => expect(await auditedAs(named('two'))).toBe(1));

      // A refusal is not an export: nothing is recorded as exported.
      for (const id of [...refusals.map((refusal) => refusal.id), named('three')]) {
        expect(await auditedAs(id), id).toBe(0);
      }
    } finally {
      (env as { EXPORT_MAX_ROWS: number }).EXPORT_MAX_ROWS = cap;
    }
    expect((await exported('CATEGORY', { limit: 3 })).records).toHaveLength(3);
  });

  it('exports an entity only to staff who may read it, as an import needs its own codes (class 5)', async () => {
    const codes = ['catalog.product.export', 'catalog.product.read'];
    const permissions = await prisma.permission.findMany({ where: { code: { in: codes } } });
    expect(permissions).toHaveLength(codes.length);
    await prisma.role.create({
      data: {
        code: `TEST_EXPORT_${TAG}`,
        name: 'Exports products',
        isSystem: false,
        position: 90,
        permissions: { create: permissions.map((permission) => ({ permissionId: permission.id })) },
      },
    });
    const exporter = await admin(`ix.exporter.${tag}@clearwood.local`, `TEST_EXPORT_${TAG}`);
    const download = (entity: ImportEntity) =>
      request(app)
        .get(`${API}/admin/catalog/export/${entity}`)
        .query({ q: `IX-EXP-${TAG}` })
        .set('Cookie', exporter.header);

    const products = await download('PRODUCT');
    expect(products.status, String(products.text).slice(0, 300)).toBe(200);
    expect(products.headers['content-type']).toContain('text/csv');

    const unread = [
      ['VARIANT', 'catalog.variant.read'],
      ['CATEGORY', 'catalog.category.read'],
      ['ATTRIBUTE_VALUE', 'catalog.attribute.read'],
      ['PRICE_ADJUSTMENT', 'pricing.adjustment.read'],
      ['INVENTORY', 'catalog.inventory.read'],
    ] as const;
    for (const [entity, code] of unread) {
      const refused = await download(entity);
      expect(refused.status, `${entity}: ${String(refused.text).slice(0, 300)}`).toBe(403);
      expect(refused.headers['content-disposition'], entity).toBeUndefined();
      expect(refused.body.error, entity).toMatchObject({
        code: 'FORBIDDEN',
        message: `Exporting ${entity} requires ${code}`,
        details: { entity, missing: [code] },
      });
    }
  });

  it('reads an export a batch at a time, every row once, in order', async () => {
    const whole = await exported('CATEGORY', { limit: 7 });
    expect(whole.records).toHaveLength(7);

    const batch = env.EXPORT_BATCH_ROWS;
    (env as { EXPORT_BATCH_ROWS: number }).EXPORT_BATCH_ROWS = 2;
    let reads = 0;
    try {
      const batched = await patched(
        prisma.category,
        'findMany',
        (original) => (args) => {
          reads += 1;
          return original(args);
        },
        () => exported('CATEGORY', { limit: 7 }),
      );
      expect(batched.records).toEqual(whole.records);
      // 2 + 2 + 2 + 1: never the whole table in one read (A-113).
      expect(reads).toBeGreaterThanOrEqual(4);
    } finally {
      (env as { EXPORT_BATCH_ROWS: number }).EXPORT_BATCH_ROWS = batch;
    }
  });

  it('serves a header-only template with the columns an export writes', async () => {
    for (const entity of ['VARIANT', 'PRICE_ADJUSTMENT'] as const) {
      const response = await request(app)
        .get(`${API}/admin/catalog/import/templates/${entity}`)
        .set('Cookie', manager.header);
      expect(response.status).toBe(200);
      expect(response.headers['content-disposition']).toContain(
        `clearwood-${entity.toLowerCase()}-template.csv`,
      );
      expect(parse(response.text) as string[][]).toEqual([exportService.headersFor(entity)]);
    }
    expect(exportService.headersFor('VARIANT')).toContain('attributeValueCodes');
  });

  it('imports its own variant export back unchanged', async () => {
    const response = await request(app)
      .get(`${API}/admin/catalog/export/VARIANT`)
      .query({ categoryId: child.id })
      .set('Cookie', manager.header);
    expect(response.status).toBe(200);

    const job = await importService.createJob(
      'VARIANT',
      { buffer: Buffer.from(response.text), originalName: 'variants-round-trip.csv' },
      false,
      null,
    );
    await settle();
    expect(job.status, JSON.stringify(job.errors)).toBe('COMPLETED');
    expect(job.successRows).toBe(2);

    const a1 = await prisma.productVariant.findUniqueOrThrow({
      where: { sku: sku.a1 },
      include: { attributeValues: true },
    });
    expect(a1).toMatchObject({
      pricePaise: 13_500_00,
      barcode: `890${TAG}`,
      isDefault: true,
      lowStockThreshold: 3,
      isActive: true,
    });
    expect(a1.attributeValues.map((row) => row.attributeValueId).sort()).toEqual(
      [valueOf(finish, 'TEAK'), valueOf(size, 'S')].sort(),
    );
    expect(
      (await prisma.productVariant.findUniqueOrThrow({ where: { sku: sku.a2 } })).isActive,
    ).toBe(false);
  });
});

/* ------------------------------------------------------------------ imports */

describe('reading an import file', () => {
  it('refuses more rows than IMPORT_MAX_ROWS, or a file without its key columns, before any job', async () => {
    const before = await prisma.importJob.count();
    const max = env.IMPORT_MAX_ROWS;
    (env as { IMPORT_MAX_ROWS: number }).IMPORT_MAX_ROWS = 2;
    let tooMany: request.Response;
    try {
      tooMany = await post('/admin/catalog/import/CATEGORY')
        .field('dryRun', 'true')
        .attach(
          'files',
          Buffer.from(['slug,name', 'ix-a,A a', 'ix-b,B b', 'ix-c,C c'].join('\n')),
          'categories.csv',
        );
    } finally {
      (env as { IMPORT_MAX_ROWS: number }).IMPORT_MAX_ROWS = max;
    }
    expect(tooMany.status).toBe(422);
    expect(tooMany.body.error).toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { rows: 3, max: 2, field: 'files' },
    });

    const noCode = await post('/admin/catalog/import/ATTRIBUTE_VALUE')
      .field('dryRun', 'true')
      .attach('files', Buffer.from('attributeCode,label\nX,Y'), 'values.csv');
    expect(noCode.status).toBe(422);
    expect(noCode.body.error.details).toEqual({
      missing: ['code'],
      expected: EXPORT_HEADERS.ATTRIBUTE_VALUE,
      field: 'files',
    });

    const noSku = await post('/admin/catalog/import/PRODUCT')
      .field('dryRun', 'true')
      .attach('files', Buffer.from('name,basePriceRupees\nChair,100'), 'products.csv');
    expect(noSku.status).toBe(422);
    expect(noSku.body.error.details).toMatchObject({ missing: ['sku'], field: 'files' });

    expect(await prisma.importJob.count()).toBe(before);
  });

  it('reports the rows after a failing one as rolled back with it, never as written', async () => {
    const header = 'slug,name,kind';
    const firstFails = await importService.createJob(
      'CATEGORY',
      fileOf('CATEGORY', [header, `ix-rb-one-${tag},IX One,PALACE`, `ix-rb-two-${tag},IX Two,`]),
      false,
      null,
    );
    expect(firstFails.status).toBe('FAILED');
    expect(firstFails.errors).toEqual([
      expect.objectContaining({ row: 2, column: 'kind' }),
      { row: 3, column: null, message: 'Chunk rolled back' },
    ]);
    expect(firstFails.successRows).toBe(0);
    expect(await prisma.category.count({ where: { slug: { in: [`ix-rb-two-${tag}`] } } })).toBe(0);
  });

  it('refuses a slug with no letter or digit in it on the slug column', async () => {
    await expectRefusals(
      'CATEGORY',
      ['slug', 'name'],
      [
        {
          cells: { slug: '!!!', name: 'IX Bangs' },
          column: 'slug',
          message: '"!!!" has no letter or digit to make a slug from',
        },
      ],
      [{ slug: `ix-slug-ok-${tag}`, name: 'IX Slug OK' }],
    );

    // A product's slug falls back to its name: a name with nothing to make one from asks for it.
    await expectRefusals(
      'PRODUCT',
      ['sku', 'slug', 'name'],
      [
        {
          cells: { sku: `IX-SLUG-STARS-${TAG}`, slug: '***', name: 'IX Stars' },
          column: 'slug',
          message: '"***" has no letter or digit to make a slug from',
        },
        {
          cells: { sku: `IX-SLUG-BANGS-${TAG}`, name: '!!' },
          column: 'slug',
          message: 'the name "!!" has no letter or digit to make a slug from; fill in slug',
        },
      ],
      [{ sku: `IX-SLUG-FINE-${TAG}`, name: 'IX Slug Fine' }],
    );
  });
});

describe('a name with no letter or digit, in the admin API', () => {
  it('is refused with 422 on slug when a slug would be made from it, never a 500', async () => {
    const before = await Promise.all([prisma.product.count(), prisma.category.count()]);
    for (const [url, body] of [
      ['/admin/catalog/products', { sku: `IX-BANGS-${TAG}`, name: '!!' }],
      ['/admin/catalog/categories', { name: '!!' }],
    ] as const) {
      const refused = await post(url).send(body);
      expect(refused.status, url).toBe(422);
      expect(refused.body.error, url).toMatchObject({
        code: 'VALIDATION_ERROR',
        message: '"!!" has no letter or digit to make a slug from',
        details: { value: '!!', field: 'slug' },
      });
    }
    expect(await Promise.all([prisma.product.count(), prisma.category.count()])).toEqual(before);

    // With a slug of its own, the same name is taken.
    const named = await post('/admin/catalog/categories').send({
      name: '!!',
      slug: `ix-bangs-${tag}`,
    });
    expect(named.status, JSON.stringify(named.body)).toBe(201);
    expect(named.body.data).toMatchObject({ name: '!!', slug: `ix-bangs-${tag}` });
  });
});

describe('number cells', () => {
  it('refuse at the dry run, on their column, a number past the admin API limits or the column', async () => {
    const host = await product('num-host');
    const variant = await prisma.productVariant.create({
      data: { productId: host.id, sku: `IX-NUM-V-${TAG}` },
    });
    const sku = (n: number) => `IX-NUM-${n}-${TAG}`;
    const money = 'is not an amount from 0.00 to 21474836.47';
    const wholeNumber = 'is not a whole number from 0 to 2147483647';

    await expectRefusals(
      'PRODUCT',
      [
        'sku',
        'name',
        'basePriceRupees',
        'compareAtPriceRupees',
        'warrantyMonths',
        'weightGrams',
        'heightMm',
      ],
      [
        {
          cells: { sku: sku(1), name: 'IX Num', basePriceRupees: '-100' },
          column: 'basePriceRupees',
          message: `"-100" ${money}`,
        },
        {
          cells: { sku: sku(2), name: 'IX Num', basePriceRupees: '21474836.48' },
          column: 'basePriceRupees',
          message: `"21474836.48" ${money}`,
        },
        {
          cells: { sku: sku(3), name: 'IX Num', compareAtPriceRupees: '-0.01' },
          column: 'compareAtPriceRupees',
          message: `"-0.01" ${money}`,
        },
        {
          cells: { sku: sku(4), name: 'IX Num', warrantyMonths: '601' },
          column: 'warrantyMonths',
          message: '"601" is not a whole number from 0 to 600',
        },
        {
          cells: { sku: sku(5), name: 'IX Num', weightGrams: '3000000000' },
          column: 'weightGrams',
          message: `"3000000000" ${wholeNumber}`,
        },
        {
          cells: { sku: sku(6), name: 'IX Num', heightMm: '2147483648' },
          column: 'heightMm',
          message: `"2147483648" ${wholeNumber}`,
        },
      ],
      // The limits themselves are taken.
      [
        {
          sku: sku(7),
          name: 'IX Num Max',
          basePriceRupees: '21474836.47',
          warrantyMonths: '600',
          weightGrams: '2147483647',
        },
      ],
    );

    await expectRefusals(
      'VARIANT',
      ['sku', 'productSku', 'priceRupees', 'position', 'lowStockThreshold'],
      [
        {
          cells: { sku: sku(11), productSku: host.sku, priceRupees: '-5' },
          column: 'priceRupees',
          message: `"-5" ${money}`,
        },
        {
          cells: { sku: sku(12), productSku: host.sku, position: '10001' },
          column: 'position',
          message: '"10001" is not a whole number from 0 to 10000',
        },
        {
          cells: { sku: sku(13), productSku: host.sku, lowStockThreshold: '100001' },
          column: 'lowStockThreshold',
          message: '"100001" is not a whole number from 0 to 100000',
        },
      ],
      [{ sku: sku(14), productSku: host.sku, position: '10000', lowStockThreshold: '100000' }],
    );

    await expectRefusals(
      'CATEGORY',
      ['slug', 'name', 'position'],
      [
        {
          cells: { slug: `ix-num-cat-${tag}`, name: 'IX Num Cat', position: '100001' },
          column: 'position',
          message: '"100001" is not a whole number from 0 to 100000',
        },
      ],
      [{ slug: `ix-num-cat-ok-${tag}`, name: 'IX Num Cat OK', position: '100000' }],
    );

    await expectRefusals(
      'PRICE_ADJUSTMENT',
      ['name', 'scope', 'adjustmentType', 'valueRupees', 'valueBp'],
      [
        {
          cells: {
            name: `IX num bp ${tag}`,
            scope: 'GLOBAL',
            adjustmentType: 'PERCENT',
            valueBp: '2147483648',
          },
          column: 'valueBp',
          message: '"2147483648" is not a whole number from -2147483648 to 2147483647',
        },
        {
          cells: {
            name: `IX num rupees ${tag}`,
            scope: 'GLOBAL',
            adjustmentType: 'FIXED_AMOUNT',
            valueRupees: '-21474836.49',
          },
          column: 'valueRupees',
          message: '"-21474836.49" is not an amount from -21474836.48 to 21474836.47',
        },
      ],
      // What the admin API takes, the import takes: the API sets no floor on valueBp.
      [
        {
          name: `IX num deep ${tag}`,
          scope: 'GLOBAL',
          adjustmentType: 'PERCENT',
          valueBp: '-2000000',
        },
      ],
    );

    await expectRefusals(
      'INVENTORY',
      ['variantSku', 'stockQty'],
      [
        {
          cells: { variantSku: variant.sku, stockQty: '1000001' },
          column: 'stockQty',
          message: '"1000001" is not a whole number from 0 to 1000000',
        },
        {
          cells: { variantSku: variant.sku, stockQty: '3000000000' },
          column: 'stockQty',
          message: '"3000000000" is not a whole number from 0 to 1000000',
        },
      ],
      [{ variantSku: variant.sku, stockQty: '1000000' }],
    );
    expect(
      (await prisma.productVariant.findUniqueOrThrow({ where: { id: variant.id } })).stockQty,
    ).toBe(0);
  });
});

describe('PRODUCT import', () => {
  const header = [
    'sku',
    'slug',
    'name',
    'productType',
    'brandSlug',
    'taxClassCode',
    'basePriceRupees',
    'primaryCategorySlug',
    'categorySlugs',
    'weightGrams',
  ] as const;

  it('refuses each invalid row on its column, and writes nothing on a dry run', async () => {
    const deleted = await product('prd-gone', { deletedAt: new Date() });
    const taken = await product('prd-taken');
    const home = await category('prd-home');
    const service = await category('prd-service', undefined, { kind: 'SERVICE' });
    const fresh = (n: number) => `IX-PRD-NEW${n}-${TAG}`;

    const job = await expectRefusals(
      'PRODUCT',
      header,
      [
        { cells: { name: 'IX No Sku' }, column: 'sku', message: 'sku is required' },
        {
          cells: { sku: deleted.sku, name: 'IX Back' },
          column: 'sku',
          message: 'belongs to a deleted product; restore it first',
        },
        { cells: { sku: fresh(1) }, column: 'name', message: 'name is required' },
        {
          cells: { sku: fresh(2), name: 'N'.repeat(161) },
          column: 'name',
          message: 'name:',
        },
        {
          cells: { sku: fresh(3), name: 'IX Chair', productType: 'CHAIR' },
          column: 'productType',
          message: '"CHAIR" is not one of SIMPLE',
        },
        {
          cells: { sku: fresh(4), name: 'IX Price', basePriceRupees: '12.345' },
          column: 'basePriceRupees',
          message: 'at most two decimal places',
        },
        {
          cells: { sku: fresh(5), name: 'IX Weight', weightGrams: '12.5' },
          column: 'weightGrams',
          message: '"12.5" is not a whole number from 0 to 2147483647',
        },
        {
          cells: { sku: fresh(6), name: 'IX Brand', brandSlug: `nope-${tag}` },
          column: 'brandSlug',
          message: `unknown brand "nope-${tag}"`,
        },
        {
          cells: { sku: fresh(7), name: 'IX Tax', taxClassCode: `NOPE-${TAG}` },
          column: 'taxClassCode',
          message: `unknown tax class "NOPE-${TAG}"`,
        },
        {
          cells: { sku: fresh(8), name: 'IX Cats', categorySlugs: `${home.slug}|nope-${tag}` },
          column: 'categorySlugs',
          message: `unknown categories: nope-${tag}`,
        },
        {
          cells: { sku: fresh(9), name: 'IX Service', primaryCategorySlug: service.slug },
          column: 'categorySlugs',
          message: `service categories take enquiries, not products: ${service.slug}`,
        },
        {
          cells: { sku: fresh(10), name: 'IX Clash', slug: taken.slug },
          column: 'slug',
          message: `slug "${taken.slug}" is already in use`,
        },
      ],
      [{ sku: fresh(11), name: `IX Valid ${tag}`, primaryCategorySlug: home.slug }],
    );
    expect(job.dryRun).toBe(true);
    expect(await prisma.product.count({ where: { sku: { startsWith: 'IX-PRD-NEW' } } })).toBe(0);
  });

  it('creates a product from every column it carries, and updates only the columns a file carries', async () => {
    const brand = await prisma.brand.create({
      data: { name: `IX Prd Brand ${tag}`, slug: `ix-prd-brand-${tag}` },
    });
    const taxClass = await prisma.taxClass.findFirstOrThrow({
      where: { isDefault: true, deletedAt: null },
    });
    const top = await category('prd-top');
    const leaf = await category('prd-leaf', top);
    const existing = await product('prd-existing', {
      taxClassId: taxClass.id,
      compareAtPricePaise: 9_000_00,
      weightGrams: 700,
      description: 'Before',
    });
    const newSku = `IX-PRD-CREATED-${TAG}`;

    const created = await commit('PRODUCT', [
      'sku,slug,name,productType,visibility,brandSlug,taxClassCode,basePriceRupees,compareAtPriceRupees,primaryCategorySlug,categorySlugs,warrantyMonths,weightGrams,lengthMm,widthMm,heightMm,shortDescription,description,seoTitle,seoDescription,searchKeywords',
      `${newSku},,IX Created ${tag},MADE_TO_ORDER,HIDDEN,${brand.slug},${taxClass.code},"4,500.00",5000,${leaf.slug},${top.slug}|${leaf.slug},12,900,1200,600,750,Short words,Long words,SEO title,SEO words,teak sideboard`,
    ]);
    expect(created.status, JSON.stringify(created.errors)).toBe('COMPLETED');

    const row = await prisma.product.findUniqueOrThrow({
      where: { sku: newSku },
      include: { categories: true },
    });
    expect(row).toMatchObject({
      slug: `ix-created-${tag}`,
      name: `IX Created ${tag}`,
      // Imports never publish.
      status: 'DRAFT',
      productType: 'MADE_TO_ORDER',
      visibility: 'HIDDEN',
      brandId: brand.id,
      taxClassId: taxClass.id,
      basePricePaise: 4_500_00,
      compareAtPricePaise: 5_000_00,
      warrantyMonths: 12,
      weightGrams: 900,
      lengthMm: 1200,
      widthMm: 600,
      heightMm: 750,
      shortDescription: 'Short words',
      description: 'Long words',
      seoTitle: 'SEO title',
      seoDescription: 'SEO words',
      searchKeywords: 'teak sideboard',
    });
    expect(row.categories.map((link) => [link.categoryId, link.isPrimary]).sort()).toEqual(
      [
        [leaf.id, true],
        [top.id, false],
      ].sort(),
    );

    const updated = await commit('PRODUCT', [
      'sku,brandSlug,taxClassCode,compareAtPriceRupees,weightGrams,description',
      `${existing.sku},${brand.slug},,,1500,Updated words`,
    ]);
    expect(updated.status, JSON.stringify(updated.errors)).toBe('COMPLETED');
    expect(await prisma.product.findUniqueOrThrow({ where: { id: existing.id } })).toMatchObject({
      brandId: brand.id,
      taxClassId: null,
      compareAtPricePaise: null,
      weightGrams: 1500,
      description: 'Updated words',
      // Not in the file: left alone.
      name: existing.name,
      basePricePaise: existing.basePricePaise,
      version: existing.version + 1,
    });
  });
});

describe('VARIANT import', () => {
  let host: Awaited<ReturnType<typeof product>>;
  let finish: Awaited<ReturnType<typeof attribute>>;
  let size: Awaited<ReturnType<typeof attribute>>;
  let local: Awaited<ReturnType<typeof attribute>>;

  beforeAll(async () => {
    host = await product('var-host', { productType: 'VARIABLE' });
    finish = await attribute('IXV_FINISH', [{ code: 'TEAK' }, { code: 'WALNUT' }]);
    size = await attribute('IXV_SIZE', [{ code: 'S' }, { code: 'L' }]);
    local = await attribute('IXV_LOCAL', [{ code: 'ONE' }], false);
  });

  it('refuses each invalid row on its column, the admin API option rules included', async () => {
    const other = await product('var-other');
    const foreign = await prisma.productVariant.create({
      data: { productId: other.id, sku: `IX-VAR-FOREIGN-${TAG}` },
    });
    const deleted = await prisma.productVariant.create({
      data: { productId: host.id, sku: `IX-VAR-GONE-${TAG}`, deletedAt: new Date() },
    });
    const both = `${finish.code}|${size.code}`;
    const taken = await commit('VARIANT', [
      'sku,productSku,attributeCodes,attributeValueCodes',
      `IX-VAR-TEAK-L-${TAG},${host.sku},${both},TEAK|L`,
    ]);
    expect(taken.status, JSON.stringify(taken.errors)).toBe('COMPLETED');
    const fresh = (n: number) => `IX-VAR-NEW${n}-${TAG}`;

    await expectRefusals(
      'VARIANT',
      [
        'sku',
        'productSku',
        'priceRupees',
        'isDefault',
        'position',
        'attributeCodes',
        'attributeValueCodes',
      ],
      [
        { cells: { productSku: host.sku }, column: 'sku', message: 'sku is required' },
        { cells: { sku: fresh(1) }, column: 'productSku', message: 'productSku is required' },
        {
          cells: { sku: fresh(2), productSku: `NOPE-${TAG}` },
          column: 'productSku',
          message: `unknown product "NOPE-${TAG}"`,
        },
        {
          cells: { sku: foreign.sku, productSku: host.sku },
          column: 'sku',
          message: 'is a variant of another product',
        },
        {
          cells: { sku: deleted.sku, productSku: host.sku },
          column: 'sku',
          message: 'belongs to a deleted variant',
        },
        {
          cells: { sku: fresh(3), productSku: host.sku, priceRupees: '9.999' },
          column: 'priceRupees',
          message: 'at most two decimal places',
        },
        {
          cells: { sku: fresh(4), productSku: host.sku, position: '-1' },
          column: 'position',
          message: '"-1" is not a whole number from 0 to 10000',
        },
        {
          cells: { sku: fresh(5), productSku: host.sku, isDefault: 'maybe' },
          column: 'isDefault',
          message: '"maybe" is not a boolean',
        },
        {
          cells: {
            sku: fresh(6),
            productSku: host.sku,
            attributeCodes: both,
            attributeValueCodes: 'TEAK',
          },
          column: 'attributeValueCodes',
          message: 'give one value code for every attribute code',
        },
        {
          cells: {
            sku: fresh(7),
            productSku: host.sku,
            attributeCodes: `NOPE_${TAG}`,
            attributeValueCodes: 'X',
          },
          column: 'attributeCodes',
          message: `unknown attributes: NOPE_${TAG}`,
        },
        {
          cells: {
            sku: fresh(8),
            productSku: host.sku,
            attributeCodes: finish.code,
            attributeValueCodes: 'OAK',
          },
          column: 'attributeValueCodes',
          message: `"OAK" is not a value of ${finish.code}`,
        },
        {
          cells: {
            sku: fresh(9),
            productSku: host.sku,
            attributeCodes: local.code,
            attributeValueCodes: 'ONE',
          },
          column: 'attributeValueCodes',
          message: 'is not a variant-defining attribute for this product',
        },
        {
          cells: {
            sku: fresh(10),
            productSku: host.sku,
            attributeCodes: both,
            attributeValueCodes: 'TEAK|L',
          },
          column: 'attributeValueCodes',
          message: 'Another variant of this product already has exactly these options',
        },
      ],
      [
        {
          sku: fresh(11),
          productSku: host.sku,
          attributeCodes: both,
          attributeValueCodes: 'WALNUT|L',
        },
      ],
    );
    expect(
      await prisma.productVariant.count({ where: { sku: { startsWith: 'IX-VAR-NEW' } } }),
    ).toBe(0);
  });

  it('creates a variant with its options as the only default, then updates only what a file carries', async () => {
    const owner = await product('var-owner', { productType: 'VARIABLE' });
    const current = await prisma.productVariant.create({
      data: {
        productId: owner.id,
        sku: `IX-VAR-CURRENT-${TAG}`,
        isDefault: true,
        defaultMark: true,
      },
    });
    const newSku = `IX-VAR-CREATED-${TAG}`;
    const both = `${finish.code}|${size.code}`;

    const created = await commit('VARIANT', [
      'sku,productSku,name,priceRupees,compareAtPriceRupees,barcode,position,isDefault,isActive,lowStockThreshold,allowBackorder,attributeCodes,attributeValueCodes',
      `${newSku},${owner.sku},Teak large,"2,499.00",3000,BC-${TAG},4,yes,1,2,y,${both},TEAK|L`,
    ]);
    expect(created.status, JSON.stringify(created.errors)).toBe('COMPLETED');

    const teakLarge = [
      { attributeId: finish.id, attributeValueId: valueOf(finish, 'TEAK') },
      { attributeId: size.id, attributeValueId: valueOf(size, 'L') },
    ];
    const row = await prisma.productVariant.findUniqueOrThrow({
      where: { sku: newSku },
      include: { attributeValues: true },
    });
    expect(row).toMatchObject({
      productId: owner.id,
      name: 'Teak large',
      pricePaise: 2_499_00,
      compareAtPricePaise: 3_000_00,
      barcode: `BC-${TAG}`,
      position: 4,
      isDefault: true,
      defaultMark: true,
      isActive: true,
      lowStockThreshold: 2,
      allowBackorder: true,
      // Nothing in stock, but backorders are allowed.
      stockStatus: 'PREORDER',
      combinationKey: combinationKeyOf(teakLarge),
    });
    expect(row.combinationKey).toMatch(/^[0-9a-f]{64}$/);
    expect(row.attributeValues.map((pair) => pair.attributeValueId).sort()).toEqual(
      teakLarge.map((pair) => pair.attributeValueId).sort(),
    );
    // The imported default replaced the product's current one.
    expect(
      await prisma.productVariant.findUniqueOrThrow({ where: { id: current.id } }),
    ).toMatchObject({ isDefault: false, defaultMark: null });

    const repriced = await commit('VARIANT', [
      'sku,productSku,priceRupees,attributeCodes,attributeValueCodes',
      `${newSku},${owner.sku},2599,${both},WALNUT|S`,
    ]);
    expect(repriced.status, JSON.stringify(repriced.errors)).toBe('COMPLETED');
    const walnutSmall = [
      { attributeId: finish.id, attributeValueId: valueOf(finish, 'WALNUT') },
      { attributeId: size.id, attributeValueId: valueOf(size, 'S') },
    ];
    const after = await prisma.productVariant.findUniqueOrThrow({
      where: { sku: newSku },
      include: { attributeValues: true },
    });
    expect(after).toMatchObject({
      pricePaise: 2_599_00,
      combinationKey: combinationKeyOf(walnutSmall),
      // Not in the file: left alone.
      name: 'Teak large',
      barcode: `BC-${TAG}`,
      isDefault: true,
      version: row.version + 1,
    });
    expect(after.attributeValues.map((pair) => pair.attributeValueId).sort()).toEqual(
      walnutSmall.map((pair) => pair.attributeValueId).sort(),
    );

    // Empty option cells leave the options as they are.
    const renamed = await commit('VARIANT', [
      'sku,productSku,name,attributeCodes,attributeValueCodes',
      `${newSku},${owner.sku},Walnut small,,`,
    ]);
    expect(renamed.status, JSON.stringify(renamed.errors)).toBe('COMPLETED');
    expect(await prisma.productVariant.findUniqueOrThrow({ where: { sku: newSku } })).toMatchObject(
      { name: 'Walnut small', combinationKey: combinationKeyOf(walnutSmall) },
    );
  });
});

describe('CATEGORY import', () => {
  it('refuses each invalid row on its column, the tree rules included', async () => {
    const deleted = await category('cat-gone', undefined, { deletedAt: new Date() });
    const holder = await category('cat-holder');
    const held = await product('cat-held');
    await prisma.productCategory.create({
      data: { productId: held.id, categoryId: holder.id, isPrimary: true, primaryMark: true },
    });
    const branch = await category('cat-branch');
    const twig = await category('cat-twig', branch);
    const d0 = await category('cat-d0');
    const d1 = await category('cat-d1', d0);
    const d2 = await category('cat-d2', d1);
    const d3 = await category('cat-d3', d2);
    const s0 = await category('cat-s0');
    await category('cat-s1', s0);
    const fresh = (n: number) => `ix-cat-new${n}-${tag}`;

    await expectRefusals(
      'CATEGORY',
      ['slug', 'name', 'parentSlug', 'kind', 'position', 'isActive'],
      [
        { cells: { name: 'IX Nameless' }, column: 'slug', message: 'slug is required' },
        {
          cells: { slug: deleted.slug, name: 'IX Back' },
          column: 'slug',
          message: 'belongs to a deleted category; restore it first',
        },
        { cells: { slug: fresh(1) }, column: 'name', message: 'name is required' },
        { cells: { slug: fresh(2), name: 'N'.repeat(161) }, column: 'name', message: 'name:' },
        {
          cells: { slug: fresh(3), name: 'IX Palace', kind: 'PALACE' },
          column: 'kind',
          message: '"PALACE" is not one of STANDARD',
        },
        {
          cells: { slug: fresh(4), name: 'IX First', position: 'first' },
          column: 'position',
          message: '"first" is not a whole number from 0 to 100000',
        },
        {
          cells: { slug: fresh(5), name: 'IX Maybe', isActive: 'maybe' },
          column: 'isActive',
          message: '"maybe" is not a boolean',
        },
        {
          cells: { slug: holder.slug, name: holder.name, kind: 'SERVICE' },
          column: 'kind',
          message: `"${holder.slug}" still holds 1 products`,
        },
        {
          cells: { slug: branch.slug, name: branch.name, parentSlug: twig.slug },
          column: 'parentSlug',
          message: 'a category cannot move under itself or a descendant',
        },
        {
          cells: { slug: branch.slug, name: branch.name, parentSlug: branch.slug },
          column: 'parentSlug',
          message: 'a category cannot move under itself or a descendant',
        },
        {
          cells: { slug: s0.slug, name: s0.name, parentSlug: d3.slug },
          column: 'parentSlug',
          message: 'the tree would reach depth 5; the cap is 4',
        },
        {
          cells: { slug: fresh(6), name: 'IX Orphan', parentSlug: `nope-${tag}` },
          column: 'parentSlug',
          message: `unknown parent "nope-${tag}"`,
        },
      ],
      [{ slug: fresh(7), name: 'IX Valid', parentSlug: d3.slug }],
    );
    expect(await prisma.category.count({ where: { slug: { startsWith: 'ix-cat-new' } } })).toBe(0);
    expect((await prisma.category.findUniqueOrThrow({ where: { id: s0.id } })).depth).toBe(0);
  });

  it('creates categories, moves a subtree with its descendants, renames in place and moves back to the root', async () => {
    const mover = await category('cat-mover');
    const moverChild = await category('cat-mover-child', mover);
    const target = await category('cat-target');
    const root = `ix-cat-root-${tag}`;
    const leaf = `ix-cat-leaf-${tag}`;

    const created = await commit('CATEGORY', [
      'slug,name,parentSlug,kind,position,isActive,showInMenu,shortDescription,seoTitle,seoDescription',
      `${root},IX Cat Root ${tag},,SPECIAL_COLLECTION,4,false,no,Root words,Root title,Root description`,
      `${leaf},IX Cat Leaf ${tag},${root},,,,,,,`,
      `${mover.slug},${mover.name},${target.slug},,,,,,,`,
    ]);
    expect(created.status, JSON.stringify(created.errors)).toBe('COMPLETED');

    const rootRow = await prisma.category.findUniqueOrThrow({ where: { slug: root } });
    expect(rootRow).toMatchObject({
      name: `IX Cat Root ${tag}`,
      parentId: null,
      path: root,
      depth: 0,
      kind: 'SPECIAL_COLLECTION',
      position: 4,
      isActive: false,
      showInMenu: false,
      shortDescription: 'Root words',
      seoTitle: 'Root title',
      seoDescription: 'Root description',
    });
    expect(await prisma.category.findUniqueOrThrow({ where: { slug: leaf } })).toMatchObject({
      parentId: rootRow.id,
      path: `${root}/${leaf}`,
      depth: 1,
      // A new category takes the defaults for what its row leaves empty.
      kind: 'STANDARD',
      isActive: true,
      showInMenu: true,
      shortDescription: null,
    });
    expect(await prisma.category.findUniqueOrThrow({ where: { id: mover.id } })).toMatchObject({
      parentId: target.id,
      path: `${target.path}/${mover.slug}`,
      depth: 1,
      version: mover.version + 1,
    });
    expect(await prisma.category.findUniqueOrThrow({ where: { id: moverChild.id } })).toMatchObject(
      { path: `${target.path}/${mover.slug}/${moverChild.slug}`, depth: 2 },
    );

    // No parentSlug column: a rename leaves the category where it is.
    const renamed = await commit('CATEGORY', [
      'slug,name',
      `${mover.slug},IX Mover Renamed ${tag}`,
    ]);
    expect(renamed.status, JSON.stringify(renamed.errors)).toBe('COMPLETED');
    expect(await prisma.category.findUniqueOrThrow({ where: { id: mover.id } })).toMatchObject({
      name: `IX Mover Renamed ${tag}`,
      parentId: target.id,
      depth: 1,
    });

    // An empty parentSlug is the root.
    const rooted = await commit('CATEGORY', ['slug,parentSlug', `${mover.slug},`]);
    expect(rooted.status, JSON.stringify(rooted.errors)).toBe('COMPLETED');
    expect(await prisma.category.findUniqueOrThrow({ where: { id: mover.id } })).toMatchObject({
      parentId: null,
      path: mover.slug,
      depth: 0,
      name: `IX Mover Renamed ${tag}`,
    });
    expect(await prisma.category.findUniqueOrThrow({ where: { id: moverChild.id } })).toMatchObject(
      { path: `${mover.slug}/${moverChild.slug}`, depth: 1 },
    );
  });
});

describe('ATTRIBUTE_VALUE import', () => {
  let finish: Awaited<ReturnType<typeof attribute>>;

  beforeAll(async () => {
    finish = await attribute('IXA_FINISH', [{ code: 'TEAK', label: 'Teak', position: 3 }]);
    await prisma.attributeValue.update({
      where: { id: valueOf(finish, 'TEAK') },
      data: { description: 'Warm', colorHex: '#8B5A2B' },
    });
    await prisma.attributeValue.create({
      data: { attributeId: finish.id, code: 'GONE', label: 'Gone', deletedAt: new Date() },
    });
  });

  it('refuses each invalid row on its column, as the admin API validates a value', async () => {
    await expectRefusals(
      'ATTRIBUTE_VALUE',
      ['attributeCode', 'code', 'label', 'position', 'colorHex', 'isActive'],
      [
        { cells: { code: 'OAK' }, column: 'attributeCode', message: 'attributeCode is required' },
        { cells: { attributeCode: finish.code }, column: 'code', message: 'code is required' },
        {
          cells: { attributeCode: `NOPE_${TAG}`, code: 'OAK' },
          column: 'attributeCode',
          message: `unknown attribute "NOPE_${TAG}"`,
        },
        {
          cells: { attributeCode: finish.code, code: 'GONE' },
          column: 'code',
          message: '"GONE" is a deleted value; restore it first',
        },
        {
          cells: { attributeCode: finish.code, code: 'OAK', colorHex: 'brown' },
          column: 'colorHex',
          message: 'colorHex:',
        },
        {
          cells: { attributeCode: finish.code, code: 'lower-case' },
          column: 'code',
          message: 'code: Use UPPER_SNAKE_CASE',
        },
        {
          cells: { attributeCode: finish.code, code: 'PINE', position: 'first' },
          column: 'position',
          message: '"first" is not a whole number from 0 to 10000',
        },
        {
          cells: { attributeCode: finish.code, code: 'ASH', isActive: 'maybe' },
          column: 'isActive',
          message: '"maybe" is not a boolean',
        },
        {
          cells: { attributeCode: finish.code, code: 'ELM', label: 'L'.repeat(161) },
          column: 'label',
          message: 'label:',
        },
      ],
      [{ attributeCode: finish.code, code: 'OAK', label: 'Oak' }],
    );
    expect(await prisma.attributeValue.count({ where: { attributeId: finish.id } })).toBe(2);
  });

  it('creates a value, its label defaulting to its code, and updates only what a file carries', async () => {
    const job = await commit('ATTRIBUTE_VALUE', [
      'attributeCode,code,label,position,colorHex,isActive,description',
      `${finish.code},MAPLE,,,,,`,
      `${finish.code},TEAK,Golden teak,,#AA7744,false,`,
    ]);
    expect(job.status, JSON.stringify(job.errors)).toBe('COMPLETED');

    const maple = await prisma.attributeValue.findUniqueOrThrow({
      where: { attributeId_code: { attributeId: finish.id, code: 'MAPLE' } },
    });
    expect(maple).toMatchObject({ label: 'MAPLE', position: 0, isActive: true, colorHex: null });

    const teak = await prisma.attributeValue.findUniqueOrThrow({
      where: { id: valueOf(finish, 'TEAK') },
    });
    expect(teak).toMatchObject({
      label: 'Golden teak',
      colorHex: '#AA7744',
      isActive: false,
      // An empty cell in a column the file carries clears the field...
      description: null,
      // ...and an empty position keeps the stored one.
      position: 3,
      version: 1,
    });
  });
});

describe('PRICE_ADJUSTMENT import', () => {
  const header = [
    'name',
    'scope',
    'adjustmentType',
    'basis',
    'priority',
    'isActive',
    'valueRupees',
    'valueBp',
    'productSku',
    'variantSku',
    'categorySlug',
    'attributeValueCode',
    'startsAt',
    'endsAt',
  ] as const;
  let target: Awaited<ReturnType<typeof product>>;
  let variantSku: string;
  let variantId: string;
  let home: Awaited<ReturnType<typeof category>>;
  let finish: Awaited<ReturnType<typeof attribute>>;

  beforeAll(async () => {
    target = await product('pr-target');
    variantSku = `IX-PR-V-${TAG}`;
    variantId = (
      await prisma.productVariant.create({ data: { productId: target.id, sku: variantSku } })
    ).id;
    home = await category('pr-home');
    finish = await attribute('IXP_FINISH', [{ code: `PAV${TAG}` }]);
    // Two attributes sharing one value code: the code alone cannot say which is meant.
    await attribute('IXP_AMB_ONE', [{ code: `AMB${TAG}` }]);
    await attribute('IXP_AMB_TWO', [{ code: `AMB${TAG}` }]);
  });

  it('refuses each invalid row on the column a staff member typed it in', async () => {
    const base = { scope: 'PRODUCT', adjustmentType: 'PERCENT', valueBp: '100', productSku: '' };
    const named = (n: number) => `IX refused ${n} ${tag}`;

    await expectRefusals(
      'PRICE_ADJUSTMENT',
      header,
      [
        { cells: { scope: 'GLOBAL' }, column: 'name', message: 'name is required' },
        { cells: { name: named(1) }, column: 'scope', message: 'scope is required' },
        {
          cells: { name: named(2), scope: 'GALAXY' },
          column: 'scope',
          message: '"GALAXY" is not one of GLOBAL',
        },
        {
          cells: { ...base, name: named(3), priority: 'high' },
          column: 'priority',
          message: '"high" is not a whole number from 0 to 10000',
        },
        {
          cells: { ...base, name: named(4), isActive: 'maybe' },
          column: 'isActive',
          message: '"maybe" is not a boolean',
        },
        {
          cells: { ...base, name: named(5), valueRupees: '1.234' },
          column: 'valueRupees',
          message: 'at most two decimal places',
        },
        {
          cells: { ...base, name: named(6), valueBp: '1.5' },
          column: 'valueBp',
          message: '"1.5" is not a whole number from -2147483648 to 2147483647',
        },
        {
          cells: { ...base, name: named(7), productSku: `NOPE-${TAG}` },
          column: 'productSku',
          message: `unknown or deleted "NOPE-${TAG}"`,
        },
        {
          cells: { ...base, name: named(8), scope: 'VARIANT', variantSku: `NOPE-${TAG}` },
          column: 'variantSku',
          message: `unknown or deleted "NOPE-${TAG}"`,
        },
        {
          cells: { ...base, name: named(9), scope: 'CATEGORY', categorySlug: `nope-${tag}` },
          column: 'categorySlug',
          message: `unknown or deleted "nope-${tag}"`,
        },
        {
          cells: {
            ...base,
            name: named(10),
            scope: 'ATTRIBUTE_VALUE',
            attributeValueCode: `NOPE${TAG}`,
          },
          column: 'attributeValueCode',
          message: `unknown attribute value "NOPE${TAG}"`,
        },
        {
          cells: {
            ...base,
            name: named(11),
            scope: 'ATTRIBUTE_VALUE',
            attributeValueCode: `AMB${TAG}`,
          },
          column: 'attributeValueCode',
          message: `"AMB${TAG}" names values of several attributes`,
        },
        {
          cells: { ...base, name: named(12) },
          column: 'scope',
          message: 'a PRODUCT rule needs productId',
        },
        {
          cells: { ...base, name: named(13), productSku: target.sku, valueBp: '' },
          column: 'valueRupees',
          message: 'valuePaise: Provide either valuePaise or valueBp',
        },
        {
          cells: {
            ...base,
            name: named(14),
            productSku: target.sku,
            startsAt: '2027-02-01',
            endsAt: '2027-01-01',
          },
          column: 'endsAt',
          message: 'endsAt: endsAt must be after startsAt',
        },
        {
          cells: { ...base, name: named(15), productSku: target.sku, adjustmentType: '' },
          column: 'adjustmentType',
          message: 'adjustmentType:',
        },
      ],
      [{ ...base, name: named(16), productSku: target.sku }],
    );
    expect(
      await prisma.priceAdjustment.count({ where: { name: { startsWith: 'IX refused' } } }),
    ).toBe(0);
  });

  it('creates rules for every target, reading a date as an IST day, and updates only what a file carries', async () => {
    const existing = await prisma.priceAdjustment.create({
      data: {
        name: `IX existing ${tag}`,
        scope: 'PRODUCT',
        adjustmentType: 'PERCENT',
        valueBp: 300,
        priority: 70,
        productId: target.id,
        startsAt: new Date('2027-03-01T00:00:00.000Z'),
      },
    });

    const created = await commit(
      'PRICE_ADJUSTMENT',
      csv(header, [
        {
          name: `IX product ${tag}`,
          scope: 'PRODUCT',
          adjustmentType: 'PERCENT',
          basis: 'BASE',
          priority: '50',
          isActive: 'true',
          valueBp: '500',
          productSku: target.sku,
          startsAt: '2027-01-01',
          endsAt: '2027-01-31',
        },
        {
          name: `IX variant ${tag}`,
          scope: 'VARIANT',
          adjustmentType: 'FIXED_AMOUNT',
          valueRupees: '1250.50',
          variantSku,
        },
        {
          name: `IX value ${tag}`,
          scope: 'ATTRIBUTE_VALUE',
          adjustmentType: 'PERCENT',
          basis: 'RUNNING_SUBTOTAL',
          valueBp: '250',
          attributeValueCode: `PAV${TAG}`,
        },
        {
          name: `IX category ${tag}`,
          scope: 'CATEGORY',
          adjustmentType: 'PERCENT',
          valueBp: '100',
          categorySlug: home.slug,
        },
      ]),
    );
    expect(created.status, JSON.stringify(created.errors)).toBe('COMPLETED');
    expect(created.successRows).toBe(4);

    const rule = (name: string) =>
      prisma.priceAdjustment.findFirstOrThrow({ where: { name: `${name} ${tag}` } });
    expect(await rule('IX product')).toMatchObject({
      productId: target.id,
      priority: 50,
      valueBp: 500,
      valuePaise: null,
      // A date-only cell is a whole IST day: from 00:00 IST to its last millisecond.
      startsAt: new Date('2026-12-31T18:30:00.000Z'),
      endsAt: new Date('2027-01-31T18:29:59.999Z'),
    });
    expect(await rule('IX variant')).toMatchObject({
      variantId,
      valuePaise: 1_250_50,
      valueBp: null,
      // What the row left empty takes the admin API's defaults.
      priority: 100,
      isActive: true,
      basis: 'BASE',
    });
    expect(await rule('IX value')).toMatchObject({
      attributeId: finish.id,
      attributeValueId: valueOf(finish, `PAV${TAG}`),
      basis: 'RUNNING_SUBTOTAL',
    });
    expect(await rule('IX category')).toMatchObject({ categoryId: home.id, productId: null });

    const updated = await commit('PRICE_ADJUSTMENT', [
      'name,scope,priority,valueBp',
      `IX existing ${tag},PRODUCT,10,450`,
    ]);
    expect(updated.status, JSON.stringify(updated.errors)).toBe('COMPLETED');
    expect(
      await prisma.priceAdjustment.findUniqueOrThrow({ where: { id: existing.id } }),
    ).toMatchObject({
      priority: 10,
      valueBp: 450,
      // Not in the file: kept.
      adjustmentType: 'PERCENT',
      productId: target.id,
      startsAt: new Date('2027-03-01T00:00:00.000Z'),
      version: existing.version + 1,
    });
    expect(await prisma.priceAdjustment.count({ where: { name: `IX existing ${tag}` } })).toBe(1);
  });

  it("names each rule's attribute beside its value, so the file it exports imports back cleanly", async () => {
    // Two attributes sharing a value code: the code alone cannot say which value a rule means.
    const one = await attribute('IXR_ONE', [{ code: `SHARED${TAG}` }]);
    const two = await attribute('IXR_TWO', [{ code: `SHARED${TAG}` }]);
    const shared = valueOf(two, `SHARED${TAG}`);
    expect(valueOf(one, `SHARED${TAG}`)).not.toBe(shared);
    const rule = await prisma.priceAdjustment.create({
      data: {
        name: `IX shared ${tag}`,
        scope: 'ATTRIBUTE_VALUE',
        adjustmentType: 'PERCENT',
        valueBp: 700,
        attributeId: two.id,
        attributeValueId: shared,
        isActive: false,
      },
    });

    const { header, records, text } = await exported('PRICE_ADJUSTMENT');
    // A new last column: the columns before it keep their places.
    expect(header.indexOf('attributeValueCode')).toBe(11);
    expect(header.at(-1)).toBe('attributeCode');
    expect(records.find((record) => record.name === `IX shared ${tag}`)).toMatchObject({
      scope: 'ATTRIBUTE_VALUE',
      attributeValueCode: `SHARED${TAG}`,
      attributeCode: two.code,
    });
    const named = records.filter((record) => record.attributeValueCode !== '');
    expect(named.length).toBeGreaterThan(1);
    expect(named.filter((record) => record.attributeCode === '')).toEqual([]);

    // The whole file, every rule in it, dry-runs clean...
    const dryRun = await importService.createJob(
      'PRICE_ADJUSTMENT',
      { buffer: Buffer.from(text), originalName: 'rules-round-trip.csv' },
      true,
      null,
    );
    expect(dryRun.errors).toEqual([]);
    expect(dryRun).toMatchObject({ status: 'VALIDATED', totalRows: records.length });
    await privateStorage.delete(keptImportFileKey(dryRun.id));

    // ...and the rule's row commits back onto the same value of the same attribute.
    const lines = text.replace('\uFEFF', '').split('\r\n');
    const committed = await commit('PRICE_ADJUSTMENT', [
      lines[0]!,
      lines.find((line) => line.startsWith(`IX shared ${tag},`))!,
    ]);
    expect(committed.status, JSON.stringify(committed.errors)).toBe('COMPLETED');
    expect(
      await prisma.priceAdjustment.findUniqueOrThrow({ where: { id: rule.id } }),
    ).toMatchObject({
      attributeId: two.id,
      attributeValueId: shared,
      valueBp: 700,
      isActive: false,
      version: rule.version + 1,
    });

    // Naming the attribute is how a shared code is told apart; a wrong one is refused on its column.
    const columns = [
      'name',
      'scope',
      'adjustmentType',
      'valueBp',
      'attributeValueCode',
      'attributeCode',
    ];
    const valueRule = { scope: 'ATTRIBUTE_VALUE', adjustmentType: 'PERCENT', valueBp: '100' };
    await expectRefusals(
      'PRICE_ADJUSTMENT',
      columns,
      [
        {
          cells: { ...valueRule, name: `IX r1 ${tag}`, attributeValueCode: `SHARED${TAG}` },
          column: 'attributeValueCode',
          message: `"SHARED${TAG}" names values of several attributes; name the attribute in attributeCode`,
        },
        {
          cells: {
            ...valueRule,
            name: `IX r2 ${tag}`,
            attributeValueCode: `SHARED${TAG}`,
            attributeCode: `NOPE_${TAG}`,
          },
          column: 'attributeCode',
          message: `unknown attribute "NOPE_${TAG}"`,
        },
        {
          cells: {
            ...valueRule,
            name: `IX r3 ${tag}`,
            attributeValueCode: `PAV${TAG}`,
            attributeCode: one.code,
          },
          column: 'attributeValueCode',
          message: `"PAV${TAG}" is not a value of ${one.code}`,
        },
      ],
      [
        {
          ...valueRule,
          name: `IX r4 ${tag}`,
          attributeValueCode: `SHARED${TAG}`,
          attributeCode: one.code,
        },
      ],
    );
  });

  it('refuses a row whose name several live rules of its scope share, and updates none of them', async () => {
    const left = await product('twin-left');
    const right = await product('twin-right');
    const twin = `IX twin ${tag}`;
    const rules = [];
    for (const [index, target] of [left, right].entries()) {
      rules.push(
        await prisma.priceAdjustment.create({
          data: {
            name: twin,
            scope: 'PRODUCT',
            adjustmentType: 'PERCENT',
            valueBp: 100 * (index + 1),
            productId: target.id,
            isActive: false,
          },
        }),
      );
    }
    const [first, second] = rules;
    const file = ['name,scope,valueBp,productSku', `${twin},PRODUCT,900,${left.sku}`];

    const refused = await commit('PRICE_ADJUSTMENT', file);
    expect(refused.status).toBe('FAILED');
    expect(refused.errors).toEqual([
      {
        row: 2,
        column: 'name',
        message: `Several PRODUCT rules are called "${twin}": give each its own name, then import the file again`,
      },
    ]);
    // Neither rule took the other's place.
    expect(
      await prisma.priceAdjustment.findMany({
        where: { id: { in: [first!.id, second!.id] } },
        select: { id: true, valueBp: true, productId: true, version: true },
        orderBy: { valueBp: 'asc' },
      }),
    ).toEqual([
      { id: first!.id, valueBp: 100, productId: left.id, version: 0 },
      { id: second!.id, valueBp: 200, productId: right.id, version: 0 },
    ]);

    // A deleted namesake does not count: the one live rule is updated.
    await prisma.priceAdjustment.update({
      where: { id: second!.id },
      data: { deletedAt: new Date() },
    });
    const updated = await commit('PRICE_ADJUSTMENT', file);
    expect(updated.status, JSON.stringify(updated.errors)).toBe('COMPLETED');
    expect(
      await prisma.priceAdjustment.findUniqueOrThrow({ where: { id: first!.id } }),
    ).toMatchObject({ valueBp: 900, productId: left.id, version: 1 });
  });
});

describe('INVENTORY import', () => {
  it('refuses a missing or unknown variant and a quantity outside the admin API limits', async () => {
    const holder = await product('inv-holder');
    const variant = await prisma.productVariant.create({
      data: { productId: holder.id, sku: `IX-INV-${TAG}` },
    });

    await expectRefusals(
      'INVENTORY',
      ['variantSku', 'stockQty'],
      [
        { cells: { stockQty: '5' }, column: 'variantSku', message: 'variantSku is required' },
        {
          cells: { variantSku: `NOPE-${TAG}`, stockQty: '5' },
          column: 'variantSku',
          message: `unknown variant "NOPE-${TAG}"`,
        },
        { cells: { variantSku: variant.sku }, column: 'stockQty', message: 'stockQty is required' },
        {
          cells: { variantSku: variant.sku, stockQty: '-3' },
          column: 'stockQty',
          message: '"-3" is not a whole number from 0 to 1000000',
        },
        {
          cells: { variantSku: variant.sku, stockQty: '2.5' },
          column: 'stockQty',
          message: '"2.5" is not a whole number from 0 to 1000000',
        },
      ],
      [{ variantSku: variant.sku, stockQty: '4' }],
    );
    expect(await prisma.inventoryLedger.count({ where: { variantId: variant.id } })).toBe(0);
  });

  it("moves a chunk's stock in the chunk's own transaction: a row rolled back with it moves nothing", async () => {
    const holder = await product('inv-chunk');
    const first = await prisma.productVariant.create({
      data: { productId: holder.id, sku: `IX-INV-A-${TAG}` },
    });
    const second = await prisma.productVariant.create({
      data: { productId: holder.id, sku: `IX-INV-B-${TAG}` },
    });
    const lines = ['variantSku,stockQty', `${first.sku},7`, `${second.sku},3`];
    const dryRun = await importService.createJob(
      'INVENTORY',
      fileOf('INVENTORY', lines),
      true,
      null,
    );
    expect(dryRun.status).toBe('VALIDATED');
    // The second variant goes before the file is committed.
    await prisma.productVariant.update({
      where: { id: second.id },
      data: { deletedAt: new Date() },
    });

    const committed = await importService.commit(dryRun.id, Buffer.from(lines.join('\n')));
    await settle();
    expect(committed.status).toBe('FAILED');
    expect(committed.errors).toEqual([
      { row: 2, column: null, message: 'Rolled back because another row in this chunk failed' },
      { row: 3, column: 'variantSku', message: `unknown variant "${second.sku}"` },
    ]);
    // What the job says is true: the first row's stock did not move, and no ledger row says so.
    const stored = await prisma.productVariant.findUniqueOrThrow({ where: { id: first.id } });
    expect(stored.stockQty).toBe(0);
    expect(await prisma.inventoryLedger.count({ where: { variantId: first.id } })).toBe(0);
  });

  it('refuses a stock figure below what is reserved, at the dry run and at the commit, on stockQty', async () => {
    const holder = await product('inv-reserved');
    const variant = await prisma.productVariant.create({
      data: { productId: holder.id, sku: `IX-INV-R-${TAG}` },
    });
    await inventoryService.adjust(variant.id, { absolute: 5, reason: 'INITIAL_STOCK' });
    await inventoryService.reserve(variant.id, 3);

    // As the admin API refuses it (STOCK_BELOW_RESERVED), the dry run does.
    await expectRefusals(
      'INVENTORY',
      ['variantSku', 'stockQty'],
      [
        {
          cells: { variantSku: variant.sku, stockQty: '2' },
          column: 'stockQty',
          message: '3 units are reserved; stock cannot drop below that',
        },
      ],
      [{ variantSku: variant.sku, stockQty: '3' }],
    );

    // Reserved again after the dry run: the commit refuses it on the same column, moving nothing.
    const lines = ['variantSku,stockQty', `${variant.sku},4`];
    const dryRun = await importService.createJob(
      'INVENTORY',
      fileOf('INVENTORY', lines),
      true,
      null,
    );
    expect(dryRun.status).toBe('VALIDATED');
    await inventoryService.reserve(variant.id, 2);
    const committed = await importService.commit(dryRun.id, Buffer.from(lines.join('\n')));
    expect(committed.errors).toEqual([
      {
        row: 2,
        column: 'stockQty',
        message: '5 units are reserved; stock cannot drop below that',
      },
    ]);
    const stored = await prisma.productVariant.findUniqueOrThrow({ where: { id: variant.id } });
    expect([stored.stockQty, stored.reservedQty]).toEqual([5, 5]);
  });
});

describe('a row the server fails to save', () => {
  const GENERIC =
    'This row could not be saved because of a server error. Try again; if it fails again, pass the job id to the technical team.';

  it('is reported to staff in plain words, and logged at error with the job and the row', async () => {
    const holder = await product('err-holder');
    const variant = await prisma.productVariant.create({
      data: { productId: holder.id, sku: `IX-ERR-${TAG}` },
    });
    // What Prisma says: the server's source path and code, words staff must never read.
    const failure = new Error(
      [
        'Invalid `tx.productVariant.update()` invocation in',
        'C:\\srv\\backend\\src\\modules\\catalog-admin\\inventory.service.ts:228:47',
        '→ 228 const variant = await tx.productVariant.update(',
        "Value out of range for the type: Out of range value for column 'stockQty' at row 1",
      ].join('\n'),
    );
    vi.spyOn(catalogOutbox, 'inventory').mockRejectedValueOnce(failure);
    const logged = vi.spyOn(logger, 'error');

    const job = await commit('INVENTORY', ['variantSku,stockQty', `${variant.sku},5`]);
    expect(job.status).toBe('FAILED');
    expect(job.errors).toEqual([{ row: 2, column: null, message: GENERIC }]);
    expect(JSON.stringify(await importService.get(job.id))).not.toMatch(
      /invocation|inventory\.service|\.ts:|Out of range/,
    );
    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({ err: failure, importJobId: job.id, entity: 'INVENTORY', row: 2 }),
      'an import row could not be saved',
    );
    expect(
      (await prisma.productVariant.findUniqueOrThrow({ where: { id: variant.id } })).stockQty,
    ).toBe(0);
  });

  it('marks every row of a chunk whose transaction failed after its rows, and logs it once', async () => {
    const first = await product('err-chunk-a');
    const second = await product('err-chunk-b');
    vi.spyOn(catalogOutbox, 'pricing').mockRejectedValueOnce(
      new Error('Deadlock found when trying to get lock; try restarting transaction'),
    );
    const logged = vi.spyOn(logger, 'error');

    const job = await commit('PRODUCT', [
      'sku,name',
      `${first.sku},IX Renamed A ${tag}`,
      `${second.sku},IX Renamed B ${tag}`,
    ]);
    expect(job.status).toBe('FAILED');
    // Neither row failed: the chunk's commit did, so neither is said to have failed for the other.
    expect(job.errors).toEqual([
      { row: 2, column: null, message: GENERIC },
      { row: 3, column: null, message: GENERIC },
    ]);
    const messages = logged.mock.calls.map((call) => call[1]);
    expect(messages.filter((message) => message === 'an import chunk could not be saved')).toEqual([
      'an import chunk could not be saved',
    ]);
    expect(messages).not.toContain('an import row could not be saved');
    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({ importJobId: job.id, entity: 'PRODUCT', rows: '2-3' }),
      'an import chunk could not be saved',
    );
    // The chunk rolled back: neither product was renamed.
    expect((await prisma.product.findUniqueOrThrow({ where: { id: first.id } })).name).toBe(
      first.name,
    );
    expect((await prisma.product.findUniqueOrThrow({ where: { id: second.id } })).name).toBe(
      second.name,
    );
  });
});

/* -------------------------------------------------------------- import jobs */

describe('import jobs', () => {
  const header = 'variantSku,stockQty';
  const dryRun = (rows: string[], name = 'inventory.csv') =>
    post('/admin/catalog/import/INVENTORY')
      .field('dryRun', 'true')
      .attach('files', Buffer.from([header, ...rows].join('\n')), name);

  it('lists jobs newest first, filtered by entity and status and paged, and reads one', async () => {
    const holder = await product('job-holder');
    const variant = await prisma.productVariant.create({
      data: { productId: holder.id, sku: `IX-JOB-${TAG}` },
    });
    const older = await dryRun([`NOPE-${TAG},1`]);
    const newer = await dryRun([`NOPE-${TAG},2`, `${variant.sku},3`]);
    const passed = await dryRun([`${variant.sku},3`]);
    expect([older.status, newer.status, passed.status]).toEqual([201, 201, 201]);
    expect(passed.body.data.status).toBe('VALIDATED');

    const list = (query: Record<string, string | number>) =>
      request(app)
        .get(`${API}/admin/catalog/import/jobs`)
        .query(query)
        .set('Cookie', manager.header);
    const filter = { entity: 'INVENTORY', status: 'FAILED_VALIDATION' };
    const total = await prisma.importJob.count({ where: filter });

    const first = await list({ ...filter, page: 1, limit: 1 });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.data.map((job: { id: string }) => job.id)).toEqual([newer.body.data.id]);
    expect(first.body.meta).toMatchObject({ page: 1, limit: 1, total, hasNext: true });
    expect(total).toBeGreaterThanOrEqual(2);

    const second = await list({ ...filter, page: 2, limit: 1 });
    expect(second.body.data.map((job: { id: string }) => job.id)).toEqual([older.body.data.id]);

    const everyInventoryJob = await list({ entity: 'INVENTORY', limit: 100 });
    const ids = everyInventoryJob.body.data.map((job: { id: string }) => job.id);
    expect(ids).toEqual(expect.arrayContaining([older.body.data.id, passed.body.data.id]));
    expect(
      (everyInventoryJob.body.data as { entity: string }[]).every(
        (job) => job.entity === 'INVENTORY',
      ),
    ).toBe(true);

    const one = await request(app)
      .get(`${API}/admin/catalog/import/jobs/${newer.body.data.id}`)
      .set('Cookie', manager.header);
    expect(one.status).toBe(200);
    expect(one.body.data).toMatchObject({
      id: newer.body.data.id,
      entity: 'INVENTORY',
      status: 'FAILED_VALIDATION',
      fileName: 'inventory.csv',
      dryRun: true,
      totalRows: 2,
      errorRows: 2,
      summary: { total: 2, success: 0, errors: 2 },
    });
    expect(one.body.data.errors).toEqual([
      expect.objectContaining({ row: 2, column: 'variantSku' }),
      { row: 3, column: null, message: 'Chunk rolled back' },
    ]);

    const missing = await request(app)
      .get(`${API}/admin/catalog/import/jobs/cnosuchimportjob000000000`)
      .set('Cookie', manager.header);
    expect(missing.status).toBe(404);

    await privateStorage.delete(keptImportFileKey(passed.body.data.id));
  });

  it('refuses to commit a job that failed validation, with its status', async () => {
    const refused = await dryRun([`NOPE-${TAG},1`]);
    expect(refused.body.data.status).toBe('FAILED_VALIDATION');

    const commitAttempt = await post(
      `/admin/catalog/import/jobs/${refused.body.data.id}/commit`,
    ).attach('files', Buffer.from([header, `NOPE-${TAG},1`].join('\n')), 'inventory.csv');
    expect(commitAttempt.status).toBe(409);
    expect(commitAttempt.body.error).toMatchObject({
      code: 'IMPORT_NOT_VALIDATED',
      details: { id: refused.body.data.id, status: 'FAILED_VALIDATION' },
    });
  });

  it('says the validated file is gone when the job runner comes to commit it, and leaves the import as it was', async () => {
    const slug = `ix-kept-gone-${tag}`;
    const lines = ['slug,name', `${slug},IX Kept Gone`];
    const job = await importService.createJob('CATEGORY', fileOf('CATEGORY', lines), true, null);
    expect(job.status).toBe('VALIDATED');
    await privateStorage.delete(keptImportFileKey(job.id));

    const noop = async () => {};
    await expect(
      importService.commitKept(job.id, {
        attempt: 1,
        keepAlive: noop,
        progress: noop,
        assertLease: noop,
      }),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'IMPORT_FILE_MISSING',
      details: { id: job.id },
    });
    expect((await prisma.importJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe(
      'VALIDATED',
    );
    expect(await prisma.category.count({ where: { slug } })).toBe(0);
  });

  it('still validates when the file cannot be kept, and a commit then needs the file attached again', async () => {
    const slug = `ix-unkept-${tag}`;
    const lines = ['slug,name', `${slug},IX Unkept`];
    vi.spyOn(privateStorage, 'put').mockRejectedValueOnce(new Error('disk full'));

    const job = await importService.createJob('CATEGORY', fileOf('CATEGORY', lines), true, null);
    expect(job.status).toBe('VALIDATED');
    expect(await privateStorage.exists(keptImportFileKey(job.id))).toBe(false);

    const queued = await post('/admin/jobs').send({
      kind: 'catalog.import.commit',
      options: { importJobId: job.id },
    });
    expect(queued.status).toBe(409);
    expect(queued.body.error.code).toBe('IMPORT_FILE_MISSING');

    const committed = await post(`/admin/catalog/import/jobs/${job.id}/commit`).attach(
      'files',
      Buffer.from(lines.join('\n')),
      'categories.csv',
    );
    expect(committed.status, JSON.stringify(committed.body)).toBe(200);
    expect(committed.body.data.status).toBe('COMPLETED');
    expect(await prisma.category.count({ where: { slug } })).toBe(1);
  });

  it('completes a commit whose kept file cannot be removed afterwards', async () => {
    const slug = `ix-unremoved-${tag}`;
    const lines = ['slug,name', `${slug},IX Unremoved`];
    const job = await importService.createJob('CATEGORY', fileOf('CATEGORY', lines), true, null);
    expect(job.status).toBe('VALIDATED');
    vi.spyOn(privateStorage, 'delete').mockRejectedValueOnce(new Error('file locked'));

    const committed = await importService.commit(job.id, Buffer.from(lines.join('\n')));
    await settle();
    expect(committed.status).toBe('COMPLETED');
    expect(await prisma.category.count({ where: { slug } })).toBe(1);
    // Left behind for the retention purge (A-114).
    expect(await privateStorage.exists(keptImportFileKey(job.id))).toBe(true);

    vi.restoreAllMocks();
    await privateStorage.delete(keptImportFileKey(job.id));
  });

  it('knows a kept import file by its key, and nothing else', () => {
    expect(keptImportJobIdOf(keptImportFileKey('cimportjob1'))).toBe('cimportjob1');
    for (const key of [
      'imports/nested/job.csv',
      'imports/.csv',
      'imports/job.txt',
      'exports/job.csv',
      'job.csv',
    ]) {
      expect(keptImportJobIdOf(key), key).toBeNull();
    }
  });
});

/* ------------------------------------------------------- a failing export */

describe('a failing export (A-150)', () => {
  const download = () =>
    request(app).get(`${API}/admin/catalog/export/PRODUCT`).set('Cookie', manager.header);

  const exportRows = () =>
    prisma.auditLog.count({ where: { action: 'EXPORT', entity: 'Catalog' } });

  const unavailable = () =>
    new Prisma.PrismaClientKnownRequestError("Can't reach database server", {
      code: 'P1001',
      clientVersion: 'test',
    });

  it('answers 503 with Retry-After, never a header-only file, when the database is unavailable', async () => {
    const before = await exportRows();
    const response = await patched(
      prisma.product,
      'findMany',
      () => () => Promise.reject(unavailable()),
      download,
    );

    expect(response.status).toBe(503);
    expect(response.headers['retry-after']).toBe('5');
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.headers['content-disposition']).toBeUndefined();
    expect(response.body.error.code).toBe('SERVICE_UNAVAILABLE');
    expect(await exportRows()).toBe(before);
  });

  it('answers 500 for any other failure before the first row', async () => {
    const response = await patched(
      prisma.product,
      'findMany',
      () => () => Promise.reject(new Error('the query broke')),
      download,
    );

    expect(response.status).toBe(500);
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.body.error.code).toBe('INTERNAL_SERVER_ERROR');
  });

  it('breaks the download when a later batch fails, and records no export', async () => {
    const before = await exportRows();
    const batch = env.EXPORT_BATCH_ROWS;
    (env as { EXPORT_BATCH_ROWS: number }).EXPORT_BATCH_ROWS = 2;
    let reads = 0;

    try {
      const outcome = await patched(
        prisma.product,
        'findMany',
        (original) => (args) => {
          reads += 1;
          return reads === 1 ? original(args) : Promise.reject(new Error('the connection dropped'));
        },
        () =>
          download().then(
            (response) => ({ whole: true, status: response.status, text: String(response.text) }),
            (error: Error) => ({ whole: false, status: 0, text: error.message }),
          ),
      );

      // G1: the first batch was written before the second read failed.
      expect(reads).toBe(2);
      // Never a clean 200 that looks like a whole (short) file: the connection is cut.
      expect(outcome, JSON.stringify(outcome).slice(0, 300)).toMatchObject({ whole: false });
      expect(await exportRows()).toBe(before);
    } finally {
      (env as { EXPORT_BATCH_ROWS: number }).EXPORT_BATCH_ROWS = batch;
    }
  });
});
