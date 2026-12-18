import sharp from 'sharp';
import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { BLOCK_REGISTRY } from '@shared/cms/blockRegistry';
import { variantCreateSchema } from '@shared/schemas/catalogAdmin';
import { splitRuleCreateSchema } from '@shared/schemas/order';
import { synonymCreateSchema } from '@shared/schemas/storefront';
import { istDateString } from '@shared/time';

import { createApp } from '../src/app';
import { env } from '../src/config/env';
import { prisma } from '../src/config/prisma';
import { cache, payment as paymentDriver } from '../src/container';
import { ProviderCallError, type MockPaymentDriver } from '../src/drivers/payment';
import type { MockShippingDriver } from '../src/drivers/shipping';
import { runInTransaction } from '../src/events/outbox';
import { cartCleanupJob } from '../src/jobs/definitions';
import { popularityRecomputeJob } from '../src/jobs/popularity.job';
import { paymentReconciliationJob } from '../src/jobs/reconciliation.job';
import { auditService, SYSTEM_ACTOR } from '../src/modules/auth/audit.service';
import { passwordService } from '../src/modules/auth/password.service';
import { tokenService } from '../src/modules/auth/token.service';
import { importService } from '../src/modules/catalog-admin/import-export/import.service';
import { productAdminService } from '../src/modules/catalog-admin/product.admin.service';
import { variantAdminService } from '../src/modules/catalog-admin/variant.admin.service';
import { cmsCacheService } from '../src/modules/cms/cmsCache.service';
import { providerGateway } from '../src/modules/fulfilment/providerGateway.service';
import { returnService } from '../src/modules/fulfilment/return.service';
import { shipmentService } from '../src/modules/fulfilment/shipment.service';
import { trackingService } from '../src/modules/fulfilment/tracking.service';
import { mediaService } from '../src/modules/media/media.service';
import { mediaFolderService } from '../src/modules/media/mediaFolder.service';
import { maskRecipient } from '../src/modules/notifications/maskRecipient';
import { orderStateMachine } from '../src/modules/orders/orderStateMachine';
import { paymentAdminService } from '../src/modules/payments/paymentAdmin.service';
import { refundService } from '../src/modules/payments/refund/refund.service';
import { searchAdminService } from '../src/modules/storefront/searchAdmin.service';
import { auditLogRepository } from '../src/repositories/auditLog.repository';
import { orderRepository } from '../src/repositories/order.repository';
import {
  pickupLocationRepository,
  shippingProviderRepository,
} from '../src/repositories/shipment.repository';
import { deviceLabelFrom } from '../src/utils/deviceLabel';

import { expectOk, superAdminClient, type AdminClient } from './helpers/adminClient';
import { placeAndPayOrder } from './helpers/paidOrder';
import { mountedRoutes } from './helpers/routes';
import { setStockForProduct } from './helpers/stock';

/**
 * A-128, UX-76 (BC-64), S1: every admin write commits with its audit row, in its own transaction,
 * and the row keeps the name of the record it is about, so a deleted record's History still reads.
 */

const TAG = Date.now().toString(36);

let as: AdminClient;
let sequence = 0;

/** A name no other case uses: `${prefix} ${TAG}-${n}`. */
function unique(prefix: string): string {
  sequence += 1;
  return `${prefix} ${TAG}-${sequence}`;
}

beforeAll(async () => {
  as = await superAdminClient(`audit-trail.${TAG}@clearwood.local`);
});

afterEach(() => {
  vi.restoreAllMocks();
});

interface AuditLogEntry {
  action: string;
  entity: string;
  entityId: string | null;
  entityLabel?: string | null;
  changes: { before: Record<string, unknown>; after: Record<string, unknown> } | null;
}

async function historyOf(entity: string, entityId: string): Promise<AuditLogEntry[]> {
  return expectOk(
    await as.get(
      `/audit-logs?entity=${entity}&entityId=${encodeURIComponent(entityId)}&sort=createdAt&order=asc&limit=100`,
    ),
  ) as AuditLogEntry[];
}

/* ------------------------------------------------------- the table of admin writes (A-128) */

/** A write's answer: the envelope's `data`. */
type Answer = Record<string, unknown>;

/**
 * One admin write route and the audit row it must commit with. `setup` makes what the write needs
 * (a record to edit or delete) for this case alone; `probe` reads, from the database, what the
 * write changes.
 */
interface WriteCase<C> {
  /** The route as the inventory names it: `PATCH /api/v1/admin/catalog/brands/{id}`. */
  route: string;
  setup: () => Promise<C>;
  send: (ctx: C) => request.Test;
  /** 200 unless said. */
  status?: number;
  /**
   * What the write answers while its audit row cannot be written: a 5xx unless said. A batch that
   * reports each item (a bulk action) answers 200 with the item failed, and changes nothing.
   */
  refusedStatus?: number;
  /**
   * Why the refusal is not tried for this write: a call the courier already acted on is journalled
   * and never sent again (BC-72), so the same write cannot follow it. Its row is still asserted.
   */
  skipRefusal?: string;
  probe: (ctx: C) => Promise<unknown>;
  row: {
    action: string;
    entity: string;
    /** The id the row names (read from the database when the answer does not carry it). */
    id: (ctx: C, data: Answer) => string | null | Promise<string | null>;
    /** The record's name the row keeps (UX-76). */
    label: (ctx: C, data: Answer) => string | null;
    /** An update's `changes` name these fields, before and after. */
    changed?: string[];
    /**
     * Who the row names, when not the signed-in super admin: a staff member acting on their own
     * session or password, or asking for a reset link.
     */
    actorId?: (ctx: C) => string;
  };
}

/** A case with its context type closed over, so one table holds every route. */
interface TableEntry {
  route: string;
  run: () => Promise<void>;
}

function writeCase<C>(spec: WriteCase<C>): TableEntry {
  return { route: spec.route, run: () => runWriteCase(spec) };
}

function bodyOf(response: request.Response): string {
  return JSON.stringify(response.body).slice(0, 600);
}

/**
 * S1, both ways round: with the audit table refusing, the write must not land (no change without
 * its row); once it is back, the same write lands with exactly its row, from its own request,
 * naming the staff member, the record and its name, and what changed.
 */
async function runWriteCase<C>(spec: WriteCase<C>): Promise<void> {
  const ctx = await spec.setup();
  const before = await spec.probe(ctx);

  if (!spec.skipRefusal) {
    const refusal = vi
      .spyOn(auditLogRepository, 'create')
      .mockRejectedValue(new Error('audit table offline'));
    const refused = await spec.send(ctx);
    refusal.mockRestore();

    if (spec.refusedStatus === undefined) {
      expect(refused.status, bodyOf(refused)).toBeGreaterThanOrEqual(500);
    } else {
      expect(refused.status, bodyOf(refused)).toBe(spec.refusedStatus);
    }
    expect(await spec.probe(ctx)).toEqual(before);
  }

  const answer = await spec.send(ctx);
  expect(answer.status, bodyOf(answer)).toBe(spec.status ?? 200);
  expect(await spec.probe(ctx)).not.toEqual(before);

  const data = (answer.body?.data ?? {}) as Answer;
  const requestId = answer.headers['x-request-id'] as string;
  const rows = await prisma.auditLog.findMany({ where: { requestId } });
  const id = await spec.row.id(ctx, data);
  const row = rows.find(
    (candidate) =>
      candidate.action === spec.row.action &&
      candidate.entity === spec.row.entity &&
      candidate.entityId === id,
  );

  expect(
    row,
    `no ${spec.row.action} ${spec.row.entity} ${id} row among ${JSON.stringify(rows)}`,
  ).toBeDefined();
  expect(row).toMatchObject({
    actorType: 'ADMIN_USER',
    actorId: spec.row.actorId ? spec.row.actorId(ctx) : as.id,
    realm: 'ADMIN',
    entityLabel: spec.row.label(ctx, data),
  });

  if (spec.row.changed) {
    const changes = JSON.parse(row!.changesJson ?? 'null') as AuditLogEntry['changes'];
    expect(changes, 'an update records what it changed').not.toBeNull();
    for (const field of spec.row.changed) {
      expect(changes!.before, field).toHaveProperty(field);
      expect(changes!.after, field).toHaveProperty(field);
    }
  }
}

/* ------------------------------------------------- UX-76: the record's name, kept on its row */

describe('an audit row keeps the name of the record it is about (UX-76, BC-64)', () => {
  it('answers the name it was written with, and null on a row written before names were kept', async () => {
    const entity = `Labelled${TAG}`;
    await prisma.auditLog.create({
      data: { actorType: 'SYSTEM', action: 'CREATE', entity, entityId: 'record-1' },
    });
    await runInTransaction((tx) =>
      auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity,
        entityId: 'record-1',
        entityLabel: 'Sheesham Bench',
        actor: SYSTEM_ACTOR,
      }),
    );

    const rows = await historyOf(entity, 'record-1');

    expect(rows.map((row) => [row.action, row.entityLabel]).sort()).toEqual([
      ['CREATE', null],
      ['UPDATE', 'Sheesham Bench'],
    ]);
  });

  it('clips a name longer than its column rather than losing the row (A-023)', async () => {
    const entity = `LongLabel${TAG}`;
    await runInTransaction((tx) =>
      auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity,
        entityId: 'record-1',
        entityLabel: 'Teak '.repeat(60),
        actor: SYSTEM_ACTOR,
      }),
    );

    const [row] = await historyOf(entity, 'record-1');
    expect(row!.entityLabel).toHaveLength(191);
    expect(row!.entityLabel!.startsWith('Teak Teak')).toBe(true);
  });
});

/* ------------------------------------------------------------ A-231: what a row may record */

describe('what an update records (A-231, A-128)', () => {
  it('keeps the fields that changed, never a secret, token, hash, password or code, nor the bookkeeping', () => {
    const changes = auditService.recordChanges(
      {
        name: 'Old name',
        passwordHash: 'h1',
        resetToken: 't1',
        otpCode: '111111',
        signingSecret: 's1',
        contentHash: 'c1',
        isActive: true,
        updatedAt: new Date('2026-12-01T00:00:00.000Z'),
        version: 3,
      },
      {
        name: 'New name',
        passwordHash: 'h2',
        resetToken: 't2',
        otpCode: '222222',
        signingSecret: 's2',
        contentHash: 'c2',
        isActive: true,
        updatedAt: new Date('2026-12-18T00:00:00.000Z'),
        version: 4,
      },
    );

    expect(changes).toEqual({ before: { name: 'Old name' }, after: { name: 'New name' } });
  });

  it('is null when nothing but the bookkeeping moved', () => {
    expect(
      auditService.recordChanges(
        { name: 'Same', version: 1, updatedAt: new Date(1) },
        { name: 'Same', version: 2, updatedAt: new Date(2) },
      ),
    ).toBeNull();
  });

  it("names a settings save's fields as its screen does, with their values as it shows them", async () => {
    expectOk(await as.put('/catalog/settings', { showOutOfStock: false, newArrivalDays: 30 }));

    const saved = await as.put('/catalog/settings', { showOutOfStock: true, newArrivalDays: 45 });
    expectOk(saved);

    const row = await prisma.auditLog.findFirstOrThrow({
      where: { requestId: saved.headers['x-request-id'] as string, entity: 'AppSetting' },
    });
    expect(JSON.parse(row.changesJson!)).toEqual({
      before: { showOutOfStock: false, newArrivalDays: 30 },
      after: { showOutOfStock: true, newArrivalDays: 45 },
    });
  });
});

/* ---------------------------------------------- S1: no row outlives a write that rolled back */

describe('a row written by a transaction that rolls back (S1)', () => {
  it('is rolled back with the write', async () => {
    const entity = `RolledBack${TAG}`;

    await expect(
      runInTransaction(async (tx) => {
        await auditService.recordActionIn(tx, {
          action: 'UPDATE',
          entity,
          entityId: 'record-1',
          entityLabel: 'Never committed',
          actor: SYSTEM_ACTOR,
        });
        throw new Error('the write failed after its row');
      }),
    ).rejects.toThrow('the write failed after its row');

    expect(await prisma.auditLog.count({ where: { entity } })).toBe(0);
  });
});

/* ------------------------------------------------------------ catalog: brands, tax classes */

const brandWrites: TableEntry[] = [
  writeCase({
    route: 'POST /api/v1/admin/catalog/brands',
    setup: async () => ({ name: unique('Audit Brand') }),
    send: ({ name }) => as.post('/catalog/brands', { name }),
    status: 201,
    probe: ({ name }) => prisma.brand.count({ where: { name } }),
    row: {
      action: 'CREATE',
      entity: 'Brand',
      id: (_ctx, data) => String(data.id),
      label: ({ name }) => name,
    },
  }),
  writeCase({
    route: 'PATCH /api/v1/admin/catalog/brands/{id}',
    setup: async () => {
      const name = unique('Audit Brand');
      const brand = await prisma.brand.create({ data: { name, slug: slugOf(name) } });
      return { id: brand.id, version: brand.version, renamed: `${name} renamed` };
    },
    send: ({ id, version, renamed }) =>
      as.patch(`/catalog/brands/${id}`, { name: renamed, version }),
    probe: ({ id }) => prisma.brand.findUniqueOrThrow({ where: { id }, select: { name: true } }),
    row: {
      action: 'UPDATE',
      entity: 'Brand',
      id: ({ id }) => id,
      label: ({ renamed }) => renamed,
      changed: ['name'],
    },
  }),
  writeCase({
    route: 'DELETE /api/v1/admin/catalog/brands/{id}',
    setup: async () => {
      const name = unique('Audit Brand');
      const brand = await prisma.brand.create({ data: { name, slug: slugOf(name) } });
      return { id: brand.id, name };
    },
    send: ({ id }) => as.delete(`/catalog/brands/${id}`),
    probe: ({ id }) =>
      prisma.brand.findUniqueOrThrow({ where: { id }, select: { deletedAt: true } }),
    row: { action: 'DELETE', entity: 'Brand', id: ({ id }) => id, label: ({ name }) => name },
  }),
];

/** A tax class code no other case uses (UPPER_SNAKE_CASE). */
function taxCode(): string {
  sequence += 1;
  return `AT_${TAG.toUpperCase()}_${sequence}`;
}

const taxClassWrites: TableEntry[] = [
  writeCase({
    route: 'POST /api/v1/admin/catalog/tax-classes',
    setup: async () => ({ code: taxCode(), name: unique('Audit GST') }),
    send: ({ code, name }) => as.post('/catalog/tax-classes', { code, name, rateBp: 1200 }),
    status: 201,
    probe: ({ code }) => prisma.taxClass.count({ where: { code } }),
    row: {
      action: 'CREATE',
      entity: 'TaxClass',
      id: (_ctx, data) => String(data.id),
      label: ({ name }) => name,
    },
  }),
  writeCase({
    route: 'PATCH /api/v1/admin/catalog/tax-classes/{id}',
    setup: async () => {
      const name = unique('Audit GST');
      const row = await prisma.taxClass.create({ data: { code: taxCode(), name, rateBp: 500 } });
      return { id: row.id, renamed: `${name} renamed` };
    },
    send: ({ id, renamed }) =>
      as.patch(`/catalog/tax-classes/${id}`, { name: renamed, rateBp: 1200 }),
    probe: ({ id }) =>
      prisma.taxClass.findUniqueOrThrow({ where: { id }, select: { name: true, rateBp: true } }),
    row: {
      action: 'UPDATE',
      entity: 'TaxClass',
      id: ({ id }) => id,
      label: ({ renamed }) => renamed,
      changed: ['name', 'rateBp'],
    },
  }),
  writeCase({
    route: 'DELETE /api/v1/admin/catalog/tax-classes/{id}',
    setup: async () => {
      const name = unique('Audit GST');
      const row = await prisma.taxClass.create({ data: { code: taxCode(), name, rateBp: 500 } });
      return { id: row.id, name };
    },
    send: ({ id }) => as.delete(`/catalog/tax-classes/${id}`),
    probe: ({ id }) =>
      prisma.taxClass.findUniqueOrThrow({ where: { id }, select: { deletedAt: true } }),
    row: { action: 'DELETE', entity: 'TaxClass', id: ({ id }) => id, label: ({ name }) => name },
  }),
];

function slugOf(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

/** A root category made straight in the database, for a case to edit, move or delete. */
async function rootCategory(prefix = 'Audit Category') {
  const name = unique(prefix);
  const slug = slugOf(name);
  return prisma.category.create({ data: { name, slug, path: slug } });
}

/* ---------------------------------------------------------------------- catalog: categories */

const categoryWrites: TableEntry[] = [
  writeCase({
    route: 'POST /api/v1/admin/catalog/categories',
    setup: async () => ({ name: unique('Audit Category') }),
    send: ({ name }) => as.post('/catalog/categories', { name }),
    status: 201,
    probe: ({ name }) => prisma.category.count({ where: { name } }),
    row: {
      action: 'CREATE',
      entity: 'Category',
      id: (_ctx, data) => String(data.id),
      label: ({ name }) => name,
    },
  }),
  writeCase({
    route: 'PATCH /api/v1/admin/catalog/categories/{id}',
    setup: async () => {
      const category = await rootCategory();
      return { id: category.id, version: category.version, renamed: `${category.name} renamed` };
    },
    send: ({ id, version, renamed }) =>
      as.patch(`/catalog/categories/${id}`, { name: renamed, isFeatured: true, version }),
    probe: ({ id }) =>
      prisma.category.findUniqueOrThrow({
        where: { id },
        select: { name: true, isFeatured: true },
      }),
    row: {
      action: 'UPDATE',
      entity: 'Category',
      id: ({ id }) => id,
      label: ({ renamed }) => renamed,
      changed: ['name', 'isFeatured'],
    },
  }),
  writeCase({
    route: 'POST /api/v1/admin/catalog/categories/{id}/move',
    setup: async () => {
      const parent = await rootCategory('Audit Parent');
      const category = await rootCategory();
      return { id: category.id, name: category.name, version: category.version, to: parent.id };
    },
    send: ({ id, version, to }) =>
      as.post(`/catalog/categories/${id}/move`, { parentId: to, version }),
    probe: ({ id }) =>
      prisma.category.findUniqueOrThrow({ where: { id }, select: { parentId: true, path: true } }),
    row: {
      action: 'UPDATE',
      entity: 'Category',
      id: ({ id }) => id,
      label: ({ name }) => name,
      changed: ['parentId', 'path'],
    },
  }),
  writeCase({
    route: 'POST /api/v1/admin/catalog/categories/reorder',
    setup: async () => {
      const category = await rootCategory();
      return { id: category.id, name: category.name };
    },
    send: ({ id }) => as.post('/catalog/categories/reorder', { items: [{ id, position: 7 }] }),
    probe: ({ id }) =>
      prisma.category.findUniqueOrThrow({ where: { id }, select: { position: true } }),
    row: {
      action: 'UPDATE',
      entity: 'Category',
      id: ({ id }) => id,
      label: ({ name }) => name,
      changed: ['position'],
    },
  }),
  writeCase({
    route: 'POST /api/v1/admin/catalog/categories/bulk',
    setup: async () => {
      const category = await rootCategory();
      return { id: category.id, name: category.name };
    },
    send: ({ id }) => as.post('/catalog/categories/bulk', { action: 'DEACTIVATE', ids: [id] }),
    probe: ({ id }) =>
      prisma.category.findUniqueOrThrow({ where: { id }, select: { isActive: true } }),
    row: {
      action: 'UPDATE',
      entity: 'Category',
      id: ({ id }) => id,
      label: ({ name }) => name,
      changed: ['isActive'],
    },
  }),
  writeCase({
    route: 'DELETE /api/v1/admin/catalog/categories/{id}',
    setup: async () => {
      const category = await rootCategory();
      return { id: category.id, name: category.name };
    },
    send: ({ id }) => as.delete(`/catalog/categories/${id}`),
    probe: ({ id }) =>
      prisma.category.findUniqueOrThrow({ where: { id }, select: { deletedAt: true } }),
    row: { action: 'DELETE', entity: 'Category', id: ({ id }) => id, label: ({ name }) => name },
  }),
  writeCase({
    route: 'POST /api/v1/admin/catalog/categories/{id}/restore',
    setup: async () => {
      const category = await rootCategory();
      await prisma.category.update({
        where: { id: category.id },
        data: { deletedAt: new Date(), isActive: false },
      });
      return { id: category.id, name: category.name };
    },
    send: ({ id }) => as.post(`/catalog/categories/${id}/restore`),
    probe: ({ id }) =>
      prisma.category.findUniqueOrThrow({ where: { id }, select: { deletedAt: true } }),
    row: { action: 'RESTORE', entity: 'Category', id: ({ id }) => id, label: ({ name }) => name },
  }),
  writeCase({
    route: 'POST /api/v1/admin/catalog/categories/{id}/products/reorder',
    setup: async () => {
      const category = await rootCategory();
      const product = await prisma.product.findFirstOrThrow({
        where: { deletedAt: null },
        select: { id: true },
      });
      await prisma.productCategory.create({
        data: { categoryId: category.id, productId: product.id, isPrimary: false, position: 0 },
      });
      return { id: category.id, name: category.name, productId: product.id };
    },
    send: ({ id, productId }) =>
      as.post(`/catalog/categories/${id}/products/reorder`, {
        items: [{ id: productId, position: 4 }],
      }),
    probe: ({ id, productId }) =>
      prisma.productCategory.findFirstOrThrow({
        where: { categoryId: id, productId },
        select: { position: true },
      }),
    row: { action: 'UPDATE', entity: 'Category', id: ({ id }) => id, label: ({ name }) => name },
  }),
];

/* ---------------------------------------------------------------------- catalog: attributes */

/** An UPPER_SNAKE_CASE code no other case uses. */
function upperCode(prefix: string): string {
  sequence += 1;
  return `${prefix}_${TAG.toUpperCase()}_${sequence}`;
}

async function attributeRow() {
  const name = unique('Audit Attribute');
  return prisma.attribute.create({
    data: { code: upperCode('AA'), name, inputType: 'SELECT' },
  });
}

const attributeWrites: TableEntry[] = [
  writeCase({
    route: 'POST /api/v1/admin/catalog/attribute-groups',
    setup: async () => ({ name: unique('Audit Group'), code: upperCode('AG') }),
    send: ({ name, code }) => as.post('/catalog/attribute-groups', { name, code }),
    status: 201,
    probe: ({ code }) => prisma.attributeGroup.count({ where: { code } }),
    row: {
      action: 'CREATE',
      entity: 'AttributeGroup',
      id: (_ctx, data) => String(data.id),
      label: ({ name }) => name,
    },
  }),
  writeCase({
    route: 'PATCH /api/v1/admin/catalog/attribute-groups/{id}',
    setup: async () => {
      const name = unique('Audit Group');
      const group = await prisma.attributeGroup.create({ data: { name, code: upperCode('AG') } });
      return { id: group.id, renamed: `${name} renamed` };
    },
    send: ({ id, renamed }) => as.patch(`/catalog/attribute-groups/${id}`, { name: renamed }),
    probe: ({ id }) =>
      prisma.attributeGroup.findUniqueOrThrow({ where: { id }, select: { name: true } }),
    row: {
      action: 'UPDATE',
      entity: 'AttributeGroup',
      id: ({ id }) => id,
      label: ({ renamed }) => renamed,
      changed: ['name'],
    },
  }),
  writeCase({
    route: 'DELETE /api/v1/admin/catalog/attribute-groups/{id}',
    setup: async () => {
      const name = unique('Audit Group');
      const group = await prisma.attributeGroup.create({ data: { name, code: upperCode('AG') } });
      return { id: group.id, name };
    },
    send: ({ id }) => as.delete(`/catalog/attribute-groups/${id}`),
    probe: ({ id }) => prisma.attributeGroup.count({ where: { id } }),
    row: {
      action: 'DELETE',
      entity: 'AttributeGroup',
      id: ({ id }) => id,
      label: ({ name }) => name,
    },
  }),
  writeCase({
    route: 'POST /api/v1/admin/catalog/attributes',
    setup: async () => ({ name: unique('Audit Attribute'), code: upperCode('AA') }),
    send: ({ name, code }) => as.post('/catalog/attributes', { name, code, inputType: 'SELECT' }),
    status: 201,
    probe: ({ code }) => prisma.attribute.count({ where: { code } }),
    row: {
      action: 'CREATE',
      entity: 'Attribute',
      id: (_ctx, data) => String(data.id),
      label: ({ name }) => name,
    },
  }),
  writeCase({
    route: 'PATCH /api/v1/admin/catalog/attributes/{id}',
    setup: async () => {
      const attribute = await attributeRow();
      return {
        id: attribute.id,
        version: attribute.version,
        renamed: `${attribute.name} renamed`,
      };
    },
    send: ({ id, version, renamed }) =>
      as.patch(`/catalog/attributes/${id}`, { name: renamed, isComparable: true, version }),
    probe: ({ id }) =>
      prisma.attribute.findUniqueOrThrow({
        where: { id },
        select: { name: true, isComparable: true },
      }),
    row: {
      action: 'UPDATE',
      entity: 'Attribute',
      id: ({ id }) => id,
      label: ({ renamed }) => renamed,
      changed: ['name', 'isComparable'],
    },
  }),
  writeCase({
    route: 'DELETE /api/v1/admin/catalog/attributes/{id}',
    setup: async () => {
      const attribute = await attributeRow();
      return { id: attribute.id, name: attribute.name };
    },
    send: ({ id }) => as.delete(`/catalog/attributes/${id}`),
    probe: ({ id }) =>
      prisma.attribute.findUniqueOrThrow({ where: { id }, select: { deletedAt: true } }),
    row: { action: 'DELETE', entity: 'Attribute', id: ({ id }) => id, label: ({ name }) => name },
  }),
  writeCase({
    route: 'POST /api/v1/admin/catalog/attributes/reorder',
    setup: async () => {
      const attribute = await attributeRow();
      return { id: attribute.id, name: attribute.name };
    },
    send: ({ id }) => as.post('/catalog/attributes/reorder', { items: [{ id, position: 9 }] }),
    probe: ({ id }) =>
      prisma.attribute.findUniqueOrThrow({ where: { id }, select: { position: true } }),
    row: {
      action: 'UPDATE',
      entity: 'Attribute',
      id: ({ id }) => id,
      label: ({ name }) => name,
      changed: ['position'],
    },
  }),
  writeCase({
    route: 'POST /api/v1/admin/catalog/attributes/{id}/values',
    setup: async () => {
      const attribute = await attributeRow();
      return { id: attribute.id, code: upperCode('AV'), label: unique('Audit Value') };
    },
    send: ({ id, code, label }) => as.post(`/catalog/attributes/${id}/values`, { code, label }),
    status: 201,
    probe: ({ id, code }) => prisma.attributeValue.count({ where: { attributeId: id, code } }),
    row: {
      action: 'CREATE',
      entity: 'AttributeValue',
      id: (_ctx, data) => String(data.id),
      label: ({ label }) => label,
    },
  }),
  writeCase({
    route: 'PATCH /api/v1/admin/catalog/attribute-values/{valueId}',
    setup: async () => {
      const attribute = await attributeRow();
      const label = unique('Audit Value');
      const value = await prisma.attributeValue.create({
        data: { attributeId: attribute.id, code: upperCode('AV'), label },
      });
      return { id: value.id, version: value.version, relabelled: `${label} renamed` };
    },
    send: ({ id, version, relabelled }) =>
      as.patch(`/catalog/attribute-values/${id}`, { label: relabelled, version }),
    probe: ({ id }) =>
      prisma.attributeValue.findUniqueOrThrow({ where: { id }, select: { label: true } }),
    row: {
      action: 'UPDATE',
      entity: 'AttributeValue',
      id: ({ id }) => id,
      label: ({ relabelled }) => relabelled,
      changed: ['label'],
    },
  }),
  writeCase({
    route: 'DELETE /api/v1/admin/catalog/attribute-values/{valueId}',
    setup: async () => {
      const attribute = await attributeRow();
      const label = unique('Audit Value');
      const value = await prisma.attributeValue.create({
        data: { attributeId: attribute.id, code: upperCode('AV'), label },
      });
      return { id: value.id, label };
    },
    send: ({ id }) => as.delete(`/catalog/attribute-values/${id}`),
    probe: ({ id }) =>
      prisma.attributeValue.findUniqueOrThrow({ where: { id }, select: { deletedAt: true } }),
    row: {
      action: 'DELETE',
      entity: 'AttributeValue',
      id: ({ id }) => id,
      label: ({ label }) => label,
    },
  }),
  writeCase({
    route: 'POST /api/v1/admin/catalog/categories/{id}/attributes',
    setup: async () => {
      const category = await rootCategory();
      const attribute = await attributeRow();
      return {
        categoryId: category.id,
        attributeId: attribute.id,
        label: `${attribute.name} in ${category.name}`,
      };
    },
    send: ({ categoryId, attributeId }) =>
      as.post(`/catalog/categories/${categoryId}/attributes`, { attributeId, isRequired: true }),
    status: 201,
    probe: ({ categoryId, attributeId }) =>
      prisma.categoryAttribute.count({ where: { categoryId, attributeId } }),
    row: {
      action: 'UPDATE',
      entity: 'CategoryAttribute',
      id: (_ctx, data) => String(data.id),
      label: ({ label }) => label,
    },
  }),
  writeCase({
    route: 'DELETE /api/v1/admin/catalog/categories/{id}/attributes/{attributeId}',
    setup: async () => {
      const category = await rootCategory();
      const attribute = await attributeRow();
      const link = await prisma.categoryAttribute.create({
        data: { categoryId: category.id, attributeId: attribute.id },
      });
      return {
        categoryId: category.id,
        attributeId: attribute.id,
        linkId: link.id,
        label: `${attribute.name} in ${category.name}`,
      };
    },
    send: ({ categoryId, attributeId }) =>
      as.delete(`/catalog/categories/${categoryId}/attributes/${attributeId}`),
    probe: ({ linkId }) => prisma.categoryAttribute.count({ where: { id: linkId } }),
    row: {
      action: 'DELETE',
      entity: 'CategoryAttribute',
      id: ({ linkId }) => linkId,
      label: ({ label }) => label,
    },
  }),
];

/* ------------------------------------------------------------------------ catalog: products */

/** A SKU no other case uses. */
function skuOf(prefix: string): string {
  sequence += 1;
  return `${prefix}-${TAG}-${sequence}`.toUpperCase();
}

/** A draft product made straight in the database, for a case to edit, file or delete. */
async function draftProduct() {
  const name = unique('Audit Product');
  return prisma.product.create({ data: { sku: skuOf('AP'), slug: slugOf(name), name } });
}

/** A draft copy of a live demo product (variants, media, category, tax class): publishable. */
async function publishableDraft() {
  const source = await prisma.product.findFirstOrThrow({
    where: {
      status: 'ACTIVE',
      deletedAt: null,
      media: { some: { role: 'PRIMARY' } },
    },
    orderBy: { sku: 'desc' },
  });
  const name = unique('Audit Copy');
  const copy = await productAdminService.duplicate(source.id, {
    name,
    sku: skuOf('AC'),
    includeVariants: true,
    includeMedia: true,
    includeRelations: false,
    includePriceAdjustments: false,
  });
  return { id: copy.id, name };
}

function productWrites(): TableEntry[] {
  const status = (id: string) =>
    prisma.product.findUniqueOrThrow({ where: { id }, select: { status: true } });

  return [
    writeCase({
      route: 'POST /api/v1/admin/catalog/products',
      setup: async () => ({ name: unique('Audit Product'), sku: skuOf('AP') }),
      send: ({ name, sku }) => as.post('/catalog/products', { name, sku }),
      status: 201,
      probe: ({ sku }) => prisma.product.count({ where: { sku } }),
      row: {
        action: 'CREATE',
        entity: 'Product',
        id: (_ctx, data) => String(data.id),
        label: ({ name }) => name,
      },
    }),
    writeCase({
      route: 'PATCH /api/v1/admin/catalog/products/{id}',
      setup: async () => {
        const product = await draftProduct();
        return { id: product.id, version: product.version, renamed: `${product.name} renamed` };
      },
      send: ({ id, version, renamed }) =>
        as.patch(`/catalog/products/${id}`, { name: renamed, basePricePaise: 1_250_00, version }),
      probe: ({ id }) =>
        prisma.product.findUniqueOrThrow({
          where: { id },
          select: { name: true, basePricePaise: true },
        }),
      row: {
        action: 'UPDATE',
        entity: 'Product',
        id: ({ id }) => id,
        label: ({ renamed }) => renamed,
        changed: ['name', 'basePricePaise'],
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/catalog/products/{id}/duplicate',
      setup: async () => {
        const product = await draftProduct();
        return { id: product.id, name: unique('Audit Copy'), sku: skuOf('AD') };
      },
      send: ({ id, name, sku }) => as.post(`/catalog/products/${id}/duplicate`, { name, sku }),
      status: 201,
      probe: ({ sku }) => prisma.product.count({ where: { sku } }),
      row: {
        action: 'CREATE',
        entity: 'Product',
        id: (_ctx, data) => String(data.id),
        label: ({ name }) => name,
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/catalog/products/{id}/publish',
      setup: publishableDraft,
      send: ({ id }) => as.post(`/catalog/products/${id}/publish`, {}),
      probe: ({ id }) => status(id),
      row: { action: 'PUBLISH', entity: 'Product', id: ({ id }) => id, label: ({ name }) => name },
    }),
    writeCase({
      route: 'POST /api/v1/admin/catalog/products/{id}/unpublish',
      setup: async () => {
        const copy = await publishableDraft();
        await productAdminService.publish(copy.id);
        return copy;
      },
      send: ({ id }) => as.post(`/catalog/products/${id}/unpublish`),
      probe: ({ id }) => status(id),
      row: {
        action: 'UNPUBLISH',
        entity: 'Product',
        id: ({ id }) => id,
        label: ({ name }) => name,
      },
    }),
    writeCase({
      route: 'PUT /api/v1/admin/catalog/products/{id}/categories',
      setup: async () => {
        const product = await draftProduct();
        const category = await rootCategory();
        return { id: product.id, name: product.name, categoryId: category.id };
      },
      send: ({ id, categoryId }) =>
        as.put(`/catalog/products/${id}/categories`, {
          primaryCategoryId: categoryId,
          categoryIds: [],
        }),
      probe: ({ id }) => prisma.productCategory.count({ where: { productId: id } }),
      row: {
        action: 'UPDATE',
        entity: 'Product',
        id: ({ id }) => id,
        label: ({ name }) => name,
        changed: ['primaryCategoryId', 'categoryIds'],
      },
    }),
    writeCase({
      route: 'PUT /api/v1/admin/catalog/products/{id}/attribute-values',
      setup: async () => {
        const product = await draftProduct();
        const attribute = await attributeRow();
        return { id: product.id, name: product.name, attributeId: attribute.id };
      },
      send: ({ id, attributeId }) =>
        as.put(`/catalog/products/${id}/attribute-values`, {
          values: [{ attributeId, valueText: 'Seasoned teak', position: 0 }],
        }),
      probe: ({ id }) => prisma.productAttributeValue.count({ where: { productId: id } }),
      row: {
        action: 'UPDATE',
        entity: 'Product',
        id: ({ id }) => id,
        label: ({ name }) => name,
        changed: ['specs'],
      },
    }),
    writeCase({
      route: 'PUT /api/v1/admin/catalog/products/{id}/relations',
      setup: async () => {
        const product = await draftProduct();
        const related = await draftProduct();
        return { id: product.id, name: product.name, relatedId: related.id };
      },
      send: ({ id, relatedId }) =>
        as.put(`/catalog/products/${id}/relations`, {
          relations: [{ relatedProductId: relatedId, type: 'UPSELL', position: 0 }],
        }),
      probe: ({ id }) => prisma.productRelation.count({ where: { productId: id } }),
      row: {
        action: 'UPDATE',
        entity: 'Product',
        id: ({ id }) => id,
        label: ({ name }) => name,
        changed: ['relations'],
      },
    }),
    writeCase({
      route: 'DELETE /api/v1/admin/catalog/products/{id}',
      setup: draftProduct,
      send: ({ id }) => as.delete(`/catalog/products/${id}`),
      probe: ({ id }) =>
        prisma.product.findUniqueOrThrow({ where: { id }, select: { deletedAt: true } }),
      row: { action: 'DELETE', entity: 'Product', id: ({ id }) => id, label: ({ name }) => name },
    }),
    writeCase({
      route: 'POST /api/v1/admin/catalog/products/{id}/restore',
      setup: async () => {
        const product = await draftProduct();
        await prisma.product.update({
          where: { id: product.id },
          data: {
            deletedAt: new Date(),
            status: 'ARCHIVED',
            slug: `deleted-${product.id}`,
            deletedSlug: product.slug,
          },
        });
        return product;
      },
      send: ({ id }) => as.post(`/catalog/products/${id}/restore`),
      probe: ({ id }) =>
        prisma.product.findUniqueOrThrow({ where: { id }, select: { deletedAt: true } }),
      row: { action: 'RESTORE', entity: 'Product', id: ({ id }) => id, label: ({ name }) => name },
    }),
    writeCase({
      route: 'POST /api/v1/admin/catalog/bulk',
      setup: async () => {
        const product = await draftProduct();
        const brand = await prisma.brand.create({
          data: { name: unique('Audit Brand'), slug: slugOf(unique('audit-brand')) },
        });
        return { id: product.id, name: product.name, brandId: brand.id };
      },
      send: ({ id, brandId }) =>
        as.post('/catalog/bulk', { action: 'SET_BRAND', ids: [id], brandId }),
      // Each product is tried on its own and reported: the one whose row failed is left as it was.
      refusedStatus: 200,
      probe: ({ id }) =>
        prisma.product.findUniqueOrThrow({ where: { id }, select: { brandId: true } }),
      row: {
        action: 'UPDATE',
        entity: 'Product',
        id: ({ id }) => id,
        label: ({ name }) => name,
        changed: ['brandId'],
      },
    }),
  ];
}

/* ---------------------------------------------------------------- catalog: variants, stock */

/** A variant of a fresh draft product, made through the service (a SYSTEM write). */
async function variantOf(productId?: string, extra: Record<string, unknown> = {}) {
  const product = productId ? { id: productId } : await draftProduct();
  const sku = skuOf('AV');
  const variant = await variantAdminService.create(
    product.id,
    variantCreateSchema.parse({ sku, ...extra }),
  );
  return { productId: product.id, variantId: variant.id, sku, version: variant.version };
}

function variantWrites(): TableEntry[] {
  const variantRow = (variantId: string) =>
    prisma.productVariant.findUniqueOrThrow({
      where: { id: variantId },
      select: {
        name: true,
        pricePaise: true,
        position: true,
        isDefault: true,
        deletedAt: true,
        stockQty: true,
      },
    });

  return [
    writeCase({
      route: 'POST /api/v1/admin/catalog/products/{id}/variants',
      setup: async () => ({ productId: (await draftProduct()).id, sku: skuOf('AV') }),
      send: ({ productId, sku }) =>
        as.post(`/catalog/products/${productId}/variants`, { sku, name: 'Audit variant' }),
      status: 201,
      probe: ({ sku }) => prisma.productVariant.count({ where: { sku } }),
      row: {
        action: 'CREATE',
        entity: 'ProductVariant',
        id: (_ctx, data) => String(data.id),
        label: ({ sku }) => sku,
      },
    }),
    writeCase({
      route: 'PATCH /api/v1/admin/catalog/products/{id}/variants/{variantId}',
      setup: () => variantOf(),
      send: ({ productId, variantId, version }) =>
        as.patch(`/catalog/products/${productId}/variants/${variantId}`, {
          name: 'Audit variant renamed',
          pricePaise: 99_900,
          version,
        }),
      probe: ({ variantId }) => variantRow(variantId),
      row: {
        action: 'UPDATE',
        entity: 'ProductVariant',
        id: ({ variantId }) => variantId,
        label: ({ sku }) => sku,
        changed: ['name', 'pricePaise'],
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/catalog/products/{id}/variants/{variantId}/set-default',
      setup: async () => {
        const first = await variantOf(undefined, { isDefault: true });
        return variantOf(first.productId);
      },
      send: ({ productId, variantId }) =>
        as.post(`/catalog/products/${productId}/variants/${variantId}/set-default`),
      probe: ({ variantId }) => variantRow(variantId),
      row: {
        action: 'UPDATE',
        entity: 'ProductVariant',
        id: ({ variantId }) => variantId,
        label: ({ sku }) => sku,
        changed: ['isDefault'],
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/catalog/products/{id}/variants/reorder',
      setup: () => variantOf(),
      send: ({ productId, variantId }) =>
        as.post(`/catalog/products/${productId}/variants/reorder`, {
          items: [{ id: variantId, position: 5 }],
        }),
      probe: ({ variantId }) => variantRow(variantId),
      row: {
        action: 'UPDATE',
        entity: 'ProductVariant',
        id: ({ variantId }) => variantId,
        label: ({ sku }) => sku,
        changed: ['position'],
      },
    }),
    writeCase({
      route: 'DELETE /api/v1/admin/catalog/products/{id}/variants/{variantId}',
      setup: () => variantOf(),
      send: ({ productId, variantId }) =>
        as.delete(`/catalog/products/${productId}/variants/${variantId}`),
      probe: ({ variantId }) => variantRow(variantId),
      row: {
        action: 'DELETE',
        entity: 'ProductVariant',
        id: ({ variantId }) => variantId,
        label: ({ sku }) => sku,
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/catalog/products/{id}/variants/matrix/generate',
      setup: async () => {
        const product = await draftProduct();
        const category = await rootCategory();
        await prisma.productCategory.create({
          data: {
            productId: product.id,
            categoryId: category.id,
            isPrimary: true,
            primaryMark: true,
          },
        });
        const attribute = await prisma.attribute.create({
          data: {
            code: upperCode('AM'),
            name: unique('Audit Finish'),
            inputType: 'SELECT',
            isVariantDefining: true,
          },
        });
        await prisma.categoryAttribute.create({
          data: { categoryId: category.id, attributeId: attribute.id, isVariantDefining: true },
        });
        const value = await prisma.attributeValue.create({
          data: { attributeId: attribute.id, code: upperCode('AF'), label: 'Walnut' },
        });
        return { productId: product.id, attributeId: attribute.id, valueId: value.id };
      },
      send: ({ productId, attributeId, valueId }) =>
        as.post(`/catalog/products/${productId}/variants/matrix/generate`, {
          attributeIds: [attributeId],
          selectedValueIdsByAttribute: { [attributeId]: [valueId] },
        }),
      status: 201,
      probe: ({ productId }) => prisma.productVariant.count({ where: { productId } }),
      row: {
        action: 'CREATE',
        entity: 'ProductVariant',
        id: async ({ productId }) =>
          (await prisma.productVariant.findFirstOrThrow({ where: { productId } })).id,
        label: (_ctx, data) =>
          (data.preview as { combinations: { sku: string }[] }).combinations[0]!.sku,
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/catalog/variants/{id}/inventory/adjust',
      setup: () => variantOf(),
      send: ({ variantId }) =>
        as.post(`/catalog/variants/${variantId}/inventory/adjust`, { delta: 5 }),
      probe: ({ variantId }) => variantRow(variantId),
      row: {
        action: 'UPDATE',
        entity: 'InventoryLedger',
        id: (_ctx, data) => String((data.entry as { id: string }).id),
        label: ({ sku }) => sku,
        changed: ['stockQty'],
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/catalog/inventory/bulk-adjust',
      setup: () => variantOf(),
      send: ({ variantId }) =>
        as.post('/catalog/inventory/bulk-adjust', { items: [{ variantId, delta: 3 }] }),
      // Each item is tried on its own and reported: the one whose row failed moved nothing.
      refusedStatus: 200,
      probe: ({ variantId }) => variantRow(variantId),
      row: {
        action: 'UPDATE',
        entity: 'InventoryLedger',
        id: async ({ variantId }) =>
          (
            await prisma.inventoryLedger.findFirstOrThrow({
              where: { variantId },
              orderBy: { createdAt: 'desc' },
            })
          ).id,
        label: ({ sku }) => sku,
        changed: ['stockQty'],
      },
    }),
  ];
}

/* --------------------------------------------------------------------- catalog: collections */

async function manualCollection() {
  const name = unique('Audit Collection');
  return prisma.collection.create({ data: { name, slug: slugOf(name), type: 'MANUAL' } });
}

function collectionWrites(): TableEntry[] {
  const collectionRow = (id: string) =>
    prisma.collection.findUniqueOrThrow({
      where: { id },
      select: { name: true, deletedAt: true, version: true },
    });

  return [
    writeCase({
      route: 'POST /api/v1/admin/catalog/collections',
      setup: async () => ({ name: unique('Audit Collection') }),
      send: ({ name }) => as.post('/catalog/collections', { name }),
      status: 201,
      probe: ({ name }) => prisma.collection.count({ where: { name } }),
      row: {
        action: 'CREATE',
        entity: 'Collection',
        id: (_ctx, data) => String(data.id),
        label: ({ name }) => name,
      },
    }),
    writeCase({
      route: 'PATCH /api/v1/admin/catalog/collections/{id}',
      setup: async () => {
        const collection = await manualCollection();
        return {
          id: collection.id,
          version: collection.version,
          renamed: `${collection.name} renamed`,
        };
      },
      send: ({ id, version, renamed }) =>
        as.patch(`/catalog/collections/${id}`, { name: renamed, version }),
      probe: ({ id }) => collectionRow(id),
      row: {
        action: 'UPDATE',
        entity: 'Collection',
        id: ({ id }) => id,
        label: ({ renamed }) => renamed,
        changed: ['name'],
      },
    }),
    writeCase({
      route: 'DELETE /api/v1/admin/catalog/collections/{id}',
      setup: manualCollection,
      send: ({ id }) => as.delete(`/catalog/collections/${id}`),
      probe: ({ id }) => collectionRow(id),
      row: {
        action: 'DELETE',
        entity: 'Collection',
        id: ({ id }) => id,
        label: ({ name }) => name,
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/catalog/collections/{id}/restore',
      setup: async () => {
        const collection = await manualCollection();
        await prisma.collection.update({
          where: { id: collection.id },
          data: { deletedAt: new Date(), isActive: false },
        });
        return collection;
      },
      send: ({ id }) => as.post(`/catalog/collections/${id}/restore`),
      probe: ({ id }) => collectionRow(id),
      row: {
        action: 'RESTORE',
        entity: 'Collection',
        id: ({ id }) => id,
        label: ({ name }) => name,
      },
    }),
    writeCase({
      route: 'PUT /api/v1/admin/catalog/collections/{id}/products',
      setup: async () => {
        const collection = await manualCollection();
        const product = await draftProduct();
        return { id: collection.id, name: collection.name, productId: product.id };
      },
      send: ({ id, productId }) =>
        as.put(`/catalog/collections/${id}/products`, { productIds: [productId] }),
      probe: ({ id }) => prisma.collectionProduct.count({ where: { collectionId: id } }),
      row: {
        action: 'UPDATE',
        entity: 'Collection',
        id: ({ id }) => id,
        label: ({ name }) => name,
        changed: ['productIds'],
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/catalog/collections/{id}/products/reorder',
      setup: async () => {
        const collection = await manualCollection();
        const product = await draftProduct();
        await prisma.collectionProduct.create({
          data: { collectionId: collection.id, productId: product.id, position: 0 },
        });
        return { id: collection.id, name: collection.name, productId: product.id };
      },
      send: ({ id, productId }) =>
        as.post(`/catalog/collections/${id}/products/reorder`, {
          items: [{ id: productId, position: 3 }],
        }),
      probe: ({ id, productId }) =>
        prisma.collectionProduct.findFirstOrThrow({
          where: { collectionId: id, productId },
          select: { position: true },
        }),
      row: {
        action: 'UPDATE',
        entity: 'Collection',
        id: ({ id }) => id,
        label: ({ name }) => name,
      },
    }),
  ];
}

/* --------------------------------------------------------------- catalog: price adjustments */

async function priceRule() {
  const product = await draftProduct();
  const name = unique('Audit Rule');
  return prisma.priceAdjustment.create({
    data: {
      name,
      scope: 'PRODUCT',
      adjustmentType: 'FIXED_AMOUNT',
      productId: product.id,
      valuePaise: 50_00,
    },
  });
}

function priceAdjustmentWrites(): TableEntry[] {
  const ruleRow = (id: string) =>
    prisma.priceAdjustment.findUniqueOrThrow({
      where: { id },
      select: { name: true, valuePaise: true, deletedAt: true },
    });

  return [
    writeCase({
      route: 'POST /api/v1/admin/catalog/price-adjustments',
      setup: async () => ({ name: unique('Audit Rule'), productId: (await draftProduct()).id }),
      send: ({ name, productId }) =>
        as.post('/catalog/price-adjustments', {
          name,
          scope: 'PRODUCT',
          adjustmentType: 'FIXED_AMOUNT',
          productId,
          valuePaise: 25_00,
        }),
      status: 201,
      probe: ({ name }) => prisma.priceAdjustment.count({ where: { name } }),
      row: {
        action: 'CREATE',
        entity: 'PriceAdjustment',
        id: (_ctx, data) => String(data.id),
        label: ({ name }) => name,
      },
    }),
    writeCase({
      route: 'PATCH /api/v1/admin/catalog/price-adjustments/{id}',
      setup: async () => {
        const rule = await priceRule();
        return { id: rule.id, version: rule.version, renamed: `${rule.name} renamed` };
      },
      send: ({ id, version, renamed }) =>
        as.patch(`/catalog/price-adjustments/${id}`, {
          name: renamed,
          valuePaise: 75_00,
          version,
        }),
      probe: ({ id }) => ruleRow(id),
      row: {
        action: 'UPDATE',
        entity: 'PriceAdjustment',
        id: ({ id }) => id,
        label: ({ renamed }) => renamed,
        changed: ['name', 'valuePaise'],
      },
    }),
    writeCase({
      route: 'DELETE /api/v1/admin/catalog/price-adjustments/{id}',
      setup: priceRule,
      send: ({ id }) => as.delete(`/catalog/price-adjustments/${id}`),
      probe: ({ id }) => ruleRow(id),
      row: {
        action: 'DELETE',
        entity: 'PriceAdjustment',
        id: ({ id }) => id,
        label: ({ name }) => name,
      },
    }),
  ];
}

/* ------------------------------------------------------------------------ catalog: imports */

const CATEGORY_CSV_HEADER =
  'slug,name,parentSlug,kind,position,isActive,showInMenu,shortDescription,seoTitle,seoDescription';

/** A one-category CSV whose category no other case makes, and the file's own name. */
function categoryCsv() {
  sequence += 1;
  const slug = `audit-import-${TAG}-${sequence}`;
  return {
    slug,
    fileName: `${slug}.csv`,
    buffer: Buffer.from(
      [CATEGORY_CSV_HEADER, `${slug},Audit Import,,STANDARD,0,true,true,,,`].join('\n'),
    ),
  };
}

function importWrites(): TableEntry[] {
  return [
    writeCase({
      route: 'POST /api/v1/admin/catalog/import/{entity}',
      setup: async () => categoryCsv(),
      send: ({ buffer, fileName }) =>
        as.upload('/catalog/import/CATEGORY', { buffer, name: fileName }, { dryRun: 'true' }),
      status: 201,
      probe: ({ fileName }) => prisma.importJob.count({ where: { fileName } }),
      row: {
        action: 'UPDATE',
        entity: 'ImportJob',
        id: (_ctx, data) => String(data.id),
        label: ({ fileName }) => fileName,
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/catalog/import/jobs/{id}/commit',
      setup: async () => {
        const file = categoryCsv();
        const job = await importService.createJob(
          'CATEGORY',
          { buffer: file.buffer, originalName: file.fileName },
          true,
          null,
        );
        return { ...file, jobId: job.id };
      },
      send: ({ jobId, buffer, fileName }) =>
        as.upload(`/catalog/import/jobs/${jobId}/commit`, { buffer, name: fileName }),
      probe: async ({ slug, jobId }) => ({
        categories: await prisma.category.count({ where: { slug } }),
        job: (await prisma.importJob.findUniqueOrThrow({ where: { id: jobId } })).status,
      }),
      row: {
        action: 'IMPORT',
        entity: 'ImportJob',
        id: ({ jobId }) => jobId,
        label: ({ fileName }) => fileName,
      },
    }),
  ];
}

/* ------------------------------------------------------------------------ catalog: settings */

/** The stored value of a setting, straight from the database. */
async function storedSetting(key: string): Promise<string | null> {
  return (await prisma.appSetting.findUnique({ where: { key } }))?.value ?? null;
}

const catalogSettingWrites: TableEntry[] = [
  writeCase({
    route: 'PUT /api/v1/admin/catalog/settings',
    setup: async () => ({
      showOutOfStock: (await storedSetting('catalog.show_out_of_stock')) !== 'true',
    }),
    send: ({ showOutOfStock }) => as.put('/catalog/settings', { showOutOfStock }),
    probe: () => storedSetting('catalog.show_out_of_stock'),
    row: {
      action: 'SETTING_CHANGED',
      entity: 'AppSetting',
      id: () => 'catalog',
      label: () => 'Catalog settings',
      changed: ['showOutOfStock'],
    },
  }),
];

/* ------------------------------------------------------- pricing: groups, lists, tier prices */

async function customerGroup() {
  return prisma.customerGroup.create({
    data: { code: upperCode('AGRP'), name: unique('Audit Group') },
  });
}

async function priceList() {
  return prisma.priceList.create({ data: { code: upperCode('APL'), name: unique('Audit List') } });
}

/** A demo customer, as a group's member. */
async function someCustomer(): Promise<string> {
  return (await prisma.customer.findFirstOrThrow({ where: { deletedAt: null } })).id;
}

function pricingGroupWrites(): TableEntry[] {
  const members = (groupId: string) => prisma.customerGroupMember.count({ where: { groupId } });

  return [
    writeCase({
      route: 'POST /api/v1/admin/pricing/customer-groups',
      setup: async () => ({ code: upperCode('AGRP'), name: unique('Audit Group') }),
      send: ({ code, name }) => as.post('/pricing/customer-groups', { code, name }),
      status: 201,
      probe: ({ code }) => prisma.customerGroup.count({ where: { code } }),
      row: {
        action: 'CREATE',
        entity: 'CustomerGroup',
        id: (_ctx, data) => String(data.id),
        label: ({ name }) => name,
      },
    }),
    writeCase({
      route: 'PATCH /api/v1/admin/pricing/customer-groups/{id}',
      setup: async () => {
        const group = await customerGroup();
        return { id: group.id, version: group.version, renamed: `${group.name} renamed` };
      },
      send: ({ id, version, renamed }) =>
        as.patch(`/pricing/customer-groups/${id}`, { name: renamed, discountBp: 500, version }),
      probe: ({ id }) =>
        prisma.customerGroup.findUniqueOrThrow({
          where: { id },
          select: { name: true, discountBp: true },
        }),
      row: {
        action: 'UPDATE',
        entity: 'CustomerGroup',
        id: ({ id }) => id,
        label: ({ renamed }) => renamed,
        changed: ['name', 'discountBp'],
      },
    }),
    writeCase({
      route: 'DELETE /api/v1/admin/pricing/customer-groups/{id}',
      setup: customerGroup,
      send: ({ id }) => as.delete(`/pricing/customer-groups/${id}`),
      probe: ({ id }) =>
        prisma.customerGroup.findUniqueOrThrow({ where: { id }, select: { deletedAt: true } }),
      row: {
        action: 'DELETE',
        entity: 'CustomerGroup',
        id: ({ id }) => id,
        label: ({ name }) => name,
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/pricing/customer-groups/{id}/members',
      setup: async () => {
        const group = await customerGroup();
        return { id: group.id, name: group.name, customerId: await someCustomer() };
      },
      send: ({ id, customerId }) =>
        as.post(`/pricing/customer-groups/${id}/members`, { customerIds: [customerId] }),
      probe: ({ id }) => members(id),
      row: {
        action: 'UPDATE',
        entity: 'CustomerGroup',
        id: ({ id }) => id,
        label: ({ name }) => name,
      },
    }),
    writeCase({
      route: 'DELETE /api/v1/admin/pricing/customer-groups/{id}/members',
      setup: async () => {
        const group = await customerGroup();
        const customerId = await someCustomer();
        await prisma.customerGroupMember.create({ data: { groupId: group.id, customerId } });
        return { id: group.id, name: group.name, customerId };
      },
      send: ({ id, customerId }) =>
        as.delete(`/pricing/customer-groups/${id}/members`).send({ customerIds: [customerId] }),
      probe: ({ id }) => members(id),
      row: {
        action: 'UPDATE',
        entity: 'CustomerGroup',
        id: ({ id }) => id,
        label: ({ name }) => name,
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/pricing/price-lists',
      setup: async () => ({ code: upperCode('APL'), name: unique('Audit List') }),
      send: ({ code, name }) => as.post('/pricing/price-lists', { code, name }),
      status: 201,
      probe: ({ code }) => prisma.priceList.count({ where: { code } }),
      row: {
        action: 'CREATE',
        entity: 'PriceList',
        id: (_ctx, data) => String(data.id),
        label: ({ name }) => name,
      },
    }),
    writeCase({
      route: 'PATCH /api/v1/admin/pricing/price-lists/{id}',
      setup: async () => {
        const list = await priceList();
        return { id: list.id, version: list.version, renamed: `${list.name} renamed` };
      },
      send: ({ id, version, renamed }) =>
        as.patch(`/pricing/price-lists/${id}`, { name: renamed, priority: 7, version }),
      probe: ({ id }) =>
        prisma.priceList.findUniqueOrThrow({
          where: { id },
          select: { name: true, priority: true },
        }),
      row: {
        action: 'UPDATE',
        entity: 'PriceList',
        id: ({ id }) => id,
        label: ({ renamed }) => renamed,
        changed: ['name', 'priority'],
      },
    }),
    writeCase({
      route: 'DELETE /api/v1/admin/pricing/price-lists/{id}',
      setup: priceList,
      send: ({ id }) => as.delete(`/pricing/price-lists/${id}`),
      probe: ({ id }) =>
        prisma.priceList.findUniqueOrThrow({ where: { id }, select: { deletedAt: true } }),
      row: { action: 'DELETE', entity: 'PriceList', id: ({ id }) => id, label: ({ name }) => name },
    }),
    writeCase({
      route: 'PUT /api/v1/admin/pricing/price-lists/{id}/items',
      setup: async () => {
        const list = await priceList();
        return { id: list.id, name: list.name, productId: (await draftProduct()).id };
      },
      send: ({ id, productId }) =>
        as.put(`/pricing/price-lists/${id}/items`, {
          items: [{ productId, minQty: 1, pricePaise: 4_999_00 }],
        }),
      probe: ({ id }) => prisma.priceListItem.count({ where: { priceListId: id } }),
      row: {
        action: 'UPDATE',
        entity: 'PriceList',
        id: ({ id }) => id,
        label: ({ name }) => name,
        changed: ['items'],
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/pricing/tier-prices',
      setup: async () => {
        const product = await draftProduct();
        return { productId: product.id, label: `${product.name}, from 5` };
      },
      send: ({ productId }) =>
        as.post('/pricing/tier-prices', { productId, minQty: 5, pricePaise: 3_999_00 }),
      status: 201,
      probe: ({ productId }) => prisma.tierPrice.count({ where: { productId } }),
      row: {
        action: 'CREATE',
        entity: 'TierPrice',
        id: (_ctx, data) => String(data.id),
        label: ({ label }) => label,
      },
    }),
    writeCase({
      route: 'PATCH /api/v1/admin/pricing/tier-prices/{id}',
      setup: async () => {
        const product = await draftProduct();
        const tier = await prisma.tierPrice.create({
          data: { productId: product.id, minQty: 3, pricePaise: 2_999_00 },
        });
        return { id: tier.id, version: tier.version, label: `${product.name}, from 3` };
      },
      send: ({ id, version }) =>
        as.patch(`/pricing/tier-prices/${id}`, { pricePaise: 2_499_00, version }),
      probe: ({ id }) =>
        prisma.tierPrice.findUniqueOrThrow({ where: { id }, select: { pricePaise: true } }),
      row: {
        action: 'UPDATE',
        entity: 'TierPrice',
        id: ({ id }) => id,
        label: ({ label }) => label,
        changed: ['pricePaise'],
      },
    }),
    writeCase({
      route: 'DELETE /api/v1/admin/pricing/tier-prices/{id}',
      setup: async () => {
        const product = await draftProduct();
        const tier = await prisma.tierPrice.create({
          data: { productId: product.id, minQty: 2, pricePaise: 1_999_00 },
        });
        return { id: tier.id, label: `${product.name}, from 2` };
      },
      send: ({ id }) => as.delete(`/pricing/tier-prices/${id}`),
      probe: ({ id }) =>
        prisma.tierPrice.findUniqueOrThrow({ where: { id }, select: { deletedAt: true } }),
      row: {
        action: 'DELETE',
        entity: 'TierPrice',
        id: ({ id }) => id,
        label: ({ label }) => label,
      },
    }),
  ];
}

/* ------------------------------------------------- pricing: coupons, rules and the settings */

async function coupon() {
  sequence += 1;
  const code = `AC${TAG.toUpperCase()}${sequence}`;
  return prisma.coupon.create({
    data: { code, name: unique('Audit Coupon'), type: 'PERCENT', valueBp: 500 },
  });
}

const RULE_CONDITIONS = {
  match: 'ALL',
  conditions: [{ field: 'qty', operator: 'GREATER_OR_EQUAL', value: 99 }],
};

async function discountRule() {
  return prisma.discountRule.create({
    data: {
      code: upperCode('ADR'),
      name: unique('Audit Rule'),
      scope: 'CART',
      isActive: false,
      conditionsJson: JSON.stringify(RULE_CONDITIONS),
      actionsJson: JSON.stringify([{ type: 'PERCENT', valueBp: 100 }]),
    },
  });
}

function pricingCouponWrites(): TableEntry[] {
  return [
    writeCase({
      route: 'POST /api/v1/admin/pricing/coupons',
      setup: async () => {
        sequence += 1;
        return { code: `AC${TAG.toUpperCase()}${sequence}`, name: unique('Audit Coupon') };
      },
      send: ({ code, name }) =>
        as.post('/pricing/coupons', { code, name, type: 'PERCENT', valueBp: 750 }),
      status: 201,
      probe: ({ code }) => prisma.coupon.count({ where: { code } }),
      row: {
        action: 'CREATE',
        entity: 'Coupon',
        id: (_ctx, data) => String(data.id),
        label: ({ code }) => code,
      },
    }),
    writeCase({
      route: 'PATCH /api/v1/admin/pricing/coupons/{id}',
      setup: async () => {
        const row = await coupon();
        return { id: row.id, code: row.code, version: row.version };
      },
      send: ({ id, version }) => as.patch(`/pricing/coupons/${id}`, { valueBp: 900, version }),
      probe: ({ id }) =>
        prisma.coupon.findUniqueOrThrow({ where: { id }, select: { valueBp: true } }),
      row: {
        action: 'UPDATE',
        entity: 'Coupon',
        id: ({ id }) => id,
        label: ({ code }) => code,
        changed: ['valueBp'],
      },
    }),
    writeCase({
      route: 'DELETE /api/v1/admin/pricing/coupons/{id}',
      setup: coupon,
      send: ({ id }) => as.delete(`/pricing/coupons/${id}`),
      probe: ({ id }) =>
        prisma.coupon.findUniqueOrThrow({ where: { id }, select: { deletedAt: true } }),
      row: { action: 'DELETE', entity: 'Coupon', id: ({ id }) => id, label: ({ code }) => code },
    }),
    writeCase({
      route: 'POST /api/v1/admin/pricing/coupons/bulk-generate',
      setup: async () => {
        sequence += 1;
        return { prefix: `AB${sequence}${TAG.toUpperCase()}`.slice(0, 12) };
      },
      send: ({ prefix }) =>
        as.post('/pricing/coupons/bulk-generate', {
          prefix,
          count: 2,
          template: { name: 'Audit batch', type: 'PERCENT', valueBp: 300 },
        }),
      status: 201,
      probe: ({ prefix }) => prisma.coupon.count({ where: { code: { startsWith: prefix } } }),
      row: {
        action: 'CREATE',
        entity: 'Coupon',
        id: async (_ctx, data) =>
          (
            await prisma.coupon.findUniqueOrThrow({
              where: { code: (data.codes as string[])[0]! },
            })
          ).id,
        label: (_ctx, data) => (data.codes as string[])[0]!,
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/pricing/discount-rules',
      setup: async () => ({ code: upperCode('ADR'), name: unique('Audit Rule') }),
      send: ({ code, name }) =>
        as.post('/pricing/discount-rules', {
          code,
          name,
          scope: 'CART',
          isActive: false,
          conditions: RULE_CONDITIONS,
          actions: [{ type: 'PERCENT', valueBp: 100 }],
        }),
      status: 201,
      probe: ({ code }) => prisma.discountRule.count({ where: { code } }),
      row: {
        action: 'CREATE',
        entity: 'DiscountRule',
        id: (_ctx, data) => String(data.id),
        label: ({ name }) => name,
      },
    }),
    writeCase({
      route: 'PATCH /api/v1/admin/pricing/discount-rules/{id}',
      setup: async () => {
        const rule = await discountRule();
        return { id: rule.id, version: rule.version, renamed: `${rule.name} renamed` };
      },
      send: ({ id, version, renamed }) =>
        as.patch(`/pricing/discount-rules/${id}`, { name: renamed, priority: 9, version }),
      probe: ({ id }) =>
        prisma.discountRule.findUniqueOrThrow({
          where: { id },
          select: { name: true, priority: true },
        }),
      row: {
        action: 'UPDATE',
        entity: 'DiscountRule',
        id: ({ id }) => id,
        label: ({ renamed }) => renamed,
        changed: ['name', 'priority'],
      },
    }),
    writeCase({
      route: 'DELETE /api/v1/admin/pricing/discount-rules/{id}',
      setup: discountRule,
      send: ({ id }) => as.delete(`/pricing/discount-rules/${id}`),
      probe: ({ id }) =>
        prisma.discountRule.findUniqueOrThrow({ where: { id }, select: { deletedAt: true } }),
      row: {
        action: 'DELETE',
        entity: 'DiscountRule',
        id: ({ id }) => id,
        label: ({ name }) => name,
      },
    }),
    writeCase({
      route: 'PUT /api/v1/admin/pricing/settings',
      setup: async () => ({
        showSavingsBadge: (await storedSetting('pricing.show_savings_badge')) !== 'true',
      }),
      send: ({ showSavingsBadge }) => as.put('/pricing/settings', { showSavingsBadge }),
      probe: () => storedSetting('pricing.show_savings_badge'),
      row: {
        action: 'SETTING_CHANGED',
        entity: 'PricingSettings',
        id: () => 'pricing',
        label: () => 'Pricing settings',
        changed: ['showSavingsBadge'],
      },
    }),
  ];
}

/* -------------------------------------------------------------------- pricing: delivery */

async function shippingZone() {
  return prisma.shippingZone.create({
    data: { code: upperCode('AZ'), name: unique('Audit Zone'), isActive: false },
  });
}

/** A pincode no other case maps (98xxxx). */
function pincode(): string {
  sequence += 1;
  return `98${String(sequence).padStart(4, '0')}`;
}

function shippingWrites(): TableEntry[] {
  const rateBody = (zoneId: string, name: string) => ({
    zoneId,
    method: 'STANDARD',
    name,
    conditionType: 'PRICE',
    basePaise: 49_900,
    isActive: false,
  });

  return [
    writeCase({
      route: 'POST /api/v1/admin/pricing/shipping-zones',
      setup: async () => ({ code: upperCode('AZ'), name: unique('Audit Zone') }),
      send: ({ code, name }) => as.post('/pricing/shipping-zones', { code, name, isActive: false }),
      status: 201,
      probe: ({ code }) => prisma.shippingZone.count({ where: { code } }),
      row: {
        action: 'CREATE',
        entity: 'ShippingZone',
        id: (_ctx, data) => String(data.id),
        label: ({ name }) => name,
      },
    }),
    writeCase({
      route: 'PATCH /api/v1/admin/pricing/shipping-zones/{id}',
      setup: async () => {
        const zone = await shippingZone();
        return { id: zone.id, version: zone.version, renamed: `${zone.name} renamed` };
      },
      send: ({ id, version, renamed }) =>
        as.patch(`/pricing/shipping-zones/${id}`, { name: renamed, version }),
      probe: ({ id }) =>
        prisma.shippingZone.findUniqueOrThrow({ where: { id }, select: { name: true } }),
      row: {
        action: 'UPDATE',
        entity: 'ShippingZone',
        id: ({ id }) => id,
        label: ({ renamed }) => renamed,
        changed: ['name'],
      },
    }),
    writeCase({
      route: 'DELETE /api/v1/admin/pricing/shipping-zones/{id}',
      setup: shippingZone,
      send: ({ id }) => as.delete(`/pricing/shipping-zones/${id}`),
      probe: ({ id }) =>
        prisma.shippingZone.findUniqueOrThrow({ where: { id }, select: { deletedAt: true } }),
      row: {
        action: 'DELETE',
        entity: 'ShippingZone',
        id: ({ id }) => id,
        label: ({ name }) => name,
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/pricing/shipping-rates',
      setup: async () => ({ zoneId: (await shippingZone()).id, name: unique('Audit Rate') }),
      send: ({ zoneId, name }) => as.post('/pricing/shipping-rates', rateBody(zoneId, name)),
      status: 201,
      probe: ({ zoneId }) => prisma.shippingRate.count({ where: { zoneId } }),
      row: {
        action: 'CREATE',
        entity: 'ShippingRate',
        id: (_ctx, data) => String(data.id),
        label: ({ name }) => name,
      },
    }),
    writeCase({
      route: 'PATCH /api/v1/admin/pricing/shipping-rates/{id}',
      setup: async () => {
        const zone = await shippingZone();
        const name = unique('Audit Rate');
        const rate = await prisma.shippingRate.create({ data: rateBody(zone.id, name) });
        return { id: rate.id, version: rate.version, name };
      },
      send: ({ id, version }) =>
        as.patch(`/pricing/shipping-rates/${id}`, { basePaise: 59_900, version }),
      probe: ({ id }) =>
        prisma.shippingRate.findUniqueOrThrow({ where: { id }, select: { basePaise: true } }),
      row: {
        action: 'UPDATE',
        entity: 'ShippingRate',
        id: ({ id }) => id,
        label: ({ name }) => name,
        changed: ['basePaise'],
      },
    }),
    writeCase({
      route: 'DELETE /api/v1/admin/pricing/shipping-rates/{id}',
      setup: async () => {
        const zone = await shippingZone();
        const name = unique('Audit Rate');
        const rate = await prisma.shippingRate.create({ data: rateBody(zone.id, name) });
        return { id: rate.id, name };
      },
      send: ({ id }) => as.delete(`/pricing/shipping-rates/${id}`),
      probe: ({ id }) =>
        prisma.shippingRate.findUniqueOrThrow({ where: { id }, select: { deletedAt: true } }),
      row: {
        action: 'DELETE',
        entity: 'ShippingRate',
        id: ({ id }) => id,
        label: ({ name }) => name,
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/pricing/shipping-pincodes',
      setup: async () => ({ zoneId: (await shippingZone()).id, pincode: pincode() }),
      send: ({ zoneId, pincode: code }) =>
        as.post('/pricing/shipping-pincodes', { zoneId, pincode: code }),
      status: 201,
      probe: ({ pincode: code }) => prisma.shippingPincode.count({ where: { pincode: code } }),
      row: {
        action: 'CREATE',
        entity: 'ShippingPincode',
        id: (_ctx, data) => String(data.id),
        label: ({ pincode: code }) => code,
      },
    }),
    writeCase({
      route: 'DELETE /api/v1/admin/pricing/shipping-pincodes/{id}',
      setup: async () => {
        const zone = await shippingZone();
        const row = await prisma.shippingPincode.create({
          data: { zoneId: zone.id, pincode: pincode() },
        });
        return { id: row.id, pincode: row.pincode };
      },
      send: ({ id }) => as.delete(`/pricing/shipping-pincodes/${id}`),
      probe: ({ id }) => prisma.shippingPincode.count({ where: { id } }),
      row: {
        action: 'DELETE',
        entity: 'ShippingPincode',
        id: ({ id }) => id,
        label: ({ pincode: code }) => code,
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/pricing/shipping-pincode-ranges',
      setup: async () => {
        const zone = await shippingZone();
        const from = pincode();
        return { zoneId: zone.id, from, label: `${from}-${from} (${zone.name})` };
      },
      send: ({ zoneId, from }) =>
        as.post('/pricing/shipping-pincode-ranges', { zoneId, fromPincode: from, toPincode: from }),
      status: 201,
      probe: ({ zoneId }) => prisma.shippingPincodeRange.count({ where: { zoneId } }),
      row: {
        action: 'CREATE',
        entity: 'ShippingPincodeRange',
        id: (_ctx, data) => String(data.id),
        label: ({ label }) => label,
      },
    }),
    writeCase({
      route: 'PATCH /api/v1/admin/pricing/shipping-pincode-ranges/{id}',
      setup: async () => {
        const zone = await shippingZone();
        const from = pincode();
        const to = pincode();
        const range = await prisma.shippingPincodeRange.create({
          data: { zoneId: zone.id, fromPincode: from, toPincode: from },
        });
        return { id: range.id, version: range.version, to, label: `${from}-${to} (${zone.name})` };
      },
      send: ({ id, version, to }) =>
        as.patch(`/pricing/shipping-pincode-ranges/${id}`, { toPincode: to, version }),
      probe: ({ id }) =>
        prisma.shippingPincodeRange.findUniqueOrThrow({
          where: { id },
          select: { toPincode: true },
        }),
      row: {
        action: 'UPDATE',
        entity: 'ShippingPincodeRange',
        id: ({ id }) => id,
        label: ({ label }) => label,
        changed: ['toPincode'],
      },
    }),
    writeCase({
      route: 'DELETE /api/v1/admin/pricing/shipping-pincode-ranges/{id}',
      setup: async () => {
        const zone = await shippingZone();
        const from = pincode();
        const range = await prisma.shippingPincodeRange.create({
          data: { zoneId: zone.id, fromPincode: from, toPincode: from },
        });
        return { id: range.id, label: `${from}-${from} (${zone.name})` };
      },
      send: ({ id }) => as.delete(`/pricing/shipping-pincode-ranges/${id}`),
      probe: ({ id }) => prisma.shippingPincodeRange.count({ where: { id } }),
      row: {
        action: 'DELETE',
        entity: 'ShippingPincodeRange',
        id: ({ id }) => id,
        label: ({ label }) => label,
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/pricing/shipping-zones/{id}/pincodes/import',
      setup: async () => {
        const zone = await shippingZone();
        return { id: zone.id, name: zone.name, pincode: pincode() };
      },
      send: ({ id, pincode: code }) =>
        as.post(`/pricing/shipping-zones/${id}/pincodes/import`, {
          csv: ['pincode,city', `${code},Audit Town`].join('\n'),
        }),
      probe: ({ id }) => prisma.shippingPincode.count({ where: { zoneId: id } }),
      row: {
        action: 'IMPORT',
        entity: 'ShippingPincode',
        id: ({ id }) => id,
        label: ({ name }) => name,
      },
    }),
  ];
}

/* ------------------------------------------------------------------------------------ media */

/** A PNG no other case uploads (its own size and colour, so its own checksum). */
async function pngImage(prefix = 'audit-image') {
  sequence += 1;
  const side = Math.max(env.MIN_PRODUCT_IMAGE_DIMENSION, 256);
  const buffer = await sharp({
    create: {
      width: side + sequence,
      height: side,
      channels: 3,
      background: { r: sequence % 256, g: 120, b: (sequence * 7) % 256 },
    },
  })
    .png()
    .toBuffer();
  return { buffer, name: `${prefix}-${TAG}-${sequence}.png` };
}

/** An asset made through the service (a seed's or a script's upload writes no audit row). */
async function uploadedMedia() {
  const image = await pngImage();
  const { media } = await mediaService.upload({
    buffer: image.buffer,
    originalName: image.name,
    declaredMimeType: 'image/png',
  });
  return { id: media.id, name: image.name };
}

function mediaWrites(): TableEntry[] {
  const mediaRow = (id: string) =>
    prisma.media.findUnique({
      where: { id },
      select: { altText: true, title: true, path: true, originalName: true, deletedAt: true },
    });

  return [
    writeCase({
      route: 'POST /api/v1/admin/media/upload',
      setup: () => pngImage(),
      send: ({ buffer, name }) => as.upload('/media/upload', { buffer, name }),
      status: 201,
      probe: ({ name }) => prisma.media.count({ where: { originalName: name } }),
      row: {
        action: 'CREATE',
        entity: 'Media',
        id: (_ctx, data) => String((data.uploaded as { media: { id: string } }[])[0]!.media.id),
        label: ({ name }) => name,
      },
    }),
    writeCase({
      route: 'PATCH /api/v1/admin/media/{id}',
      setup: uploadedMedia,
      send: ({ id }) => as.patch(`/media/${id}`, { altText: 'A teak bench', title: 'Teak bench' }),
      probe: ({ id }) => mediaRow(id),
      row: {
        action: 'UPDATE',
        entity: 'Media',
        id: ({ id }) => id,
        label: () => 'Teak bench',
        changed: ['altText', 'title'],
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/media/{id}/replace',
      setup: async () => ({ ...(await uploadedMedia()), next: await pngImage('audit-replaced') }),
      send: ({ id, next }) => as.upload(`/media/${id}/replace`, next),
      probe: ({ id }) => mediaRow(id),
      row: {
        action: 'UPDATE',
        entity: 'Media',
        id: ({ id }) => id,
        label: ({ next }) => next.name,
        changed: ['originalName'],
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/media/{id}/reprocess',
      setup: uploadedMedia,
      send: ({ id }) => as.post(`/media/${id}/reprocess`),
      probe: ({ id }) => mediaRow(id),
      row: { action: 'UPDATE', entity: 'Media', id: ({ id }) => id, label: ({ name }) => name },
    }),
    writeCase({
      route: 'DELETE /api/v1/admin/media/{id}',
      setup: uploadedMedia,
      send: ({ id }) => as.delete(`/media/${id}`),
      probe: ({ id }) => mediaRow(id),
      row: { action: 'DELETE', entity: 'Media', id: ({ id }) => id, label: ({ name }) => name },
    }),
    writeCase({
      route: 'POST /api/v1/admin/media/{id}/restore',
      setup: async () => {
        const media = await uploadedMedia();
        await prisma.media.update({ where: { id: media.id }, data: { deletedAt: new Date() } });
        return media;
      },
      send: ({ id }) => as.post(`/media/${id}/restore`),
      probe: ({ id }) => mediaRow(id),
      row: { action: 'RESTORE', entity: 'Media', id: ({ id }) => id, label: ({ name }) => name },
    }),
    writeCase({
      route: 'DELETE /api/v1/admin/media/{id}/permanent',
      setup: uploadedMedia,
      send: ({ id }) => as.delete(`/media/${id}/permanent`),
      probe: ({ id }) => mediaRow(id),
      row: { action: 'DELETE', entity: 'Media', id: ({ id }) => id, label: ({ name }) => name },
    }),
    writeCase({
      route: 'POST /api/v1/admin/media/bulk-delete',
      setup: uploadedMedia,
      send: ({ id }) => as.post('/media/bulk-delete', { ids: [id] }),
      probe: ({ id }) => mediaRow(id),
      row: { action: 'DELETE', entity: 'Media', id: ({ id }) => id, label: ({ name }) => name },
    }),
    writeCase({
      route: 'POST /api/v1/admin/media-folders',
      setup: async () => ({ name: unique('Audit Folder') }),
      send: ({ name }) => as.post('/media-folders', { name }),
      status: 201,
      probe: ({ name }) => prisma.mediaFolder.count({ where: { name } }),
      row: {
        action: 'CREATE',
        entity: 'MediaFolder',
        id: (_ctx, data) => String(data.id),
        label: ({ name }) => name,
      },
    }),
    writeCase({
      route: 'PATCH /api/v1/admin/media-folders/{id}',
      setup: async () => {
        const folder = await mediaFolderService.create({ name: unique('Audit Folder') });
        return { id: folder.id, renamed: `${folder.name} renamed` };
      },
      send: ({ id, renamed }) => as.patch(`/media-folders/${id}`, { name: renamed }),
      probe: ({ id }) =>
        prisma.mediaFolder.findUniqueOrThrow({ where: { id }, select: { name: true } }),
      row: {
        action: 'UPDATE',
        entity: 'MediaFolder',
        id: ({ id }) => id,
        label: ({ renamed }) => renamed,
        changed: ['name'],
      },
    }),
    writeCase({
      route: 'DELETE /api/v1/admin/media-folders/{id}',
      setup: () => mediaFolderService.create({ name: unique('Audit Folder') }),
      send: ({ id }) => as.delete(`/media-folders/${id}`),
      probe: ({ id }) =>
        prisma.mediaFolder.findUniqueOrThrow({ where: { id }, select: { deletedAt: true } }),
      row: {
        action: 'DELETE',
        entity: 'MediaFolder',
        id: ({ id }) => id,
        label: ({ name }) => name,
      },
    }),
  ];
}

/** A draft product with one gallery image on it. */
async function productWithImage() {
  const product = await draftProduct();
  const media = await uploadedMedia();
  const item = await prisma.productMedia.create({
    data: { productId: product.id, mediaId: media.id, role: 'GALLERY', position: 1 },
  });
  return { productId: product.id, name: product.name, itemId: item.id };
}

function galleryWrites(): TableEntry[] {
  const item = (id: string) =>
    prisma.productMedia.findUnique({ where: { id }, select: { altText: true, position: true } });

  return [
    writeCase({
      route: 'POST /api/v1/admin/products/{productId}/media',
      setup: async () => {
        const product = await draftProduct();
        return { productId: product.id, name: product.name, mediaId: (await uploadedMedia()).id };
      },
      send: ({ productId, mediaId }) =>
        as.post(`/products/${productId}/media`, { items: [{ mediaId, role: 'GALLERY' }] }),
      status: 201,
      probe: ({ productId }) => prisma.productMedia.count({ where: { productId } }),
      row: {
        action: 'UPDATE',
        entity: 'Product',
        id: ({ productId }) => productId,
        label: ({ name }) => name,
      },
    }),
    writeCase({
      route: 'PATCH /api/v1/admin/products/{productId}/media/{id}',
      setup: productWithImage,
      send: ({ productId, itemId }) =>
        as.patch(`/products/${productId}/media/${itemId}`, { altText: 'Grain close-up' }),
      probe: ({ itemId }) => item(itemId),
      row: {
        action: 'UPDATE',
        entity: 'Product',
        id: ({ productId }) => productId,
        label: ({ name }) => name,
        changed: ['altText'],
      },
    }),
    writeCase({
      route: 'PATCH /api/v1/admin/products/{productId}/media/reorder',
      setup: productWithImage,
      send: ({ productId, itemId }) =>
        as.patch(`/products/${productId}/media/reorder`, {
          items: [{ id: itemId, position: 6 }],
        }),
      probe: ({ itemId }) => item(itemId),
      row: {
        action: 'UPDATE',
        entity: 'Product',
        id: ({ productId }) => productId,
        label: ({ name }) => name,
      },
    }),
    writeCase({
      route: 'DELETE /api/v1/admin/products/{productId}/media/{id}',
      setup: productWithImage,
      send: ({ productId, itemId }) => as.delete(`/products/${productId}/media/${itemId}`),
      probe: ({ itemId }) => item(itemId),
      row: {
        action: 'UPDATE',
        entity: 'Product',
        id: ({ productId }) => productId,
        label: ({ name }) => name,
      },
    }),
  ];
}

/* --------------------------------------------- payments: split accounts, rules, settings, events */

function accountKey(): string {
  sequence += 1;
  return `AUDIT_${TAG.toUpperCase()}_${sequence}`;
}

/** A payout account made through the service (a SYSTEM write). */
async function splitAccount() {
  const key = accountKey();
  return paymentAdminService.createAccount({
    key,
    name: unique('Audit Workshop'),
    providerAccountId: `acc_${key.toLowerCase()}`,
    isActive: true,
    isPrimary: false,
  });
}

function ruleCode(): string {
  sequence += 1;
  return `audit-rule-${TAG}-${sequence}`;
}

/** An inactive split rule paying the seeded partner, made through the service. */
async function splitRule() {
  return paymentAdminService.createRule(
    splitRuleCreateSchema.parse({
      code: ruleCode(),
      name: unique('Audit Split'),
      mode: 'FIXED',
      valuePaise: 10_000,
      recipientKey: 'PARTNER_A',
      priority: 90,
      isActive: false,
    }),
  );
}

/** A Razorpay event stored FAILED, of a type nothing handles: a replay ends it IGNORED. */
async function failedWebhookEvent() {
  sequence += 1;
  const event = await prisma.webhookEvent.create({
    data: {
      provider: 'RAZORPAY',
      providerEventId: `evt_audit_${TAG}_${sequence}`,
      eventType: 'audit.unhandled',
      signatureValid: true,
      status: 'FAILED',
      attempts: 1,
      payloadJson: '{}',
      errorMessage: 'audit fixture',
    },
  });
  return { id: event.id, label: `${event.eventType} ${event.providerEventId}` };
}

function paymentWrites(): TableEntry[] {
  return [
    writeCase({
      route: 'POST /api/v1/admin/payments/split-accounts',
      setup: async () => ({ key: accountKey(), name: unique('Audit Workshop') }),
      send: ({ key, name }) =>
        as.post('/payments/split-accounts', {
          key,
          name,
          providerAccountId: `acc_${key.toLowerCase()}`,
        }),
      status: 201,
      probe: ({ key }) => prisma.splitAccount.count({ where: { key } }),
      row: {
        action: 'CREATE',
        entity: 'SplitAccount',
        id: (_ctx, data) => String(data.id),
        label: ({ name }) => name,
      },
    }),
    writeCase({
      route: 'PATCH /api/v1/admin/payments/split-accounts/{id}',
      setup: async () => {
        const account = await splitAccount();
        return { ...account, renamed: `${account.name} Atelier` };
      },
      send: ({ id, renamed, version }) =>
        as.patch(`/payments/split-accounts/${id}`, {
          name: renamed,
          notes: 'Pays the polishing shop',
          version,
        }),
      probe: ({ id }) =>
        prisma.splitAccount.findUniqueOrThrow({
          where: { id },
          select: { name: true, notes: true, version: true },
        }),
      row: {
        action: 'UPDATE',
        entity: 'SplitAccount',
        id: ({ id }) => id,
        label: ({ renamed }) => renamed,
        changed: ['name', 'notes'],
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/payments/split-rules',
      setup: async () => ({ code: ruleCode(), name: unique('Audit Split') }),
      send: ({ code, name }) =>
        as.post('/payments/split-rules', {
          code,
          name,
          mode: 'FIXED',
          valuePaise: 10_000,
          recipientKey: 'PARTNER_A',
          priority: 90,
          isActive: false,
        }),
      status: 201,
      probe: ({ code }) => prisma.splitRule.count({ where: { code } }),
      row: {
        action: 'CREATE',
        entity: 'SplitRule',
        id: (_ctx, data) => String(data.id),
        label: ({ name }) => name,
      },
    }),
    writeCase({
      route: 'PATCH /api/v1/admin/payments/split-rules/{id}',
      setup: async () => {
        const rule = await splitRule();
        return { ...rule, renamed: `${rule.name} (revised)` };
      },
      send: ({ id, renamed, version }) =>
        as.patch(`/payments/split-rules/${id}`, { name: renamed, valuePaise: 12_500, version }),
      probe: ({ id }) =>
        prisma.splitRule.findUniqueOrThrow({
          where: { id },
          select: { name: true, valuePaise: true, version: true },
        }),
      row: {
        action: 'UPDATE',
        entity: 'SplitRule',
        id: ({ id }) => id,
        label: ({ renamed }) => renamed,
        changed: ['name', 'valuePaise'],
      },
    }),
    writeCase({
      route: 'DELETE /api/v1/admin/payments/split-rules/{id}',
      setup: () => splitRule(),
      send: ({ id }) => as.delete(`/payments/split-rules/${id}`),
      probe: ({ id }) => prisma.splitRule.count({ where: { id } }),
      row: {
        action: 'DELETE',
        entity: 'SplitRule',
        id: ({ id }) => id,
        label: ({ name }) => name,
      },
    }),
    writeCase({
      route: 'PUT /api/v1/admin/payments/settings',
      setup: async () => {
        const { holdMinutes } = await paymentAdminService.readSettings();
        return { holdMinutes: holdMinutes >= 1440 ? holdMinutes - 1 : holdMinutes + 1 };
      },
      send: ({ holdMinutes }) => as.put('/payments/settings', { holdMinutes }),
      probe: () => storedSetting('payment.hold_minutes'),
      row: {
        action: 'UPDATE',
        entity: 'AppSetting',
        id: () => 'payment',
        label: () => 'Payment settings',
        changed: ['holdMinutes'],
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/webhooks/{id}/replay',
      setup: () => failedWebhookEvent(),
      send: ({ id }) => as.post(`/webhooks/${id}/replay`),
      probe: ({ id }) =>
        prisma.webhookEvent.findUniqueOrThrow({
          where: { id },
          select: { status: true, attempts: true },
        }),
      row: {
        action: 'UPDATE',
        entity: 'WebhookEvent',
        id: ({ id }) => id,
        label: ({ label }) => label,
        changed: ['status', 'attempts'],
      },
    }),
  ];
}

/* ------------------------------------------- money actions that reach Razorpay (audit.attempt) */

const mock = paymentDriver as MockPaymentDriver;
const ORDER_SLUG = 'nilgiri-rocking-chair';
let stocked = false;

/** A paid order: cart to captured payment, the way a shopper gets there. */
async function paidOrder() {
  if (!stocked) {
    await setStockForProduct(ORDER_SLUG, 400);
    stocked = true;
  }
  return placeAndPayOrder({ qty: 2, slug: ORDER_SLUG });
}

/** One unit of a paid order refunded: raised and approved by staff. */
async function approvedRefund() {
  const order = await paidOrder();
  const raised = expectOk(
    await as.post(`/orders/${encodeURIComponent(order.orderNumber)}/refunds`, {
      lines: [{ orderItemId: order.itemId, qty: 1 }],
      reason: 'CUSTOMER_REQUEST',
    }),
    201,
  ) as { id: string; refundNumber: string };
  expectOk(await as.post(`/refunds/${raised.id}/approve`, {}));
  return { order, id: raised.id, refundNumber: raised.refundNumber };
}

function attemptWrites(): TableEntry[] {
  return [
    writeCase({
      route: 'POST /api/v1/admin/refunds/{id}/execute',
      setup: () => approvedRefund(),
      send: ({ id }) => as.post(`/refunds/${id}/execute`, {}),
      probe: ({ id }) =>
        prisma.refund.findUniqueOrThrow({ where: { id }, select: { status: true } }),
      row: {
        action: 'UPDATE',
        entity: 'Refund',
        id: ({ id }) => id,
        label: ({ refundNumber }) => refundNumber,
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/orders/{id}/retry-transfers',
      setup: async () => {
        const order = await paidOrder();
        const payment = await prisma.payment.findFirstOrThrow({
          where: { orderId: order.orderId, status: 'CAPTURED' },
        });
        const account = await splitAccount();
        const leg = await prisma.paymentTransfer.create({
          data: {
            paymentId: payment.id,
            splitAccountId: account.id,
            providerRecipientId: account.providerAccountId,
            amountPaise: 10_000,
            status: 'FAILED',
            failedAt: new Date(),
            errorDescription: 'audit fixture',
          },
        });
        return { orderId: order.orderId, orderNumber: order.orderNumber, legId: leg.id };
      },
      send: ({ orderId }) => as.post(`/orders/${orderId}/retry-transfers`),
      probe: ({ legId }) =>
        prisma.paymentTransfer.findUniqueOrThrow({
          where: { id: legId },
          select: { status: true, attempt: true },
        }),
      row: {
        action: 'UPDATE',
        entity: 'PaymentTransfer',
        id: ({ orderId }) => orderId,
        label: ({ orderNumber }) => orderNumber,
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/reversals/{id}/retry',
      setup: async () => {
        const refund = await approvedRefund();
        const refusal = vi.spyOn(mock, 'reverseTransfer').mockRejectedValue(
          new ProviderCallError('TERMINAL', 'The linked account balance is too low', {
            status: 400,
          }),
        );
        const executed = await as.post(`/refunds/${refund.id}/execute`, {});
        refusal.mockRestore();
        expect(executed.status, bodyOf(executed)).toBe(200);
        const reversal = await prisma.transferReversal.findFirstOrThrow({
          where: { refundId: refund.id, status: 'FAILED' },
        });
        return { id: reversal.id, refundNumber: refund.refundNumber };
      },
      send: ({ id }) => as.post(`/reversals/${id}/retry`),
      probe: ({ id }) =>
        prisma.transferReversal.findUniqueOrThrow({ where: { id }, select: { status: true } }),
      row: {
        action: 'UPDATE',
        entity: 'TransferReversal',
        id: ({ id }) => id,
        label: ({ refundNumber }) => refundNumber,
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/orders/reconcile',
      setup: async () => ({}),
      send: () => as.post('/orders/reconcile', {}),
      probe: async () =>
        (
          await prisma.maintenanceTask.findUnique({
            where: { name: paymentReconciliationJob.code },
          })
        )?.runCount ?? 0,
      row: {
        action: 'UPDATE',
        entity: 'Order',
        id: () => null,
        label: () => 'Payment reconciliation',
      },
    }),
  ];
}

/* ------------------------------------------------- fulfilment: parcels, NDRs, refunds, settings */

const STAFF = { actorType: 'ADMIN' as const, actorId: null, actorName: 'Audit trail test' };
let couriersReady = false;

/** The hand-arranged courier and the pickup point a parcel is drafted with (as ndr-settle). */
async function fulfilmentReady(): Promise<void> {
  if (couriersReady) return;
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
  couriersReady = true;
}

/** A paid order's hand-arranged parcel whose delivery failed: its NDR is OPEN. */
async function undeliveredParcel() {
  await fulfilmentReady();
  const paid = await paidOrder();
  const parcel = await shipmentService.create(paid.orderNumber, { manual: true }, STAFF);
  await shipmentService.assignAwb(
    parcel.shipmentNumber,
    { manualAwb: `AUD-${TAG}-${(sequence += 1)}`, manualCourierName: 'Own truck' },
    STAFF,
  );
  for (const status of ['PICKED_UP', 'OUT_FOR_DELIVERY', 'UNDELIVERED'] as const) {
    await trackingService.setStatus(
      parcel.shipmentNumber,
      { status, isCustomerVisible: true },
      STAFF,
    );
  }
  const ndr = await prisma.ndrRecord.findFirstOrThrow({ where: { shipmentId: parcel.id } });
  return { ndrId: ndr.id, shipmentNumber: parcel.shipmentNumber };
}

/** One unit of a paid order asked back, not yet approved. */
async function requestedRefund() {
  const order = await paidOrder();
  const raised = expectOk(
    await as.post(`/orders/${encodeURIComponent(order.orderNumber)}/refunds`, {
      lines: [{ orderItemId: order.itemId, qty: 1 }],
      reason: 'CUSTOMER_REQUEST',
    }),
    201,
  ) as { id: string; refundNumber: string };
  return { id: raised.id, refundNumber: raised.refundNumber };
}

function fulfilmentWrites(): TableEntry[] {
  return [
    writeCase({
      route: 'POST /api/v1/admin/orders/{orderNumber}/shipments',
      // A second parcel: the order is already being packed, so only the parcel's own row is written.
      setup: async () => {
        await fulfilmentReady();
        const order = await paidOrder();
        await shipmentService.create(
          order.orderNumber,
          { manual: true, items: [{ orderItemId: order.itemId, qty: 1 }] },
          STAFF,
        );
        return order;
      },
      send: ({ orderNumber, itemId }) =>
        as
          .post(`/orders/${encodeURIComponent(orderNumber)}/shipments`, {
            manual: true,
            items: [{ orderItemId: itemId, qty: 1 }],
          })
          .set('Idempotency-Key', `audit-${TAG}-${(sequence += 1)}`),
      status: 201,
      probe: ({ orderId }) => prisma.shipment.count({ where: { orderId } }),
      row: {
        action: 'CREATE',
        entity: 'Shipment',
        id: (_ctx, data) => String(data.id),
        label: (_ctx, data) => String(data.shipmentNumber),
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/ndr/{id}/action',
      setup: () => undeliveredParcel(),
      send: ({ ndrId }) =>
        as.post(`/ndr/${ndrId}/action`, { action: 'REATTEMPT', note: 'Customer home after 6' }),
      probe: ({ ndrId }) =>
        prisma.ndrRecord.findUniqueOrThrow({
          where: { id: ndrId },
          select: { status: true, actionTaken: true },
        }),
      row: {
        action: 'UPDATE',
        entity: 'NdrRecord',
        id: ({ ndrId }) => ndrId,
        label: ({ shipmentNumber }) => shipmentNumber,
        changed: ['status', 'actionTaken'],
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/orders/{orderNumber}/refunds',
      setup: () => paidOrder(),
      send: ({ orderNumber, itemId }) =>
        as.post(`/orders/${encodeURIComponent(orderNumber)}/refunds`, {
          lines: [{ orderItemId: itemId, qty: 1 }],
          reason: 'CUSTOMER_REQUEST',
        }),
      status: 201,
      probe: ({ orderId }) => prisma.refund.count({ where: { orderId } }),
      row: {
        action: 'CREATE',
        entity: 'Refund',
        id: (_ctx, data) => String(data.id),
        label: (_ctx, data) => String(data.refundNumber),
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/refunds/{id}/approve',
      setup: () => requestedRefund(),
      send: ({ id }) => as.post(`/refunds/${id}/approve`, { note: 'Checked with the workshop' }),
      probe: ({ id }) =>
        prisma.refund.findUniqueOrThrow({ where: { id }, select: { status: true } }),
      row: {
        action: 'UPDATE',
        entity: 'Refund',
        id: ({ id }) => id,
        label: ({ refundNumber }) => refundNumber,
        changed: ['status'],
      },
    }),
    writeCase({
      route: 'PUT /api/v1/admin/shipping/settings',
      setup: async () => {
        await fulfilmentReady();
        const { returnWindowDays } = expectOk(await as.get('/shipping/settings')) as {
          returnWindowDays: number;
        };
        return { returnWindowDays: returnWindowDays >= 365 ? 364 : returnWindowDays + 1 };
      },
      send: ({ returnWindowDays }) => as.put('/shipping/settings', { returnWindowDays }),
      probe: () => storedSetting('fulfilment.return_window_days'),
      row: {
        action: 'SETTING_CHANGED',
        entity: 'ShippingSettings',
        id: () => 'shipping',
        label: () => 'Shipping settings',
        changed: ['returnWindowDays'],
      },
    }),
  ];
}

/* ------------------------------------------------------- jobs: the job form and a search rebuild */

function jobWrites(): TableEntry[] {
  const jobsOf = (kind: string) => prisma.adminJob.count({ where: { kind } });

  return [
    writeCase({
      route: 'POST /api/v1/admin/jobs',
      // A rebuild of the brands' search documents: nothing else in this file queues one.
      setup: async () => ({ kind: 'search.reindex', options: { entityType: 'BRAND', full: true } }),
      send: ({ kind, options }) => as.post('/jobs', { kind, options }),
      status: 202,
      probe: ({ kind }) => jobsOf(kind),
      row: {
        action: 'CREATE',
        entity: 'AdminJob',
        id: (_ctx, data) => String(data.id),
        label: ({ kind }) => kind,
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/search/reindex',
      setup: async () => ({}),
      send: () => as.post('/search/reindex?entityType=PRODUCT&full=true'),
      status: 202,
      probe: () => jobsOf('search.reindex'),
      row: {
        action: 'CREATE',
        entity: 'AdminJob',
        id: (_ctx, data) => String(data.id),
        label: () => 'search.reindex',
      },
    }),
  ];
}

/* ------------------------------------------- search: synonyms, popularity, collection evaluations */

function synonymTerm(): string {
  sequence += 1;
  return `audit sofa ${TAG} ${sequence}`;
}

async function synonym() {
  const term = synonymTerm();
  await searchAdminService.createSynonym(
    synonymCreateSchema.parse({ term, synonyms: ['settee', 'couch'] }),
  );
  return { term };
}

/** An AUTOMATIC collection of everything up to ₹20,000, made through the API. */
async function automaticCollection() {
  const name = unique('Audit Rule Collection');
  const created = expectOk(
    await as.post('/catalog/collections', {
      name,
      type: 'AUTOMATIC',
      rules: {
        match: 'ALL',
        groups: [
          {
            match: 'ALL',
            rules: [{ field: 'basePricePaise', operator: 'LESS_OR_EQUAL', value: 2_000_000 }],
          },
        ],
      },
    }),
    201,
  ) as { id: string };
  return { id: created.id, name };
}

function searchWrites(): TableEntry[] {
  const evaluatedAt = (id: string) =>
    prisma.collection.findUniqueOrThrow({ where: { id }, select: { lastEvaluatedAt: true } });

  return [
    writeCase({
      route: 'POST /api/v1/admin/search/synonyms',
      setup: async () => ({ term: synonymTerm() }),
      send: ({ term }) => as.post('/search/synonyms', { term, synonyms: ['settee'] }),
      status: 201,
      probe: ({ term }) => prisma.searchSynonym.count({ where: { term } }),
      row: {
        action: 'CREATE',
        entity: 'SearchSynonym',
        id: ({ term }) => term,
        label: ({ term }) => term,
      },
    }),
    writeCase({
      route: 'PATCH /api/v1/admin/search/synonyms/{term}',
      setup: () => synonym(),
      send: ({ term }) =>
        as.patch(`/search/synonyms/${encodeURIComponent(term)}`, {
          synonyms: ['settee', 'couch', 'divan'],
          isTwoWay: false,
        }),
      probe: ({ term }) => prisma.searchSynonym.findUniqueOrThrow({ where: { term } }),
      row: {
        action: 'UPDATE',
        entity: 'SearchSynonym',
        id: ({ term }) => term,
        label: ({ term }) => term,
        changed: ['synonyms', 'isTwoWay'],
      },
    }),
    writeCase({
      route: 'DELETE /api/v1/admin/search/synonyms/{term}',
      setup: () => synonym(),
      send: ({ term }) => as.delete(`/search/synonyms/${encodeURIComponent(term)}`),
      probe: ({ term }) => prisma.searchSynonym.count({ where: { term } }),
      row: {
        action: 'DELETE',
        entity: 'SearchSynonym',
        id: ({ term }) => term,
        label: ({ term }) => term,
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/search/popularity/recompute',
      setup: async () => ({}),
      send: () => as.post('/search/popularity/recompute'),
      probe: async () =>
        (
          await prisma.maintenanceTask.findUnique({
            where: { name: popularityRecomputeJob.code },
          })
        )?.runCount ?? 0,
      row: {
        action: 'UPDATE',
        entity: 'Product',
        id: () => null,
        label: () => 'Popularity scores',
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/collections/{id}/evaluate',
      setup: () => automaticCollection(),
      send: ({ id }) => as.post(`/collections/${id}/evaluate`),
      probe: ({ id }) => evaluatedAt(id),
      row: {
        action: 'UPDATE',
        entity: 'Collection',
        id: ({ id }) => id,
        label: ({ name }) => name,
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/collections/evaluate-all',
      setup: () => automaticCollection(),
      send: () => as.post('/collections/evaluate-all'),
      // Each collection is evaluated on its own: one whose row cannot be written is reported
      // failed and left as it was.
      refusedStatus: 200,
      probe: ({ id }) => evaluatedAt(id),
      row: {
        action: 'UPDATE',
        entity: 'Collection',
        id: ({ id }) => id,
        label: ({ name }) => name,
      },
    }),
  ];
}

/* --------------------------------------------------------------- notifications: the templates */

function notificationWrites(): TableEntry[] {
  return [
    writeCase({
      route: 'PUT /api/v1/admin/notifications/templates',
      setup: async () => {
        const template = await prisma.notificationTemplate.findFirstOrThrow({
          orderBy: [{ event: 'asc' }, { channel: 'asc' }],
        });
        sequence += 1;
        return { ...template, body: `${template.body}\n(Audit ${TAG}-${sequence})` };
      },
      send: ({ event, channel, subject, body, isActive }) =>
        as.put('/notifications/templates', { event, channel, subject, body, isActive }),
      probe: ({ id }) =>
        prisma.notificationTemplate.findUniqueOrThrow({
          where: { id },
          select: { body: true, version: true },
        }),
      row: {
        action: 'UPDATE',
        entity: 'NotificationTemplate',
        id: ({ id }) => id,
        label: ({ event, channel }) => `${event} (${channel})`,
        changed: ['body'],
      },
    }),
  ];
}

/* ------------------------------------------------------------------ leads: an enquiry worked */

function enquiryWrites(): TableEntry[] {
  return [
    writeCase({
      route: 'PATCH /api/v1/admin/enquiries/{id}',
      setup: () =>
        prisma.enquiry.create({
          data: { formKey: 'audit-trail', name: 'Audit Visitor', status: 'NEW' },
        }),
      send: ({ id, version }) =>
        as.patch(`/enquiries/${id}`, { status: 'CONTACTED', adminNote: 'Rang back', version }),
      probe: ({ id }) =>
        prisma.enquiry.findUniqueOrThrow({
          where: { id },
          select: { status: true, adminNote: true, version: true },
        }),
      row: {
        action: 'UPDATE',
        entity: 'Enquiry',
        id: ({ id }) => id,
        label: ({ formKey, createdAt }) => `${formKey} enquiry of ${istDateString(createdAt)}`,
        changed: ['status', 'adminNote'],
      },
    }),
  ];
}

/* ------------------------------------------------------------- carts: the clean-up, run now */

function cartWrites(): TableEntry[] {
  return [
    writeCase({
      route: 'POST /api/v1/admin/carts/cleanup',
      setup: async () => ({}),
      send: () => as.post('/carts/cleanup', {}),
      probe: async () =>
        (await prisma.maintenanceTask.findUnique({ where: { name: cartCleanupJob.code } }))
          ?.runCount ?? 0,
      row: {
        action: 'UPDATE',
        entity: 'Cart',
        id: () => null,
        label: () => 'Cart clean-up',
      },
    }),
  ];
}

/* ------------------------------------------- auth: staff accounts, roles, sign-in throttles */

const STAFF_PASSWORD = 'Sheesham-Dovetail-2041';

function staffEmail(): string {
  sequence += 1;
  return `audit.staff.${TAG}.${sequence}@clearwood.local`;
}

/** A staff account with no role, made straight in the database. */
async function staffAccount() {
  const email = staffEmail();
  const user = await prisma.adminUser.create({
    data: {
      email,
      name: unique('Audit Staff'),
      status: 'ACTIVE',
      passwordHash: await passwordService.hash(STAFF_PASSWORD),
    },
  });
  return { id: user.id, email, label: maskRecipient(email) };
}

/** A sign-in throttle on an account, as a run of wrong passwords from one network leaves it. */
async function throttled(realm: 'ADMIN' | 'CUSTOMER', accountKey: string) {
  await prisma.signInThrottle.create({
    data: {
      realm,
      accountKey,
      clientHash: 'a'.repeat(64),
      clientLabel: '203.0.113.7',
      failures: 3,
      lastFailureAt: new Date(),
    },
  });
}

function roleCode(): string {
  sequence += 1;
  return `AUDIT_${TAG.toUpperCase()}_${sequence}`;
}

async function customRole() {
  const role = await prisma.role.create({
    data: { code: roleCode(), name: unique('Audit Role'), isSystem: false },
  });
  return { id: role.id, name: role.name };
}

function staffWrites(): TableEntry[] {
  const account = (id: string) =>
    prisma.adminUser.findUniqueOrThrow({
      where: { id },
      select: { name: true, deletedAt: true, passwordChangedAt: true, mustChangePassword: true },
    });

  return [
    writeCase({
      route: 'POST /api/v1/admin/users',
      setup: async () => ({ email: staffEmail() }),
      send: ({ email }) =>
        as.post('/users', { email, name: 'Audit Invitee', roleCodes: ['CATALOG_MANAGER'] }),
      status: 201,
      probe: ({ email }) => prisma.adminUser.count({ where: { email } }),
      row: {
        action: 'CREATE',
        entity: 'AdminUser',
        id: (_ctx, data) => String(data.id),
        label: ({ email }) => maskRecipient(email),
      },
    }),
    writeCase({
      route: 'PATCH /api/v1/admin/users/{id}',
      setup: () => staffAccount(),
      send: ({ id }) => as.patch(`/users/${id}`, { name: 'Audit Staff Renamed' }),
      probe: ({ id }) => account(id),
      row: {
        action: 'UPDATE',
        entity: 'AdminUser',
        id: ({ id }) => id,
        label: ({ label }) => label,
        changed: ['name'],
      },
    }),
    writeCase({
      route: 'DELETE /api/v1/admin/users/{id}',
      setup: () => staffAccount(),
      send: ({ id }) => as.delete(`/users/${id}`),
      probe: ({ id }) => account(id),
      row: {
        action: 'DELETE',
        entity: 'AdminUser',
        id: ({ id }) => id,
        label: ({ label }) => label,
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/users/{id}/password',
      setup: () => staffAccount(),
      send: ({ id }) => as.post(`/users/${id}/password`, { newPassword: 'Rosewood-Inlay-2042' }),
      probe: ({ id }) => account(id),
      row: {
        action: 'PASSWORD_RESET',
        entity: 'AdminUser',
        id: ({ id }) => id,
        label: ({ label }) => label,
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/users/{id}/roles',
      setup: () => staffAccount(),
      send: ({ id }) => as.post(`/users/${id}/roles`, { roleCodes: ['CATALOG_MANAGER'] }),
      probe: ({ id }) => prisma.adminUserRole.count({ where: { adminUserId: id } }),
      row: {
        action: 'ROLE_ASSIGNED',
        entity: 'AdminUser',
        id: ({ id }) => id,
        label: ({ label }) => label,
        changed: ['roles'],
      },
    }),
    writeCase({
      route: 'DELETE /api/v1/admin/users/{id}/sign-in-throttles',
      setup: async () => {
        const user = await staffAccount();
        await throttled('ADMIN', user.id);
        return user;
      },
      send: ({ id }) => as.delete(`/users/${id}/sign-in-throttles`),
      probe: ({ id }) => prisma.signInThrottle.count({ where: { accountKey: id } }),
      row: {
        action: 'SIGN_IN_THROTTLE_CLEARED',
        entity: 'AdminUser',
        id: ({ id }) => id,
        label: ({ label }) => label,
      },
    }),
    writeCase({
      route: 'DELETE /api/v1/admin/customers/{id}/sign-in-throttles',
      setup: async () => {
        const email = staffEmail().replace('@clearwood.local', '@example.com');
        const customer = await prisma.customer.create({ data: { email, name: 'Audit Shopper' } });
        await throttled('CUSTOMER', customer.id);
        return { id: customer.id, label: maskRecipient(email) };
      },
      send: ({ id }) => as.delete(`/customers/${id}/sign-in-throttles`),
      probe: ({ id }) => prisma.signInThrottle.count({ where: { accountKey: id } }),
      row: {
        action: 'SIGN_IN_THROTTLE_CLEARED',
        entity: 'Customer',
        id: ({ id }) => id,
        label: ({ label }) => label,
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/roles',
      setup: async () => ({ code: roleCode(), name: unique('Audit Role') }),
      send: ({ code, name }) =>
        as.post('/roles', { code, name, permissions: ['catalog.product.read'] }),
      status: 201,
      probe: ({ code }) => prisma.role.count({ where: { code } }),
      row: {
        action: 'CREATE',
        entity: 'Role',
        id: (_ctx, data) => String(data.id),
        label: ({ name }) => name,
      },
    }),
    writeCase({
      route: 'PATCH /api/v1/admin/roles/{id}',
      setup: async () => {
        const role = await customRole();
        return { ...role, renamed: `${role.name} Desk` };
      },
      send: ({ id, renamed }) => as.patch(`/roles/${id}`, { name: renamed }),
      probe: ({ id }) => prisma.role.findUniqueOrThrow({ where: { id }, select: { name: true } }),
      row: {
        action: 'UPDATE',
        entity: 'Role',
        id: ({ id }) => id,
        label: ({ renamed }) => renamed,
        changed: ['name'],
      },
    }),
    writeCase({
      route: 'DELETE /api/v1/admin/roles/{id}',
      setup: () => customRole(),
      send: ({ id }) => as.delete(`/roles/${id}`),
      probe: ({ id }) => prisma.role.count({ where: { id } }),
      row: {
        action: 'DELETE',
        entity: 'Role',
        id: ({ id }) => id,
        label: ({ name }) => name,
      },
    }),
  ];
}

/* --------------------------------------------- auth: a staff member's own sessions and password */

const app = createApp();
const API = '/api/v1/admin';

/** A staff account signed in `times` times, by bearer token (its sessions, oldest first). */
async function signedInStaff(times = 1) {
  const staff = await staffAccount();
  const bearers: string[] = [];
  for (let index = 0; index < times; index += 1) {
    const login = await request(app)
      .post(`${API}/auth/login`)
      .send({ email: staff.email, password: STAFF_PASSWORD });
    expect(login.status, bodyOf(login)).toBe(200);
    bearers.push(`Bearer ${login.body.data.tokens.accessToken as string}`);
  }
  const families = (
    await prisma.refreshToken.findMany({
      where: { principalId: staff.id },
      orderBy: { createdAt: 'asc' },
      select: { familyId: true },
    })
  ).map((row) => row.familyId);
  return { ...staff, bearer: bearers[0]!, families: [...new Set(families)] };
}

const liveSessions = (principalId: string) =>
  prisma.refreshToken.count({ where: { principalId, revokedAt: null } });

function selfServiceWrites(): TableEntry[] {
  const passwordOf = (id: string) =>
    prisma.adminUser.findUniqueOrThrow({
      where: { id },
      select: { passwordHash: true, passwordChangedAt: true },
    });

  return [
    writeCase({
      route: 'POST /api/v1/admin/auth/logout',
      setup: () => signedInStaff(),
      send: ({ bearer }) => request(app).post(`${API}/auth/logout`).set('Authorization', bearer),
      probe: ({ id }) => liveSessions(id),
      row: {
        action: 'LOGOUT',
        entity: 'AdminUser',
        id: ({ id }) => id,
        label: ({ label }) => label,
        actorId: ({ id }) => id,
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/auth/logout-all',
      setup: () => signedInStaff(2),
      send: ({ bearer }) =>
        request(app).post(`${API}/auth/logout-all`).set('Authorization', bearer),
      probe: ({ id }) => liveSessions(id),
      row: {
        action: 'SESSION_REVOKED',
        entity: 'AdminUser',
        id: ({ id }) => id,
        label: ({ label }) => label,
        actorId: ({ id }) => id,
      },
    }),
    writeCase({
      route: 'DELETE /api/v1/admin/auth/sessions/{id}',
      setup: async () => {
        const staff = await signedInStaff(2);
        const other = staff.families[1]!;
        const root = await prisma.refreshToken.findFirstOrThrow({
          where: { familyId: other },
          orderBy: { createdAt: 'asc' },
        });
        return {
          ...staff,
          other,
          device: root.deviceLabel ?? deviceLabelFrom(root.userAgent) ?? null,
        };
      },
      send: ({ bearer, other }) =>
        request(app).delete(`${API}/auth/sessions/${other}`).set('Authorization', bearer),
      probe: ({ other }) =>
        prisma.refreshToken.count({ where: { familyId: other, revokedAt: null } }),
      row: {
        action: 'SESSION_REVOKED',
        entity: 'RefreshToken',
        id: ({ other }) => other,
        label: ({ device }) => device,
        actorId: ({ id }) => id,
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/auth/change-password',
      setup: () => signedInStaff(),
      send: ({ bearer }) =>
        request(app)
          .post(`${API}/auth/change-password`)
          .set('Authorization', bearer)
          .send({ currentPassword: STAFF_PASSWORD, newPassword: 'Walnut-Marquetry-2044' }),
      probe: ({ id }) => passwordOf(id),
      row: {
        action: 'PASSWORD_CHANGE',
        entity: 'AdminUser',
        id: ({ id }) => id,
        label: ({ label }) => label,
        actorId: ({ id }) => id,
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/auth/forgot-password',
      setup: () => staffAccount(),
      send: ({ email }) => request(app).post(`${API}/auth/forgot-password`).send({ email }),
      probe: ({ id }) =>
        prisma.verificationToken.count({ where: { principalId: id, purpose: 'PASSWORD_RESET' } }),
      row: {
        action: 'PASSWORD_RESET',
        entity: 'AdminUser',
        id: ({ id }) => id,
        label: ({ label }) => label,
        actorId: ({ id }) => id,
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/auth/reset-password',
      setup: async () => {
        const staff = await staffAccount();
        const token = `audit-reset-${TAG}-${(sequence += 1)}`;
        await prisma.verificationToken.create({
          data: {
            purpose: 'PASSWORD_RESET',
            principalType: 'ADMIN_USER',
            principalId: staff.id,
            tokenHash: tokenService.hashToken(token),
            expiresAt: new Date(Date.now() + 60 * 60_000),
          },
        });
        return { ...staff, token };
      },
      send: ({ token }) =>
        request(app)
          .post(`${API}/auth/reset-password`)
          .send({ token, newPassword: 'Teak-Lattice-Window-2045' }),
      probe: ({ id }) => passwordOf(id),
      row: {
        action: 'PASSWORD_RESET',
        entity: 'AdminUser',
        id: ({ id }) => id,
        label: ({ label }) => label,
        actorId: ({ id }) => id,
      },
    }),
  ];
}

/* --------------------------- orders, returns, parcels and documents: in their transactions already */

const enc = (value: string): string => encodeURIComponent(value);

/** Walks a paid order to DELIVERED (as returns-admin does), the state goods come back from. */
async function deliveredOrder() {
  const order = await paidOrder();
  for (const status of ['PROCESSING', 'READY_TO_SHIP', 'SHIPPED', 'DELIVERED'] as const) {
    const current = await orderRepository.findById(order.orderId);
    await orderStateMachine.transition(current!, status, {
      actorType: 'SYSTEM',
      note: 'audit fixture',
    });
  }
  return order;
}

/** A return of one unit of a delivered order, raised by staff, walked to `to`. */
async function returnAt(to: 'REQUESTED' | 'APPROVED' | 'RECEIVED' | 'INSPECTED') {
  const order = await deliveredOrder();
  const raised = await returnService.create(
    order.orderNumber,
    {
      items: [{ orderItemId: order.itemId, qty: 1 }],
      reason: 'DEFECTIVE',
      resolution: 'REFUND',
      isExchange: false,
    },
    STAFF,
  );
  const { returnNumber } = raised;
  const itemId = raised.items[0]!.id;
  if (to !== 'REQUESTED') {
    await returnService.approve(returnNumber, { schedulePickup: false }, STAFF);
  }
  if (to === 'RECEIVED' || to === 'INSPECTED')
    await returnService.markReceived(returnNumber, STAFF);
  if (to === 'INSPECTED') {
    await returnService.inspect(
      returnNumber,
      {
        items: [{ returnItemId: itemId, qtyReceived: 1, condition: 'RESELLABLE', restock: false }],
        refundNow: false,
      },
      STAFF,
    );
  }
  return { orderId: order.orderId, id: raised.id, returnNumber, itemId };
}

const returnState = (id: string) =>
  prisma.returnRequest.findUniqueOrThrow({
    where: { id },
    select: { status: true, pickupBy: true },
  });

/** A parcel of a paid order with the MOCK courier, booked (AWB) unless `draftOnly`. */
async function mockParcel(draftOnly = false) {
  await fulfilmentReady();
  const order = await paidOrder();
  const draft = await shipmentService.create(
    order.orderNumber,
    { manual: false, providerCode: 'MOCK' },
    STAFF,
  );
  if (!draftOnly) await shipmentService.assignAwb(draft.shipmentNumber, { courierId: '11' }, STAFF);
  const parcel = await prisma.shipment.findUniqueOrThrow({ where: { id: draft.id } });
  return {
    id: parcel.id,
    shipmentNumber: parcel.shipmentNumber,
    provider: parcel.providerShipmentId,
  };
}

const parcelState = (id: string) =>
  prisma.shipment.findUniqueOrThrow({
    where: { id },
    select: { status: true, awbNumber: true, lastSyncedAt: true },
  });

function orderFlowWrites(): TableEntry[] {
  const orderStatus = (id: string) =>
    prisma.order.findUniqueOrThrow({ where: { id }, select: { status: true } });

  return [
    writeCase({
      route: 'POST /api/v1/admin/orders/{id}/status',
      setup: () => paidOrder(),
      send: ({ orderId }) => as.post(`/orders/${orderId}/status`, { status: 'PROCESSING' }),
      probe: ({ orderId }) => orderStatus(orderId),
      row: {
        action: 'UPDATE',
        entity: 'Order',
        id: ({ orderId }) => orderId,
        label: ({ orderNumber }) => orderNumber,
        changed: ['status'],
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/orders/{id}/cancel',
      setup: () => paidOrder(),
      send: ({ orderId }) =>
        as.post(`/orders/${orderId}/cancel`, {
          reason: 'CUSTOMER_REQUEST',
          note: 'Rang to cancel',
        }),
      probe: ({ orderId }) => orderStatus(orderId),
      row: {
        action: 'UPDATE',
        entity: 'Order',
        id: ({ orderId }) => orderId,
        label: ({ orderNumber }) => orderNumber,
        changed: ['status'],
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/orders/{orderNumber}/documents/invoice',
      setup: () => paidOrder(),
      send: ({ orderNumber }) => as.post(`/orders/${enc(orderNumber)}/documents/invoice`),
      status: 201,
      probe: ({ orderId }) => prisma.orderDocument.count({ where: { orderId } }),
      row: {
        action: 'CREATE',
        entity: 'OrderDocument',
        id: (_ctx, data) => String(data.id),
        label: (_ctx, data) => String(data.documentNumber),
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/refunds/{id}/credit-note',
      setup: async () => {
        const refund = await approvedRefund();
        expectOk(await as.post(`/orders/${enc(refund.order.orderNumber)}/documents/invoice`), 201);
        expectOk(await as.post(`/refunds/${refund.id}/execute`, {}));
        return refund;
      },
      send: ({ id }) => as.post(`/refunds/${id}/credit-note`),
      status: 201,
      probe: ({ order }) => prisma.orderDocument.count({ where: { orderId: order.orderId } }),
      row: {
        action: 'CREATE',
        entity: 'OrderDocument',
        id: (_ctx, data) => String(data.id),
        label: (_ctx, data) => String(data.documentNumber),
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/customers/{id}/status',
      setup: async () => {
        const email = staffEmail().replace('@clearwood.local', '@example.com');
        const customer = await prisma.customer.create({ data: { email, name: 'Audit Shopper' } });
        return { id: customer.id, version: customer.version, label: maskRecipient(email) };
      },
      send: ({ id, version }) =>
        as.post(`/customers/${id}/status`, {
          status: 'BLOCKED',
          reason: 'Card testing from this account',
          version,
        }),
      probe: ({ id }) =>
        prisma.customer.findUniqueOrThrow({ where: { id }, select: { status: true } }),
      row: {
        action: 'UPDATE',
        entity: 'Customer',
        id: ({ id }) => id,
        label: ({ label }) => label,
        changed: ['status'],
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/orders/{orderNumber}/returns',
      setup: () => deliveredOrder(),
      send: ({ orderNumber, itemId }) =>
        as
          .post(`/orders/${enc(orderNumber)}/returns`, {
            reason: 'DEFECTIVE',
            items: [{ orderItemId: itemId, qty: 1 }],
          })
          .set('Idempotency-Key', `audit-${TAG}-${(sequence += 1)}`),
      status: 201,
      probe: ({ orderId }) => prisma.returnRequest.count({ where: { orderId } }),
      row: {
        action: 'CREATE',
        entity: 'ReturnRequest',
        id: (_ctx, data) => String(data.id),
        label: (_ctx, data) => String(data.returnNumber),
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/returns/{returnNumber}/approve',
      setup: () => returnAt('REQUESTED'),
      send: ({ returnNumber }) =>
        as.post(`/returns/${enc(returnNumber)}/approve`, { schedulePickup: false }),
      probe: ({ id }) => returnState(id),
      row: {
        action: 'UPDATE',
        entity: 'ReturnRequest',
        id: ({ id }) => id,
        label: ({ returnNumber }) => returnNumber,
        changed: ['status'],
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/returns/{returnNumber}/reject',
      setup: () => returnAt('REQUESTED'),
      send: ({ returnNumber }) =>
        as.post(`/returns/${enc(returnNumber)}/reject`, { reason: 'Damage from use' }),
      probe: ({ id }) => returnState(id),
      row: {
        action: 'UPDATE',
        entity: 'ReturnRequest',
        id: ({ id }) => id,
        label: ({ returnNumber }) => returnNumber,
        changed: ['status'],
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/returns/{returnNumber}/cancel',
      setup: () => returnAt('APPROVED'),
      send: ({ returnNumber }) =>
        as.post(`/returns/${enc(returnNumber)}/cancel`, { note: 'Keeping the bench' }),
      probe: ({ id }) => returnState(id),
      row: {
        action: 'UPDATE',
        entity: 'ReturnRequest',
        id: ({ id }) => id,
        label: ({ returnNumber }) => returnNumber,
        changed: ['status'],
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/returns/{returnNumber}/pickup',
      setup: () => returnAt('APPROVED'),
      send: ({ returnNumber }) =>
        as.post(`/returns/${enc(returnNumber)}/pickup`, {
          pickupBy: 'Our van',
          pickupAt: '2031-01-15',
        }),
      probe: ({ id }) => returnState(id),
      row: {
        action: 'UPDATE',
        entity: 'ReturnRequest',
        id: ({ id }) => id,
        label: ({ returnNumber }) => returnNumber,
        changed: ['pickupBy'],
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/returns/{returnNumber}/receive',
      setup: () => returnAt('APPROVED'),
      send: ({ returnNumber }) => as.post(`/returns/${enc(returnNumber)}/receive`),
      probe: ({ id }) => returnState(id),
      row: {
        action: 'UPDATE',
        entity: 'ReturnRequest',
        id: ({ id }) => id,
        label: ({ returnNumber }) => returnNumber,
        changed: ['status'],
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/returns/{returnNumber}/inspect',
      setup: () => returnAt('RECEIVED'),
      send: ({ returnNumber, itemId }) =>
        as.post(`/returns/${enc(returnNumber)}/inspect`, {
          items: [{ returnItemId: itemId, qtyReceived: 1, condition: 'RESELLABLE' }],
        }),
      probe: ({ id }) => returnState(id),
      row: {
        action: 'UPDATE',
        entity: 'ReturnRequest',
        id: ({ id }) => id,
        label: ({ returnNumber }) => returnNumber,
        changed: ['status'],
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/returns/{returnNumber}/complete',
      setup: () => returnAt('INSPECTED'),
      send: ({ returnNumber }) => as.post(`/returns/${enc(returnNumber)}/complete`),
      probe: ({ id }) => returnState(id),
      row: {
        action: 'UPDATE',
        entity: 'ReturnRequest',
        id: ({ id }) => id,
        label: ({ returnNumber }) => returnNumber,
        changed: ['status'],
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/shipments/{shipmentNumber}/awb',
      setup: () => mockParcel(true),
      send: ({ shipmentNumber }) =>
        as.post(`/shipments/${enc(shipmentNumber)}/awb`, { courierId: '11' }),
      probe: ({ id }) => parcelState(id),
      row: {
        action: 'UPDATE',
        entity: 'Shipment',
        id: ({ id }) => id,
        label: ({ shipmentNumber }) => shipmentNumber,
        changed: ['status'],
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/shipments/{shipmentNumber}/cancel',
      setup: () => mockParcel(true),
      send: ({ shipmentNumber }) =>
        as.post(`/shipments/${enc(shipmentNumber)}/cancel`, { reason: 'Packed the wrong colour' }),
      probe: ({ id }) => parcelState(id),
      row: {
        action: 'UPDATE',
        entity: 'Shipment',
        id: ({ id }) => id,
        label: ({ shipmentNumber }) => shipmentNumber,
        changed: ['status'],
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/shipments/{shipmentNumber}/pickup',
      setup: () => mockParcel(),
      send: ({ shipmentNumber }) =>
        as.post(`/shipments/${enc(shipmentNumber)}/pickup`, { pickupDate: '2031-01-15' }),
      skipRefusal:
        'the courier books the pickup before the move commits: a refused move leaves a journalled ' +
        'booking that is reconciled, never booked again (BC-72)',
      probe: ({ id }) => parcelState(id),
      row: {
        action: 'UPDATE',
        entity: 'Shipment',
        id: ({ id }) => id,
        label: ({ shipmentNumber }) => shipmentNumber,
        changed: ['status'],
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/shipments/{shipmentNumber}/status',
      setup: async () => {
        await fulfilmentReady();
        const order = await paidOrder();
        const parcel = await shipmentService.create(order.orderNumber, { manual: true }, STAFF);
        await shipmentService.assignAwb(
          parcel.shipmentNumber,
          { manualAwb: `AUD-${TAG}-${(sequence += 1)}`, manualCourierName: 'Own truck' },
          STAFF,
        );
        return { id: parcel.id, shipmentNumber: parcel.shipmentNumber };
      },
      send: ({ shipmentNumber }) =>
        as.post(`/shipments/${enc(shipmentNumber)}/status`, { status: 'PICKED_UP' }),
      probe: ({ id }) => parcelState(id),
      row: {
        action: 'UPDATE',
        entity: 'Shipment',
        id: ({ id }) => id,
        label: ({ shipmentNumber }) => shipmentNumber,
        changed: ['status'],
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/shipments/{shipmentNumber}/sync',
      setup: async () => {
        const parcel = await mockParcel();
        const { driver } = await providerGateway.resolve('MOCK');
        (driver as MockShippingDriver).advance(parcel.provider!, 'PICKED_UP');
        return parcel;
      },
      send: ({ shipmentNumber }) => as.post(`/shipments/${enc(shipmentNumber)}/sync`),
      // With the audit table refusing, the courier is never asked: no scan, no move.
      probe: async ({ id }) => ({
        status: (await parcelState(id)).status,
        scans: await prisma.shipmentEvent.count({
          where: { shipmentId: id, source: 'PROVIDER_POLL' },
        }),
      }),
      row: {
        action: 'UPDATE',
        entity: 'Shipment',
        id: ({ id }) => id,
        label: ({ shipmentNumber }) => shipmentNumber,
      },
    }),
  ];
}

/* ------------------------------------------------------- CMS: banners and announcement bars */

/** A banner made straight in the database, for a case to edit, reorder or delete. */
async function cmsBanner() {
  return prisma.banner.create({
    data: { name: unique('Audit Banner'), placement: 'CATEGORY_TOP' },
  });
}

async function announcementBar() {
  return prisma.announcementBar.create({ data: { message: unique('Audit bar: free delivery') } });
}

function cmsBannerWrites(): TableEntry[] {
  return [
    writeCase({
      route: 'POST /api/v1/admin/cms/banners',
      setup: async () => ({ name: unique('Audit Banner') }),
      send: ({ name }) => as.post('/cms/banners', { name, placement: 'CATEGORY_TOP' }),
      status: 201,
      probe: ({ name }) => prisma.banner.count({ where: { name } }),
      row: {
        action: 'CREATE',
        entity: 'Banner',
        id: (_ctx, data) => String(data.id),
        label: ({ name }) => name,
      },
    }),
    writeCase({
      route: 'PATCH /api/v1/admin/cms/banners/{id}',
      setup: async () => {
        const banner = await cmsBanner();
        return { id: banner.id, version: banner.version, renamed: `${banner.name} renamed` };
      },
      send: ({ id, version, renamed }) =>
        as.patch(`/cms/banners/${id}`, { name: renamed, isActive: false, version }),
      probe: ({ id }) =>
        prisma.banner.findUniqueOrThrow({ where: { id }, select: { name: true, isActive: true } }),
      row: {
        action: 'UPDATE',
        entity: 'Banner',
        id: ({ id }) => id,
        label: ({ renamed }) => renamed,
        changed: ['name', 'isActive'],
      },
    }),
    writeCase({
      route: 'DELETE /api/v1/admin/cms/banners/{id}',
      setup: () => cmsBanner(),
      send: ({ id }) => as.delete(`/cms/banners/${id}`),
      probe: ({ id }) =>
        prisma.banner.findUniqueOrThrow({ where: { id }, select: { deletedAt: true } }),
      row: { action: 'DELETE', entity: 'Banner', id: ({ id }) => id, label: ({ name }) => name },
    }),
    writeCase({
      route: 'POST /api/v1/admin/cms/banners/reorder',
      setup: () => cmsBanner(),
      send: ({ id }) => as.post('/cms/banners/reorder', { order: [{ id, position: 7 }] }),
      probe: ({ id }) =>
        prisma.banner.findUniqueOrThrow({ where: { id }, select: { position: true } }),
      row: {
        action: 'UPDATE',
        entity: 'Banner',
        id: ({ id }) => id,
        label: ({ name }) => name,
        changed: ['position'],
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/cms/announcements',
      setup: async () => ({ message: unique('Audit bar: festive sale') }),
      send: ({ message }) => as.post('/cms/announcements', { message }),
      status: 201,
      probe: ({ message }) => prisma.announcementBar.count({ where: { message } }),
      row: {
        action: 'CREATE',
        entity: 'AnnouncementBar',
        id: (_ctx, data) => String(data.id),
        label: ({ message }) => message,
      },
    }),
    writeCase({
      route: 'PATCH /api/v1/admin/cms/announcements/{id}',
      setup: async () => {
        const bar = await announcementBar();
        return { id: bar.id, version: bar.version, reworded: `${bar.message} today` };
      },
      send: ({ id, version, reworded }) =>
        as.patch(`/cms/announcements/${id}`, { message: reworded, isActive: false, version }),
      probe: ({ id }) =>
        prisma.announcementBar.findUniqueOrThrow({
          where: { id },
          select: { message: true, isActive: true },
        }),
      row: {
        action: 'UPDATE',
        entity: 'AnnouncementBar',
        id: ({ id }) => id,
        label: ({ reworded }) => reworded,
        changed: ['message', 'isActive'],
      },
    }),
    writeCase({
      route: 'DELETE /api/v1/admin/cms/announcements/{id}',
      setup: () => announcementBar(),
      send: ({ id }) => as.delete(`/cms/announcements/${id}`),
      probe: ({ id }) =>
        prisma.announcementBar.findUniqueOrThrow({ where: { id }, select: { deletedAt: true } }),
      row: {
        action: 'DELETE',
        entity: 'AnnouncementBar',
        id: ({ id }) => id,
        label: ({ message }) => message,
      },
    }),
  ];
}

/* ------------------------------------------------------------ CMS: testimonials and stores */

async function testimonialRow() {
  return prisma.testimonial.create({
    data: { authorName: unique('Audit Author'), quote: 'The bench is beautifully made.' },
  });
}

async function storeRow() {
  const name = unique('Audit Store');
  return prisma.storeLocation.create({
    data: {
      name,
      slug: slugOf(name),
      addressLine1: '12 MG Road',
      city: 'Bengaluru',
      state: 'Karnataka',
      stateCode: 'KA',
      pincode: '560001',
    },
  });
}

function cmsContentWrites(): TableEntry[] {
  return [
    writeCase({
      route: 'POST /api/v1/admin/cms/testimonials',
      setup: async () => ({ authorName: unique('Audit Author') }),
      send: ({ authorName }) =>
        as.post('/cms/testimonials', { authorName, quote: 'Sturdy and handsome.' }),
      status: 201,
      probe: ({ authorName }) => prisma.testimonial.count({ where: { authorName } }),
      row: {
        action: 'CREATE',
        entity: 'Testimonial',
        id: (_ctx, data) => String(data.id),
        label: ({ authorName }) => authorName,
      },
    }),
    writeCase({
      route: 'PATCH /api/v1/admin/cms/testimonials/{id}',
      setup: () => testimonialRow(),
      send: ({ id, version }) =>
        as.patch(`/cms/testimonials/${id}`, {
          quote: 'Still sturdy a year on.',
          isFeatured: true,
          version,
        }),
      probe: ({ id }) =>
        prisma.testimonial.findUniqueOrThrow({
          where: { id },
          select: { quote: true, isFeatured: true },
        }),
      row: {
        action: 'UPDATE',
        entity: 'Testimonial',
        id: ({ id }) => id,
        label: ({ authorName }) => authorName,
        changed: ['quote', 'isFeatured'],
      },
    }),
    writeCase({
      route: 'DELETE /api/v1/admin/cms/testimonials/{id}',
      setup: () => testimonialRow(),
      send: ({ id }) => as.delete(`/cms/testimonials/${id}`),
      probe: ({ id }) =>
        prisma.testimonial.findUniqueOrThrow({ where: { id }, select: { deletedAt: true } }),
      row: {
        action: 'DELETE',
        entity: 'Testimonial',
        id: ({ id }) => id,
        label: ({ authorName }) => authorName,
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/cms/testimonials/reorder',
      setup: () => testimonialRow(),
      send: ({ id }) => as.post('/cms/testimonials/reorder', { order: [{ id, position: 7 }] }),
      probe: ({ id }) =>
        prisma.testimonial.findUniqueOrThrow({ where: { id }, select: { position: true } }),
      row: {
        action: 'UPDATE',
        entity: 'Testimonial',
        id: ({ id }) => id,
        label: ({ authorName }) => authorName,
        changed: ['position'],
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/cms/stores',
      setup: async () => {
        const name = unique('Audit Store');
        return { name, slug: slugOf(name) };
      },
      send: ({ name, slug }) =>
        as.post('/cms/stores', {
          name,
          slug,
          addressLine1: '4 Park Street',
          city: 'Kolkata',
          state: 'West Bengal',
          stateCode: 'WB',
          pincode: '700016',
        }),
      status: 201,
      probe: ({ slug }) => prisma.storeLocation.count({ where: { slug } }),
      row: {
        action: 'CREATE',
        entity: 'StoreLocation',
        id: (_ctx, data) => String(data.id),
        label: ({ name }) => name,
      },
    }),
    writeCase({
      route: 'PATCH /api/v1/admin/cms/stores/{id}',
      setup: async () => {
        const store = await storeRow();
        return { id: store.id, version: store.version, renamed: `${store.name} Studio` };
      },
      send: ({ id, version, renamed }) =>
        as.patch(`/cms/stores/${id}`, { name: renamed, city: 'Mysuru', version }),
      probe: ({ id }) =>
        prisma.storeLocation.findUniqueOrThrow({
          where: { id },
          select: { name: true, city: true },
        }),
      row: {
        action: 'UPDATE',
        entity: 'StoreLocation',
        id: ({ id }) => id,
        label: ({ renamed }) => renamed,
        changed: ['name', 'city'],
      },
    }),
    writeCase({
      route: 'DELETE /api/v1/admin/cms/stores/{id}',
      setup: () => storeRow(),
      send: ({ id }) => as.delete(`/cms/stores/${id}`),
      probe: ({ id }) =>
        prisma.storeLocation.findUniqueOrThrow({ where: { id }, select: { deletedAt: true } }),
      row: {
        action: 'DELETE',
        entity: 'StoreLocation',
        id: ({ id }) => id,
        label: ({ name }) => name,
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/cms/stores/reorder',
      setup: () => storeRow(),
      send: ({ id }) => as.post('/cms/stores/reorder', { order: [{ id, position: 7 }] }),
      probe: ({ id }) =>
        prisma.storeLocation.findUniqueOrThrow({ where: { id }, select: { position: true } }),
      row: {
        action: 'UPDATE',
        entity: 'StoreLocation',
        id: ({ id }) => id,
        label: ({ name }) => name,
        changed: ['position'],
      },
    }),
  ];
}

/* ---------------------------------------------------------------------- CMS: navigation */

/** An item of the seeded main menu, made straight in the database. */
async function navigationItem() {
  const menu = await prisma.navigationMenu.findUniqueOrThrow({ where: { key: 'MAIN' } });
  return prisma.navigationItem.create({
    data: {
      menuId: menu.id,
      label: unique('Audit Link'),
      type: 'URL',
      url: '/sofas',
      position: 960,
    },
  });
}

function cmsNavigationWrites(): TableEntry[] {
  return [
    writeCase({
      route: 'POST /api/v1/admin/navigation/{key}/items',
      setup: async () => ({ label: unique('Audit Link') }),
      send: ({ label }) =>
        as.post('/navigation/MAIN/items', { label, type: 'URL', url: '/sofas', position: 960 }),
      status: 201,
      probe: ({ label }) => prisma.navigationItem.count({ where: { label } }),
      row: {
        action: 'CREATE',
        entity: 'NavigationItem',
        id: (_ctx, data) => String(data.id),
        label: ({ label }) => label,
      },
    }),
    writeCase({
      route: 'PATCH /api/v1/admin/navigation/items/{id}',
      setup: async () => {
        const item = await navigationItem();
        return { id: item.id, renamed: `${item.label} renamed` };
      },
      send: ({ id, renamed }) =>
        as.patch(`/navigation/items/${id}`, { label: renamed, isActive: false }),
      probe: ({ id }) =>
        prisma.navigationItem.findUniqueOrThrow({
          where: { id },
          select: { label: true, isActive: true },
        }),
      row: {
        action: 'UPDATE',
        entity: 'NavigationItem',
        id: ({ id }) => id,
        label: ({ renamed }) => renamed,
        changed: ['label', 'isActive'],
      },
    }),
    writeCase({
      route: 'DELETE /api/v1/admin/navigation/items/{id}',
      setup: () => navigationItem(),
      send: ({ id }) => as.delete(`/navigation/items/${id}`),
      probe: ({ id }) => prisma.navigationItem.count({ where: { id } }),
      row: {
        action: 'DELETE',
        entity: 'NavigationItem',
        id: ({ id }) => id,
        label: ({ label }) => label,
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/navigation/{key}/reorder',
      setup: () => navigationItem(),
      send: ({ id }) => as.post('/navigation/MAIN/reorder', { order: [{ id, position: 7 }] }),
      probe: ({ id }) =>
        prisma.navigationItem.findUniqueOrThrow({ where: { id }, select: { position: true } }),
      row: {
        action: 'UPDATE',
        entity: 'NavigationItem',
        id: ({ id }) => id,
        label: ({ label }) => label,
        changed: ['position'],
      },
    }),
  ];
}

/* --------------------------------------------- CMS: content settings and the sitemap rebuild */

function cmsSettingWrites(): TableEntry[] {
  return [
    writeCase({
      route: 'PUT /api/v1/admin/content/settings',
      setup: async () => ({ hours: unique('Mon to Sat, 10:00 to 19:30') }),
      send: ({ hours }) => as.put('/content/settings', { 'site.business_hours': hours }),
      probe: () => storedSetting('site.business_hours'),
      row: {
        action: 'UPDATE',
        entity: 'AppSetting',
        id: () => 'content',
        label: () => 'Content settings',
        changed: ['site.business_hours'],
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/seo/sitemap/rebuild',
      // The rebuild writes nothing to the database: it drops the cached sitemaps and pages.
      setup: async () => {
        const key = cmsCacheService.sitemapCountKey(`audit-${TAG}`);
        await cache.set(key, 7, 600);
        return { key };
      },
      send: () => as.post('/seo/sitemap/rebuild'),
      probe: ({ key }) => cache.get<number>(key),
      row: {
        action: 'UPDATE',
        entity: 'Sitemap',
        id: () => 'rebuild',
        label: () => 'Sitemap',
      },
    }),
  ];
}

/* ---------------------------------------------------------- CMS: FAQ categories and FAQs */

async function faqCategoryRow() {
  const name = unique('Audit FAQ Shelf');
  return prisma.faqCategory.create({ data: { name, slug: slugOf(name) } });
}

async function faqRow() {
  return prisma.faq.create({
    data: { question: unique('Audit: do you deliver to Kochi?'), answer: 'Yes, we do.' },
  });
}

function cmsFaqWrites(): TableEntry[] {
  return [
    writeCase({
      route: 'POST /api/v1/admin/cms/faq-categories',
      setup: async () => {
        const name = unique('Audit FAQ Shelf');
        return { name, slug: slugOf(name) };
      },
      send: ({ name, slug }) => as.post('/cms/faq-categories', { name, slug }),
      status: 201,
      probe: ({ slug }) => prisma.faqCategory.count({ where: { slug } }),
      row: {
        action: 'CREATE',
        entity: 'FaqCategory',
        id: (_ctx, data) => String(data.id),
        label: ({ name }) => name,
      },
    }),
    writeCase({
      route: 'PATCH /api/v1/admin/cms/faq-categories/{id}',
      setup: async () => {
        const row = await faqCategoryRow();
        return { id: row.id, version: row.version, renamed: `${row.name} renamed` };
      },
      send: ({ id, version, renamed }) =>
        as.patch(`/cms/faq-categories/${id}`, { name: renamed, isActive: false, version }),
      probe: ({ id }) =>
        prisma.faqCategory.findUniqueOrThrow({
          where: { id },
          select: { name: true, isActive: true },
        }),
      row: {
        action: 'UPDATE',
        entity: 'FaqCategory',
        id: ({ id }) => id,
        label: ({ renamed }) => renamed,
        changed: ['name', 'isActive'],
      },
    }),
    writeCase({
      route: 'DELETE /api/v1/admin/cms/faq-categories/{id}',
      setup: () => faqCategoryRow(),
      send: ({ id }) => as.delete(`/cms/faq-categories/${id}`),
      probe: ({ id }) =>
        prisma.faqCategory.findUniqueOrThrow({ where: { id }, select: { deletedAt: true } }),
      row: {
        action: 'DELETE',
        entity: 'FaqCategory',
        id: ({ id }) => id,
        label: ({ name }) => name,
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/cms/faqs',
      setup: async () => ({ question: unique('Audit: can I change the fabric?') }),
      send: ({ question }) => as.post('/cms/faqs', { question, answer: 'Yes, before we cut it.' }),
      status: 201,
      probe: ({ question }) => prisma.faq.count({ where: { question } }),
      row: {
        action: 'CREATE',
        entity: 'Faq',
        id: (_ctx, data) => String(data.id),
        label: ({ question }) => question,
      },
    }),
    writeCase({
      route: 'PATCH /api/v1/admin/cms/faqs/{id}',
      setup: async () => {
        const row = await faqRow();
        return { id: row.id, version: row.version, reworded: `${row.question} (and Kollam?)` };
      },
      send: ({ id, version, reworded }) =>
        as.patch(`/cms/faqs/${id}`, { question: reworded, isActive: false, version }),
      probe: ({ id }) =>
        prisma.faq.findUniqueOrThrow({ where: { id }, select: { question: true, isActive: true } }),
      row: {
        action: 'UPDATE',
        entity: 'Faq',
        id: ({ id }) => id,
        label: ({ reworded }) => reworded,
        changed: ['question', 'isActive'],
      },
    }),
    writeCase({
      route: 'DELETE /api/v1/admin/cms/faqs/{id}',
      setup: () => faqRow(),
      send: ({ id }) => as.delete(`/cms/faqs/${id}`),
      probe: ({ id }) =>
        prisma.faq.findUniqueOrThrow({ where: { id }, select: { deletedAt: true } }),
      row: {
        action: 'DELETE',
        entity: 'Faq',
        id: ({ id }) => id,
        label: ({ question }) => question,
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/cms/faqs/reorder',
      setup: () => faqRow(),
      send: ({ id }) => as.post('/cms/faqs/reorder', { order: [{ id, position: 7 }] }),
      probe: ({ id }) =>
        prisma.faq.findUniqueOrThrow({ where: { id }, select: { position: true } }),
      row: {
        action: 'UPDATE',
        entity: 'Faq',
        id: ({ id }) => id,
        label: ({ question }) => question,
        changed: ['position'],
      },
    }),
  ];
}

/* --------------------------------------------------- CMS: help categories and help articles */

async function helpCategoryRow() {
  const name = unique('Audit Help Shelf');
  const slug = slugOf(name);
  return prisma.helpCategory.create({ data: { name, slug, path: slug } });
}

async function helpArticleRow() {
  const category = await helpCategoryRow();
  const title = unique('Audit: caring for teak');
  return prisma.helpArticle.create({
    data: {
      helpCategoryId: category.id,
      slug: slugOf(title),
      title,
      bodyMarkdown: 'Oil it twice a year.',
      bodyHtml: '<p>Oil it twice a year.</p>',
    },
  });
}

function cmsHelpWrites(): TableEntry[] {
  return [
    writeCase({
      route: 'POST /api/v1/admin/cms/help/categories',
      setup: async () => {
        const name = unique('Audit Help Shelf');
        return { name, slug: slugOf(name) };
      },
      send: ({ name, slug }) => as.post('/cms/help/categories', { name, slug }),
      status: 201,
      probe: ({ slug }) => prisma.helpCategory.count({ where: { slug } }),
      row: {
        action: 'CREATE',
        entity: 'HelpCategory',
        id: (_ctx, data) => String(data.id),
        label: ({ name }) => name,
      },
    }),
    writeCase({
      route: 'PATCH /api/v1/admin/cms/help/categories/{id}',
      setup: async () => {
        const row = await helpCategoryRow();
        return { id: row.id, version: row.version, renamed: `${row.name} renamed` };
      },
      send: ({ id, version, renamed }) =>
        as.patch(`/cms/help/categories/${id}`, { name: renamed, isActive: false, version }),
      probe: ({ id }) =>
        prisma.helpCategory.findUniqueOrThrow({
          where: { id },
          select: { name: true, isActive: true },
        }),
      row: {
        action: 'UPDATE',
        entity: 'HelpCategory',
        id: ({ id }) => id,
        label: ({ renamed }) => renamed,
        changed: ['name', 'isActive'],
      },
    }),
    writeCase({
      route: 'DELETE /api/v1/admin/cms/help/categories/{id}',
      setup: () => helpCategoryRow(),
      send: ({ id }) => as.delete(`/cms/help/categories/${id}`),
      probe: ({ id }) =>
        prisma.helpCategory.findUniqueOrThrow({ where: { id }, select: { deletedAt: true } }),
      row: {
        action: 'DELETE',
        entity: 'HelpCategory',
        id: ({ id }) => id,
        label: ({ name }) => name,
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/cms/help/articles',
      setup: async () => {
        const category = await helpCategoryRow();
        const title = unique('Audit: measuring a doorway');
        return { categoryId: category.id, title, slug: slugOf(title) };
      },
      send: ({ categoryId, title, slug }) =>
        as.post('/cms/help/articles', {
          helpCategoryId: categoryId,
          slug,
          title,
          bodyMarkdown: 'Measure the narrowest point.',
        }),
      status: 201,
      probe: ({ slug }) => prisma.helpArticle.count({ where: { slug } }),
      row: {
        action: 'CREATE',
        entity: 'HelpArticle',
        id: (_ctx, data) => String(data.id),
        label: ({ title }) => title,
      },
    }),
    writeCase({
      route: 'PATCH /api/v1/admin/cms/help/articles/{id}',
      setup: async () => {
        const row = await helpArticleRow();
        return { id: row.id, version: row.version, retitled: `${row.title} indoors` };
      },
      send: ({ id, version, retitled }) =>
        as.patch(`/cms/help/articles/${id}`, { title: retitled, status: 'PUBLISHED', version }),
      probe: ({ id }) =>
        prisma.helpArticle.findUniqueOrThrow({
          where: { id },
          select: { title: true, status: true },
        }),
      row: {
        action: 'UPDATE',
        entity: 'HelpArticle',
        id: ({ id }) => id,
        label: ({ retitled }) => retitled,
        changed: ['title', 'status'],
      },
    }),
    writeCase({
      route: 'DELETE /api/v1/admin/cms/help/articles/{id}',
      setup: () => helpArticleRow(),
      send: ({ id }) => as.delete(`/cms/help/articles/${id}`),
      probe: ({ id }) =>
        prisma.helpArticle.findUniqueOrThrow({ where: { id }, select: { deletedAt: true } }),
      row: {
        action: 'DELETE',
        entity: 'HelpArticle',
        id: ({ id }) => id,
        label: ({ title }) => title,
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/cms/help/articles/reorder',
      setup: () => helpArticleRow(),
      send: ({ id }) => as.post('/cms/help/articles/reorder', { order: [{ id, position: 7 }] }),
      probe: ({ id }) =>
        prisma.helpArticle.findUniqueOrThrow({ where: { id }, select: { position: true } }),
      row: {
        action: 'UPDATE',
        entity: 'HelpArticle',
        id: ({ id }) => id,
        label: ({ title }) => title,
        changed: ['position'],
      },
    }),
  ];
}

/* ------------------------------------------------- CMS: pages, their blocks and publication */

interface AdminPageAnswer {
  id: string;
  slug: string;
  title: string;
  version: number;
  blocks: { id: string; position: number }[];
}

/** A draft page with one paragraph, made over HTTP (its own rows are its own requests'). */
async function draftPage(): Promise<AdminPageAnswer & { blockId: string }> {
  const title = unique('Audit Page');
  const page = expectOk(
    await as.post('/cms/pages', { slug: slugOf(title), title }),
    201,
  ) as AdminPageAnswer;
  const withBlock = expectOk(
    await as.post(`/cms/pages/${page.id}/blocks`, {
      type: 'RICH_TEXT',
      config: {
        ...(BLOCK_REGISTRY.RICH_TEXT.defaultConfig as Record<string, unknown>),
        html: '<p>Made by hand in Jodhpur.</p>',
      },
    }),
    201,
  ) as AdminPageAnswer;
  return { ...withBlock, blockId: withBlock.blocks[0]!.id };
}

/** A published page whose draft then moved on: its title is `retitled` until a discard. */
async function changedLivePage() {
  const page = await draftPage();
  const live = expectOk(await as.post(`/cms/pages/${page.id}/publish`)) as AdminPageAnswer;
  const retitled = `${live.title} (draft)`;
  expectOk(await as.patch(`/cms/pages/${page.id}`, { title: retitled, version: live.version }));
  return { id: page.id, title: live.title, retitled };
}

const pageState = (id: string) =>
  prisma.page.findUniqueOrThrow({
    where: { id },
    select: { title: true, status: true, scheduledAt: true, deletedAt: true },
  });

function cmsPageWrites(): TableEntry[] {
  return [
    writeCase({
      route: 'POST /api/v1/admin/cms/pages',
      setup: async () => {
        const title = unique('Audit Page');
        return { title, slug: slugOf(title) };
      },
      send: ({ title, slug }) => as.post('/cms/pages', { slug, title }),
      status: 201,
      probe: ({ slug }) => prisma.page.count({ where: { slug } }),
      row: {
        action: 'CREATE',
        entity: 'Page',
        id: (_ctx, data) => String(data.id),
        label: ({ title }) => title,
      },
    }),
    writeCase({
      route: 'PATCH /api/v1/admin/cms/pages/{id}',
      setup: async () => {
        const page = await draftPage();
        return { ...page, retitled: `${page.title} renamed` };
      },
      send: ({ id, version, retitled }) =>
        as.patch(`/cms/pages/${id}`, { title: retitled, seoTitle: 'Handmade sofas', version }),
      probe: ({ id }) =>
        prisma.page.findUniqueOrThrow({ where: { id }, select: { title: true, seoTitle: true } }),
      row: {
        action: 'UPDATE',
        entity: 'Page',
        id: ({ id }) => id,
        label: ({ retitled }) => retitled,
        changed: ['title', 'seoTitle'],
      },
    }),
    writeCase({
      route: 'DELETE /api/v1/admin/cms/pages/{id}',
      setup: () => draftPage(),
      send: ({ id }) => as.delete(`/cms/pages/${id}`),
      probe: ({ id }) => pageState(id),
      row: { action: 'DELETE', entity: 'Page', id: ({ id }) => id, label: ({ title }) => title },
    }),
    writeCase({
      route: 'POST /api/v1/admin/cms/pages/{id}/duplicate',
      setup: async () => {
        const page = await draftPage();
        const copyTitle = unique('Audit Page copy');
        return { id: page.id, copyTitle, copySlug: slugOf(copyTitle) };
      },
      send: ({ id, copyTitle, copySlug }) =>
        as.post(`/cms/pages/${id}/duplicate`, { slug: copySlug, title: copyTitle }),
      status: 201,
      probe: ({ copySlug }) => prisma.page.count({ where: { slug: copySlug } }),
      row: {
        action: 'CREATE',
        entity: 'Page',
        id: (_ctx, data) => String(data.id),
        label: ({ copyTitle }) => copyTitle,
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/cms/pages/{id}/blocks',
      setup: () => draftPage(),
      send: ({ id }) =>
        as.post(`/cms/pages/${id}/blocks`, {
          type: 'SPACER',
          config: BLOCK_REGISTRY.SPACER.defaultConfig,
        }),
      status: 201,
      probe: ({ id }) => prisma.pageBlock.count({ where: { pageId: id } }),
      row: { action: 'UPDATE', entity: 'Page', id: ({ id }) => id, label: ({ title }) => title },
    }),
    writeCase({
      route: 'PATCH /api/v1/admin/cms/pages/{id}/blocks/{blockId}',
      setup: () => draftPage(),
      send: ({ id, blockId }) =>
        as.patch(`/cms/pages/${id}/blocks/${blockId}`, { isActive: false }),
      probe: ({ blockId }) =>
        prisma.pageBlock.findUniqueOrThrow({ where: { id: blockId }, select: { isActive: true } }),
      row: {
        action: 'UPDATE',
        entity: 'Page',
        id: ({ id }) => id,
        label: ({ title }) => title,
        changed: ['isActive'],
      },
    }),
    writeCase({
      route: 'DELETE /api/v1/admin/cms/pages/{id}/blocks/{blockId}',
      setup: () => draftPage(),
      send: ({ id, blockId }) => as.delete(`/cms/pages/${id}/blocks/${blockId}`),
      probe: ({ blockId }) => prisma.pageBlock.count({ where: { id: blockId } }),
      row: { action: 'UPDATE', entity: 'Page', id: ({ id }) => id, label: ({ title }) => title },
    }),
    writeCase({
      route: 'POST /api/v1/admin/cms/pages/{id}/blocks/reorder',
      setup: () => draftPage(),
      send: ({ id, blockId }) =>
        as.post(`/cms/pages/${id}/blocks/reorder`, { order: [{ id: blockId, position: 5 }] }),
      probe: ({ blockId }) =>
        prisma.pageBlock.findUniqueOrThrow({ where: { id: blockId }, select: { position: true } }),
      row: {
        action: 'UPDATE',
        entity: 'Page',
        id: ({ id }) => id,
        label: ({ title }) => title,
        changed: ['position'],
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/cms/pages/{id}/publish',
      setup: () => draftPage(),
      send: ({ id }) => as.post(`/cms/pages/${id}/publish`),
      probe: ({ id }) => pageState(id),
      row: {
        action: 'UPDATE',
        entity: 'Page',
        id: ({ id }) => id,
        label: ({ title }) => title,
        changed: ['status'],
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/cms/pages/{id}/schedule',
      setup: () => draftPage(),
      send: ({ id }) =>
        as.post(`/cms/pages/${id}/schedule`, {
          scheduledAt: new Date(Date.now() + 3 * 86_400_000).toISOString(),
        }),
      probe: ({ id }) => pageState(id),
      row: {
        action: 'UPDATE',
        entity: 'Page',
        id: ({ id }) => id,
        label: ({ title }) => title,
        changed: ['status', 'scheduledAt'],
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/cms/pages/{id}/unpublish',
      setup: async () => {
        const page = await draftPage();
        expectOk(await as.post(`/cms/pages/${page.id}/publish`));
        return page;
      },
      send: ({ id }) => as.post(`/cms/pages/${id}/unpublish`),
      probe: ({ id }) => pageState(id),
      row: {
        action: 'UPDATE',
        entity: 'Page',
        id: ({ id }) => id,
        label: ({ title }) => title,
        changed: ['status'],
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/cms/pages/{id}/discard',
      setup: () => changedLivePage(),
      send: ({ id }) => as.post(`/cms/pages/${id}/discard`),
      probe: ({ id }) => pageState(id),
      row: {
        action: 'UPDATE',
        entity: 'Page',
        id: ({ id }) => id,
        label: ({ title }) => title,
        changed: ['title'],
      },
    }),
    writeCase({
      route: 'POST /api/v1/admin/cms/pages/{id}/revisions/{version}/restore',
      // The publish froze the draft as revision 1; the draft moved on since.
      setup: () => changedLivePage(),
      send: ({ id }) => as.post(`/cms/pages/${id}/revisions/1/restore`),
      probe: ({ id }) => pageState(id),
      row: {
        action: 'UPDATE',
        entity: 'Page',
        id: ({ id }) => id,
        label: ({ title }) => title,
        changed: ['title'],
      },
    }),
  ];
}

const ADMIN_WRITES: TableEntry[] = [
  ...brandWrites,
  ...taxClassWrites,
  ...categoryWrites,
  ...attributeWrites,
  ...productWrites(),
  ...variantWrites(),
  ...collectionWrites(),
  ...priceAdjustmentWrites(),
  ...importWrites(),
  ...catalogSettingWrites,
  ...pricingGroupWrites(),
  ...pricingCouponWrites(),
  ...shippingWrites(),
  ...mediaWrites(),
  ...galleryWrites(),
  ...paymentWrites(),
  ...attemptWrites(),
  ...fulfilmentWrites(),
  ...jobWrites(),
  ...searchWrites(),
  ...notificationWrites(),
  ...enquiryWrites(),
  ...cartWrites(),
  ...staffWrites(),
  ...selfServiceWrites(),
  ...orderFlowWrites(),
  ...cmsBannerWrites(),
  ...cmsContentWrites(),
  ...cmsNavigationWrites(),
  ...cmsSettingWrites(),
  ...cmsFaqWrites(),
  ...cmsHelpWrites(),
  ...cmsPageWrites(),
];

describe('every admin write commits with its audit row (A-128, S1)', () => {
  it.each(ADMIN_WRITES.map((entry) => [entry.route, entry] as const))(
    '%s',
    async (_route, entry) => {
      await entry.run();
    },
  );
});

/* --------------------------------------------- G1: the table covers the whole route inventory */

const READ_ONLY = 'read-only: it computes an answer and writes nothing';
const SIGN_IN =
  'sign-in: its rows (LOGIN, LOGIN_FAILED, TOKEN_REUSE_DETECTED) are the attempt’s own, written ' +
  'whatever it answers, and a lost one is logged with its request id (A-023)';

/** Admin writes with no case in the table, each with why (A-128). Every other one has a case. */
const NOT_IN_THE_TABLE: Readonly<Record<string, string>> = {
  'POST /api/v1/admin/catalog/products/{id}/variants/matrix/preview': READ_ONLY,
  'POST /api/v1/admin/collections/rules/preview': READ_ONLY,
  'POST /api/v1/admin/orders/{orderNumber}/refunds/preview': READ_ONLY,
  'POST /api/v1/admin/payments/split-simulate': READ_ONLY,
  'POST /api/v1/admin/pricing/discount-rules/evaluate': READ_ONLY,
  'POST /api/v1/admin/pricing/simulate': READ_ONLY,
  'POST /api/v1/admin/cms/pages/{id}/preview': READ_ONLY,
  'POST /api/v1/admin/auth/login': SIGN_IN,
  'POST /api/v1/admin/auth/refresh': SIGN_IN,
  'POST /api/v1/admin/media/presign':
    'the S3 driver alone presigns (501 on the local driver this file runs): its row, written ' +
    'before the URL is handed out, is proven in tests/audit-presign.test.ts',
  'POST /api/v1/admin/orders/{id}/cod-collected':
    'not needed: owner decision O1 (no cash on delivery) - its row stays as it is, written ' +
    'after the collection',
};

describe('the table covers every admin write the route inventory lists (A-128, G1)', () => {
  const writes = mountedRoutes(app).filter((route) =>
    /^(POST|PUT|PATCH|DELETE) \/api\/v1\/admin\//.test(route),
  );
  const cased = new Set(ADMIN_WRITES.map((entry) => entry.route));

  it('has a case, or a reason in the allow-list, for each one', () => {
    // G1: an empty inventory or table would prove nothing.
    expect(writes.length).toBeGreaterThan(200);
    expect(cased.size).toBeGreaterThan(150);

    const uncovered = writes.filter((route) => !cased.has(route) && !NOT_IN_THE_TABLE[route]);
    expect(uncovered, 'admin writes with no case and no reason').toEqual([]);
  });

  it('names only routes the app mounts, each once: a case or a reason, never both', () => {
    expect([...cased].filter((route) => !writes.includes(route))).toEqual([]);
    expect(ADMIN_WRITES).toHaveLength(cased.size);
    expect(
      Object.keys(NOT_IN_THE_TABLE).filter((route) => !writes.includes(route) || cased.has(route)),
    ).toEqual([]);
  });
});

/* ------------------------------------------ UX-76: a deleted record's History keeps its name */

describe("a deleted record's History still says what it was (UX-76, BC-64)", () => {
  it('answers the name on the rows written before the delete, and on the delete', async () => {
    const name = unique('Rosewood Works');
    const brand = expectOk(await as.post('/catalog/brands', { name }), 201) as {
      id: string;
      version: number;
    };
    const renamed = `${name} Atelier`;
    expectOk(
      await as.patch(`/catalog/brands/${brand.id}`, { name: renamed, version: brand.version }),
    );
    expectOk(await as.delete(`/catalog/brands/${brand.id}`));
    expect(await prisma.brand.count({ where: { id: brand.id, deletedAt: null } })).toBe(0);

    const rows = await historyOf('Brand', brand.id);

    expect(rows.map((row) => [row.action, row.entityLabel])).toEqual([
      ['CREATE', name],
      ['UPDATE', renamed],
      ['DELETE', renamed],
    ]);
    expect(rows[1]!.changes).toEqual({ before: { name }, after: { name: renamed } });
  });
});

/* ------------------- A-128 (the Part C sweep): the refunds a cancellation or a capture raises */

/** Refuses the audit rows of one entity only: the write around them still commits its own. */
function refuseRowsOf(entity: string) {
  const create = auditLogRepository.create.bind(auditLogRepository);
  return vi
    .spyOn(auditLogRepository, 'create')
    .mockImplementation((data, client) =>
      data.entity === entity
        ? Promise.reject(new Error('audit table offline'))
        : create(data, client),
    );
}

const capturedPaymentOf = (orderId: string) =>
  prisma.payment.findFirstOrThrow({ where: { orderId, status: 'CAPTURED' } });

describe('a refund a cancellation or a capture raises commits with its audit row (A-128)', () => {
  it("names the staff member who cancelled the paid order, and the refund's number", async () => {
    const order = await paidOrder();

    const answer = await as.post(`/orders/${order.orderId}/cancel`, { reason: 'CUSTOMER_REQUEST' });

    expect(answer.status, bodyOf(answer)).toBe(200);
    const refund = await prisma.refund.findFirstOrThrow({ where: { orderId: order.orderId } });
    const rows = await prisma.auditLog.findMany({
      where: { requestId: answer.headers['x-request-id'] as string, entity: 'Refund' },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: 'CREATE',
      entityId: refund.id,
      entityLabel: refund.refundNumber,
      severity: 'CRITICAL',
      actorType: 'ADMIN_USER',
      actorId: as.id,
      realm: 'ADMIN',
    });
  });

  it('cancels with its refund or not at all: while the refund row is refused, nothing commits (A-337)', async () => {
    const order = await paidOrder();
    const before = await prisma.order.findUniqueOrThrow({ where: { id: order.orderId } });
    expect(before.status).toBe('CONFIRMED');

    const refusal = refuseRowsOf('Refund');
    const refused = await as.post(`/orders/${order.orderId}/cancel`, {
      reason: 'CUSTOMER_REQUEST',
    });
    refusal.mockRestore();

    expect(refused.status, bodyOf(refused)).toBeGreaterThanOrEqual(500);
    expect(await prisma.refund.count({ where: { orderId: order.orderId } })).toBe(0);
    // The cancel went with its refund: the order is as it was, and the request left no row.
    expect(await prisma.order.findUniqueOrThrow({ where: { id: order.orderId } })).toMatchObject({
      status: 'CONFIRMED',
      version: before.version,
      cancelledAt: null,
    });
    expect(
      await prisma.auditLog.count({
        where: { requestId: refused.headers['x-request-id'] as string },
      }),
    ).toBe(0);

    // The same cancel, sent again, cancels the order with its refund and both rows.
    const answer = await as.post(`/orders/${order.orderId}/cancel`, {
      reason: 'CUSTOMER_REQUEST',
    });
    expect(answer.status, bodyOf(answer)).toBe(200);
    const refund = await prisma.refund.findFirstOrThrow({ where: { orderId: order.orderId } });
    const rows = await prisma.auditLog.findMany({
      where: { requestId: answer.headers['x-request-id'] as string },
    });
    expect(rows.map((row) => [row.action, row.entity, row.entityId, row.actorId])).toEqual(
      expect.arrayContaining([
        ['UPDATE', 'Order', order.orderId, as.id],
        ['CREATE', 'Refund', refund.id, as.id],
      ]),
    );
  });

  it('asks for the refund of money its order did not take with its row, or not at all (A-029)', async () => {
    const order = await paidOrder();
    const input = {
      paymentId: (await capturedPaymentOf(order.orderId)).id,
      amountPaise: 1_000,
      reason: 'DUPLICATE_PAYMENT',
      note: null,
      requestedByType: 'SYSTEM' as const,
    };

    const refusal = refuseRowsOf('Refund');
    await expect(refundService.recordAmountRefund(order.orderId, input)).rejects.toThrow(
      'audit table offline',
    );
    refusal.mockRestore();
    expect(await prisma.refund.count({ where: { orderId: order.orderId } })).toBe(0);

    const refund = await refundService.recordAmountRefund(order.orderId, input);
    const rows = await prisma.auditLog.findMany({
      where: { entity: 'Refund', entityId: refund.id },
    });
    expect(rows).toMatchObject([
      { action: 'CREATE', entityLabel: refund.refundNumber, actorType: 'SYSTEM', actorId: null },
    ]);
  });
});

describe("a return's completion raises its refund with its own audit row (A-128)", () => {
  it('names the staff member who completed the return, and the refund by its number', async () => {
    const { returnNumber, orderId } = await returnAt('INSPECTED');

    const answer = await as.post(`/returns/${enc(returnNumber)}/complete`);

    expect(answer.status, bodyOf(answer)).toBe(200);
    const refund = await prisma.refund.findFirstOrThrow({ where: { orderId } });
    const rows = await prisma.auditLog.findMany({
      where: { requestId: answer.headers['x-request-id'] as string, entity: 'Refund' },
    });
    expect(rows).toMatchObject([
      {
        action: 'CREATE',
        entityId: refund.id,
        entityLabel: refund.refundNumber,
        actorType: 'ADMIN_USER',
        actorId: as.id,
      },
    ]);
  });
});
