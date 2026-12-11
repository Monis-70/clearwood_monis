import { randomInt } from 'node:crypto';

import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import type { CustomerGroupMemberDto } from '@shared/types/pricing';

import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { passwordService } from '../src/modules/auth/password.service';
import { couponRedemptionService } from '../src/modules/pricing/coupon.redemption.service';

import { countQueries } from './helpers/queryCounter';

/**
 * Coverage gate (Phases 4-5): the pricing admin API end to end - customer groups and their
 * members, price lists, tier prices, coupons, discount rules, shipping zones, rates and pincodes,
 * the pricing settings and the "why is it this price?" explanation. Coupon bulk generation and
 * discount-rule evaluation belong to other items and are not exercised here.
 * Hermetic: every record asserted on is created by this file.
 */

const app = createApp();
const API = '/api/v1/admin/pricing';
const TEST_PASSWORD = 'Rosewood-Teak-2026';
const stamp = Date.now().toString(36).toUpperCase();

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
      name: `Pricing coverage ${roleCode}`,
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

let session: Session;

const get = (url: string) => request(app).get(`${API}${url}`).set('Cookie', session.header);
const withCsrf = (test: request.Test) =>
  test.set('Cookie', session.header).set('X-CSRF-Token', session.csrf);
const post = (url: string) => withCsrf(request(app).post(`${API}${url}`));
const patch = (url: string) => withCsrf(request(app).patch(`${API}${url}`));
const put = (url: string) => withCsrf(request(app).put(`${API}${url}`));
const del = (url: string) => withCsrf(request(app).delete(`${API}${url}`));

async function created(test: request.Test): Promise<Record<string, unknown> & { id: string }> {
  const response = await test;
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return response.body.data as Record<string, unknown> & { id: string };
}

const ids = (response: request.Response): string[] =>
  (response.body.data as { id: string }[]).map((row) => row.id);

interface ProductFixture {
  id: string;
  sku: string;
  variantId: string;
  categoryId: string;
}

let chair: ProductFixture;
let stool: ProductFixture;

async function fixture(slug: string): Promise<ProductFixture> {
  const product = await prisma.product.findUniqueOrThrow({
    where: { slug },
    include: {
      variants: { where: { deletedAt: null }, orderBy: { sku: 'asc' }, take: 1 },
      categories: { orderBy: { position: 'asc' }, take: 1 },
    },
  });
  expect(product.variants, slug).toHaveLength(1);
  expect(product.categories, slug).toHaveLength(1);
  return {
    id: product.id,
    sku: product.sku,
    variantId: product.variants[0]!.id,
    categoryId: product.categories[0]!.categoryId,
  };
}

beforeAll(async () => {
  session = await admin('pricing.coverage.super@clearwood.local', 'SUPER_ADMIN');
  chair = await fixture('arjun-wingback-lounge-chair');
  stool = await fixture('mahseer-counter-stool');
});

/* -------------------------------------------------------- customer groups */

describe('customer groups', () => {
  it('lists the groups a page at a time, highest priority first', async () => {
    await created(
      post('/customer-groups').send({
        code: `COV_${stamp}_LOW`,
        name: 'Coverage low',
        priority: 9_001,
        isActive: false,
      }),
    );
    await created(
      post('/customer-groups').send({
        code: `COV_${stamp}_HIGH`,
        name: 'Coverage high',
        priority: 9_002,
        isActive: false,
      }),
    );

    const first = await get('/customer-groups').query({ page: 1, limit: 2 });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect((first.body.data as { code: string }[]).map((group) => group.code)).toEqual([
      `COV_${stamp}_HIGH`,
      `COV_${stamp}_LOW`,
    ]);

    const total = await prisma.customerGroup.count({ where: { deletedAt: null } });
    expect(total).toBeGreaterThanOrEqual(6);
    expect(first.body.meta).toMatchObject({ page: 1, limit: 2, total, hasNext: true });

    const second = await get('/customer-groups').query({ page: 2, limit: 2 });
    expect(second.body.data).toHaveLength(2);
    expect((second.body.data as { code: string }[]).map((group) => group.code)).not.toContain(
      `COV_${stamp}_HIGH`,
    );
  });

  it('keeps exactly one default group and refuses to remove it', async () => {
    const retail = await prisma.customerGroup.findFirstOrThrow({
      where: { isDefault: true, deletedAt: null },
    });
    expect(retail.code).toBe('RETAIL');
    const defaults = () =>
      prisma.customerGroup.findMany({
        where: { isDefault: true, deletedAt: null },
        select: { id: true },
      });

    const group = await created(
      post('/customer-groups').send({
        code: `COV_${stamp}_DEF`,
        name: 'Coverage default',
        description: 'Briefly the default',
        isDefault: true,
      }),
    );
    expect(group).toMatchObject({ isDefault: true, description: 'Briefly the default' });
    expect(await defaults()).toEqual([{ id: group.id }]);

    const refused = await del(`/customer-groups/${group.id}`);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatchObject({
      code: 'GROUP_IS_DEFAULT',
      details: { id: group.id },
    });

    // Handing the default back to RETAIL demotes the new group in the same write.
    const current = await prisma.customerGroup.findUniqueOrThrow({ where: { id: retail.id } });
    const restored = await patch(`/customer-groups/${retail.id}`).send({
      isDefault: true,
      version: current.version,
    });
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect(restored.body.data).toMatchObject({
      id: retail.id,
      isDefault: true,
      version: current.version + 1,
    });
    expect(await defaults()).toEqual([{ id: retail.id }]);

    const removed = await del(`/customer-groups/${group.id}`);
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(removed.body.data).toEqual({ deleted: true });
    const row = await prisma.customerGroup.findUniqueOrThrow({ where: { id: group.id } });
    expect(row.deletedAt).not.toBeNull();
    expect(row.isActive).toBe(false);

    // A removed group is gone from the admin: removing it again is a 404.
    expect((await del(`/customer-groups/${group.id}`)).status).toBe(404);
  });

  it('renames a group with its version and refuses a stale version or an unknown group', async () => {
    const group = await created(
      post('/customer-groups').send({
        code: `COV_${stamp}_REN`,
        name: 'Before the rename',
        isActive: false,
      }),
    );
    const version = group.version as number;

    const renamed = await patch(`/customer-groups/${group.id}`).send({
      name: 'After the rename',
      priority: 77,
      version,
    });
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    expect(renamed.body.data).toMatchObject({
      name: 'After the rename',
      priority: 77,
      isDefault: false,
      version: version + 1,
    });

    const stale = await patch(`/customer-groups/${group.id}`).send({ name: 'Too late', version });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toMatchObject({
      code: 'STALE_RESOURCE',
      details: { yourVersion: version, currentVersion: version + 1 },
    });

    const unknown = await patch('/customer-groups/cnosuchgroup000000000000').send({
      name: 'Nobody',
      version: 0,
    });
    expect(unknown.status).toBe(404);
    expect(unknown.body.error).toMatchObject({
      code: 'NOT_FOUND',
      details: { id: 'cnosuchgroup000000000000' },
    });
  });

  it('adds each member once, lists the members and removes them', async () => {
    const group = await created(
      post('/customer-groups').send({
        code: `COV_${stamp}_MEM`,
        name: 'Coverage members',
        isActive: false,
      }),
    );
    const [first, second] = await Promise.all(
      ['one', 'two'].map((label) =>
        prisma.customer.create({
          data: {
            email: `cov.member.${label}.${stamp.toLowerCase()}@example.com`,
            name: `Member ${label}`,
            status: 'ACTIVE',
          },
        }),
      ),
    );
    const both = [first!.id, second!.id];

    const added = await post(`/customer-groups/${group.id}/members`).send({ customerIds: both });
    expect(added.status, JSON.stringify(added.body)).toBe(200);
    expect(added.body.data).toEqual({ added: 2 });

    const again = await post(`/customer-groups/${group.id}/members`).send({ customerIds: both });
    expect(again.body.data).toEqual({ added: 0 });

    const members = await get(`/customer-groups/${group.id}/members`);
    expect(members.status).toBe(200);
    expect(
      (members.body.data as { customerId: string }[]).map((member) => member.customerId).sort(),
    ).toEqual([...both].sort());

    const removed = await del(`/customer-groups/${group.id}/members`).send({
      customerIds: [first!.id],
    });
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(removed.body.data).toEqual({ removed: 1 });

    const left = await get(`/customer-groups/${group.id}/members`);
    expect((left.body.data as { customerId: string }[]).map((member) => member.customerId)).toEqual(
      [second!.id],
    );

    const unknown = await post('/customer-groups/cnosuchgroup000000000000/members').send({
      customerIds: both,
    });
    expect(unknown.status).toBe(404);
  });

  it('lists each member with the name, email, phone and status the customer list shows (BC-50, UX-15)', async () => {
    const declared = {
      id: true,
      customerId: true,
      groupId: true,
      assignedAt: true,
      name: true,
      email: true,
      phone: true,
      status: true,
    } satisfies Record<keyof CustomerGroupMemberDto, true>;

    const people = [];
    for (const first of ['Aditi', 'Bhavna', 'Chetan']) {
      people.push(
        await prisma.customer.create({
          data: {
            name: `${first} Member`,
            email: `cov.names.${first.toLowerCase()}.${stamp.toLowerCase()}@example.com`,
            phone: `91${randomInt(6_000_000_000, 10_000_000_000)}`,
            status: 'ACTIVE',
          },
        }),
      );
    }
    // A closed account keeps its id and nothing else (BC-29); an id no account has stays bare.
    const closed = await prisma.customer.create({
      data: { status: 'CLOSED', deletedAt: new Date() },
    });
    const nobody = 'cnosuchcustomer000000000';

    const group = async (suffix: string, customerIds: string[]) => {
      const made = await created(
        post('/customer-groups').send({
          code: `COV_${stamp}_${suffix}`,
          name: `Coverage ${suffix}`,
          isActive: false,
        }),
      );
      await prisma.customerGroupMember.createMany({
        data: customerIds.map((customerId) => ({ customerId, groupId: made.id })),
      });
      return made.id;
    };
    const one = await group('ONE', [people[0]!.id]);
    const many = await group('MANY', [...people.map((person) => person.id), closed.id, nobody]);

    const small = await countQueries(() => get(`/customer-groups/${one}/members`));
    const large = await countQueries(() => get(`/customer-groups/${many}/members`));
    expect(large.result.status, JSON.stringify(large.result.body)).toBe(200);

    const rows = large.result.body.data as CustomerGroupMemberDto[];
    expect(rows).toHaveLength(5);
    for (const row of rows) expect(Object.keys(row).sort()).toEqual(Object.keys(declared).sort());
    const byCustomer = new Map(rows.map((row) => [row.customerId, row]));
    for (const person of people) {
      expect(byCustomer.get(person.id)).toMatchObject({
        groupId: many,
        name: person.name,
        email: person.email,
        phone: person.phone,
        status: 'ACTIVE',
      });
    }
    expect(byCustomer.get(closed.id)).toMatchObject({
      name: null,
      email: null,
      phone: null,
      status: 'CLOSED',
    });
    expect(byCustomer.get(nobody)).toMatchObject({
      name: null,
      email: null,
      phone: null,
      status: null,
    });

    // The names come in one query for the page, never one per member.
    expect(small.count).toBeGreaterThan(0);
    expect(large.count).toBe(small.count);
  });
});

/* ------------------------------------------------------------ price lists */

describe('price lists', () => {
  it('lists, edits, fills and removes a price list', async () => {
    const list = await created(
      post('/price-lists').send({
        code: `COV_${stamp}_PL`,
        name: 'Coverage list',
        priority: 9_500,
        isActive: false,
      }),
    );
    const version = list.version as number;

    const listed = await get('/price-lists').query({ limit: 100 });
    expect(listed.status).toBe(200);
    expect(ids(listed)).toContain(list.id);
    expect(listed.body.meta.total).toBe(
      await prisma.priceList.count({ where: { deletedAt: null } }),
    );

    const edited = await patch(`/price-lists/${list.id}`).send({
      name: 'Coverage list, edited',
      version,
    });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(edited.body.data).toMatchObject({ name: 'Coverage list, edited', version: version + 1 });

    const stale = await patch(`/price-lists/${list.id}`).send({ name: 'Too late', version });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('STALE_RESOURCE');

    const filled = await put(`/price-lists/${list.id}/items`).send({
      items: [
        { productId: chair.id, pricePaise: 4_100_000 },
        { variantId: chair.variantId, minQty: 2, pricePaise: 3_900_000 },
      ],
    });
    expect(filled.status, JSON.stringify(filled.body)).toBe(200);
    expect(filled.body.data).toEqual({ items: 2 });

    const items = await get(`/price-lists/${list.id}/items`);
    expect(items.status).toBe(200);
    expect(items.body.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ productId: chair.id, minQty: 1, pricePaise: 4_100_000 }),
        expect.objectContaining({ variantId: chair.variantId, minQty: 2, pricePaise: 3_900_000 }),
      ]),
    );
    expect(items.body.data).toHaveLength(2);

    // The upload replaces the whole set; it never appends to it.
    const refilled = await put(`/price-lists/${list.id}/items`).send({
      items: [{ productId: chair.id, pricePaise: 4_000_000 }],
    });
    expect(refilled.body.data).toEqual({ items: 1 });
    const replaced = await get(`/price-lists/${list.id}/items`);
    expect(replaced.body.data).toEqual([
      expect.objectContaining({ productId: chair.id, variantId: null, pricePaise: 4_000_000 }),
    ]);

    const unknown = await put('/price-lists/cnosuchlist0000000000000/items').send({
      items: [{ productId: chair.id, pricePaise: 1 }],
    });
    expect(unknown.status).toBe(404);

    const removed = await del(`/price-lists/${list.id}`);
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(ids(await get('/price-lists').query({ limit: 100 }))).not.toContain(list.id);
    expect((await prisma.priceList.findUniqueOrThrow({ where: { id: list.id } })).isActive).toBe(
      false,
    );

    const afterRemoval = await patch(`/price-lists/${list.id}`).send({
      name: 'Gone',
      version: version + 1,
    });
    expect(afterRemoval.status).toBe(404);
  });
});

/* ------------------------------------------------------------ tier prices */

describe('tier prices', () => {
  it('filters the tiers by product, variant and customer group', async () => {
    const trade = await prisma.customerGroup.findUniqueOrThrow({ where: { code: 'TRADE' } });

    const byProduct = await created(
      post('/tier-prices').send({
        productId: chair.id,
        minQty: 7,
        discountBp: 500,
        isActive: false,
      }),
    );
    const byVariant = await created(
      post('/tier-prices').send({
        variantId: chair.variantId,
        customerGroupId: trade.id,
        minQty: 3,
        pricePaise: 1_000_000,
        isActive: false,
      }),
    );

    const forProduct = await get('/tier-prices').query({ productId: chair.id, limit: 100 });
    expect(forProduct.status, JSON.stringify(forProduct.body)).toBe(200);
    expect(ids(forProduct)).toContain(byProduct.id);
    expect(ids(forProduct)).not.toContain(byVariant.id);
    for (const tier of forProduct.body.data as { productId: string }[]) {
      expect(tier.productId).toBe(chair.id);
    }

    const forVariant = await get('/tier-prices').query({ variantId: chair.variantId });
    expect(ids(forVariant)).toEqual([byVariant.id]);

    const forGroup = await get('/tier-prices').query({ customerGroupId: trade.id, limit: 100 });
    expect(ids(forGroup)).toContain(byVariant.id);
    expect(ids(forGroup)).not.toContain(byProduct.id);
    for (const tier of forGroup.body.data as { customerGroupId: string }[]) {
      expect(tier.customerGroupId).toBe(trade.id);
    }
  });

  it('edits and removes a tier, and answers 404 for one that does not exist', async () => {
    const tier = await created(
      post('/tier-prices').send({
        productId: stool.id,
        minQty: 11,
        discountBp: 300,
        isActive: false,
      }),
    );

    const edited = await patch(`/tier-prices/${tier.id}`).send({ minQty: 12, discountBp: 350 });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(edited.body.data).toMatchObject({ id: tier.id, minQty: 12, discountBp: 350 });

    const unknown = await patch('/tier-prices/cnosuchtier0000000000000').send({ minQty: 2 });
    expect(unknown.status).toBe(404);
    expect(unknown.body.error).toMatchObject({
      code: 'NOT_FOUND',
      details: { id: 'cnosuchtier0000000000000' },
    });

    const removed = await del(`/tier-prices/${tier.id}`);
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(ids(await get('/tier-prices').query({ productId: stool.id }))).not.toContain(tier.id);

    const row = await prisma.tierPrice.findUniqueOrThrow({ where: { id: tier.id } });
    expect(row.deletedAt).not.toBeNull();
    expect(row.isActive).toBe(false);
    expect((await patch(`/tier-prices/${tier.id}`).send({ minQty: 13 })).status).toBe(404);
  });
});

/* ---------------------------------------------------------------- coupons */

describe('coupons', () => {
  it('filters the list by name, type, state and live window', async () => {
    const phrase = `Kestrel ${stamp}`;
    const make = (suffix: string, extra: Record<string, unknown>) =>
      created(
        post('/coupons').send({
          code: `CV${stamp}${suffix}`,
          name: `${phrase} ${suffix}`,
          ...extra,
        }),
      );
    await make('LIVE', { type: 'PERCENT', valueBp: 500 });
    await make('OFF', { type: 'FIXED', valuePaise: 10_000, isActive: false });
    await make('LATER', { type: 'PERCENT', valueBp: 100, startsAt: '2031-01-01' });

    const codes = async (query: Record<string, unknown>): Promise<string[]> => {
      const response = await get('/coupons').query({ q: phrase, limit: 100, ...query });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect(response.body.meta.total).toBe(response.body.data.length);
      return (response.body.data as { code: string }[]).map((coupon) => coupon.code).sort();
    };

    expect(await codes({})).toEqual([`CV${stamp}LATER`, `CV${stamp}LIVE`, `CV${stamp}OFF`]);
    expect(await codes({ type: 'FIXED' })).toEqual([`CV${stamp}OFF`]);
    expect(await codes({ isActive: 'false' })).toEqual([`CV${stamp}OFF`]);
    expect(await codes({ isActive: 'true' })).toEqual([`CV${stamp}LATER`, `CV${stamp}LIVE`]);
    expect(await codes({ activeOnly: 'true' })).toEqual([`CV${stamp}LIVE`]);

    // The code matches too, whatever the case it is typed in.
    const byCode = await get('/coupons').query({ q: `cv${stamp.toLowerCase()}off` });
    expect((byCode.body.data as { code: string }[]).map((coupon) => coupon.code)).toEqual([
      `CV${stamp}OFF`,
    ]);

    // Unfiltered, the newest comes first and the total counts every coupon not deleted.
    const newest = await get('/coupons').query({ page: 1, limit: 1 });
    expect(newest.status).toBe(200);
    expect((newest.body.data as { code: string }[]).map((coupon) => coupon.code)).toEqual([
      `CV${stamp}LATER`,
    ]);
    const live = await prisma.coupon.count({ where: { deletedAt: null } });
    expect(live).toBeGreaterThan(3);
    expect(newest.body.meta).toMatchObject({ page: 1, limit: 1, total: live, hasNext: true });
  });

  it('reads a coupon with its redemption counts, rescopes it and removes it', async () => {
    const coupon = await created(
      post('/coupons').send({
        code: `CV${stamp}ONE`,
        name: 'Coverage one',
        type: 'FIXED',
        valuePaise: 25_000,
        appliesTo: { productIds: [chair.id] },
      }),
    );
    await couponRedemptionService.reserve({ couponId: coupon.id, amountPaise: 25_000 });

    const read = await get(`/coupons/${coupon.id}`);
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    expect(read.body.data).toMatchObject({
      code: `CV${stamp}ONE`,
      usedCount: 1,
      redemptions: { reserved: 1, confirmed: 0, released: 0 },
    });

    const rescoped = await patch(`/coupons/${coupon.id}`).send({
      appliesTo: { categoryIds: [chair.categoryId] },
      termsText: 'One per order',
      version: read.body.data.version,
    });
    expect(rescoped.status, JSON.stringify(rescoped.body)).toBe(200);
    expect(rescoped.body.data.termsText).toBe('One per order');
    const stored = async () =>
      JSON.parse(
        (await prisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } })).appliesToJson ??
          'null',
      ) as unknown;
    expect(await stored()).toEqual({ categoryIds: [chair.categoryId] });

    const unscoped = await patch(`/coupons/${coupon.id}`).send({
      appliesTo: null,
      version: rescoped.body.data.version,
    });
    expect(unscoped.status, JSON.stringify(unscoped.body)).toBe(200);
    expect(await stored()).toBeNull();

    const removed = await del(`/coupons/${coupon.id}`);
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    const gone = await get(`/coupons/${coupon.id}`);
    expect(gone.status).toBe(404);
    expect(gone.body.error).toMatchObject({ code: 'NOT_FOUND', details: { id: coupon.id } });
  });
});

/* --------------------------------------------------------- discount rules */

describe('discount rules', () => {
  it('lists, edits and removes a rule', async () => {
    const rule = await created(
      post('/discount-rules').send({
        code: `COV_${stamp}_RULE`,
        name: 'Coverage rule',
        scope: 'LINE',
        priority: 9_000,
        isActive: false,
        conditions: {
          match: 'ALL',
          conditions: [{ field: 'qty', operator: 'GREATER_OR_EQUAL', value: 50 }],
        },
        actions: [{ type: 'PERCENT', valueBp: 100 }],
      }),
    );
    const version = rule.version as number;

    const listed = await get('/discount-rules').query({ limit: 100 });
    expect(listed.status).toBe(200);
    expect(ids(listed)).toContain(rule.id);
    expect(listed.body.meta.total).toBe(
      await prisma.discountRule.count({ where: { deletedAt: null } }),
    );

    const edited = await patch(`/discount-rules/${rule.id}`).send({
      name: 'Coverage rule, edited',
      conditions: {
        match: 'ANY',
        conditions: [{ field: 'qty', operator: 'GREATER_OR_EQUAL', value: 60 }],
      },
      actions: [{ type: 'FIXED', valuePaise: 5_000 }],
      version,
    });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(edited.body.data).toMatchObject({ name: 'Coverage rule, edited', version: version + 1 });
    const row = await prisma.discountRule.findUniqueOrThrow({ where: { id: rule.id } });
    expect(JSON.parse(row.conditionsJson)).toEqual({
      match: 'ANY',
      conditions: [{ field: 'qty', operator: 'GREATER_OR_EQUAL', value: 60 }],
    });
    expect(JSON.parse(row.actionsJson)).toEqual([{ type: 'FIXED', valuePaise: 5_000 }]);

    const stale = await patch(`/discount-rules/${rule.id}`).send({ name: 'Too late', version });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('STALE_RESOURCE');

    const removed = await del(`/discount-rules/${rule.id}`);
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(ids(await get('/discount-rules').query({ limit: 100 }))).not.toContain(rule.id);

    const afterRemoval = await patch(`/discount-rules/${rule.id}`).send({
      name: 'Gone',
      version: version + 1,
    });
    expect(afterRemoval.status).toBe(404);
    expect(afterRemoval.body.error).toMatchObject({ code: 'NOT_FOUND', details: { id: rule.id } });
  });
});

/* --------------------------------------------------------------- shipping */

describe('shipping zones, rates and pincodes', () => {
  const zone = (suffix: string) =>
    created(
      post('/shipping-zones').send({
        code: `COV_${stamp}_${suffix}`,
        name: `Coverage zone ${suffix}`,
        priority: 9_000,
        isActive: false,
      }),
    );

  it('creates, edits and retires a zone and its rate', async () => {
    const created_ = await zone('Z1');

    const zones = await get('/shipping-zones');
    expect(zones.status).toBe(200);
    expect(ids(zones)).toContain(created_.id);

    const renamed = await patch(`/shipping-zones/${created_.id}`).send({
      name: 'Coverage zone, renamed',
      version: created_.version,
    });
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    expect(renamed.body.data).toMatchObject({ name: 'Coverage zone, renamed' });
    const staleZone = await patch(`/shipping-zones/${created_.id}`).send({
      name: 'Too late',
      version: created_.version,
    });
    expect(staleZone.status).toBe(409);

    const rate = await created(
      post('/shipping-rates').send({
        zoneId: created_.id,
        method: 'STANDARD',
        name: 'Coverage rate',
        conditionType: 'PRICE',
        minValue: 0,
        maxValue: 5_000_000,
        basePaise: 49_900,
        freeAbovePaise: 10_000_000,
        etaMinDays: 3,
        etaMaxDays: 6,
        isActive: false,
      }),
    );
    expect(rate).toMatchObject({ perUnitPaise: null, maxValue: 5_000_000, etaMaxDays: 6 });

    const inZone = await get('/shipping-rates').query({ zoneId: created_.id });
    expect(ids(inZone)).toEqual([rate.id]);
    const everywhere = await get('/shipping-rates');
    expect(ids(everywhere)).toContain(rate.id);
    expect(ids(everywhere).length).toBeGreaterThan(1);

    const repriced = await patch(`/shipping-rates/${rate.id}`).send({
      basePaise: 59_900,
      version: rate.version,
    });
    expect(repriced.status, JSON.stringify(repriced.body)).toBe(200);
    expect(repriced.body.data).toMatchObject({ id: rate.id, basePaise: 59_900 });

    expect((await del(`/shipping-rates/${rate.id}`)).status).toBe(200);
    expect(ids(await get('/shipping-rates').query({ zoneId: created_.id }))).toEqual([]);

    expect((await del(`/shipping-zones/${created_.id}`)).status).toBe(200);
    expect(ids(await get('/shipping-zones'))).not.toContain(created_.id);
  });

  it('upserts a pincode by its number, lists it, adds a range and removes the pincode', async () => {
    const home = await zone('Z2');

    const first = await created(
      post('/shipping-pincodes').send({
        zoneId: home.id,
        pincode: '194101',
        city: 'Leh',
        state: 'Ladakh',
        stateCode: 'LA',
        etaMinDays: 6,
        etaMaxDays: 9,
      }),
    );
    expect(first).toMatchObject({ pincode: '194101', city: 'Leh', codAvailable: false });

    const second = await created(
      post('/shipping-pincodes').send({
        zoneId: home.id,
        pincode: '194101',
        city: 'Leh town',
        codAvailable: true,
      }),
    );
    expect(second).toMatchObject({
      id: first.id,
      city: 'Leh town',
      state: null,
      codAvailable: true,
      etaMinDays: null,
    });

    const inZone = await get('/shipping-pincodes').query({ zoneId: home.id });
    expect(ids(inZone)).toEqual([first.id]);
    const everywhere = await get('/shipping-pincodes');
    expect(ids(everywhere)).toContain(first.id);
    expect(ids(everywhere).length).toBeGreaterThan(1);

    const range = await created(
      post('/shipping-pincode-ranges').send({
        zoneId: home.id,
        fromPincode: '194102',
        toPincode: '194199',
        stateCode: 'LA',
      }),
    );
    expect(range).toMatchObject({ zoneId: home.id, fromPincode: '194102', toPincode: '194199' });

    expect((await del(`/shipping-pincodes/${first.id}`)).status).toBe(200);
    expect(ids(await get('/shipping-pincodes').query({ zoneId: home.id }))).toEqual([]);
  });

  it('imports pincodes from CSV text and from an uploaded file, skipping malformed rows', async () => {
    const header = 'pincode,city,state,stateCode,isServiceable,codAvailable,etaMinDays,etaMaxDays';
    const north = await zone('Z3');

    const fromText = await post(`/shipping-zones/${north.id}/pincodes/import`).send({
      csv: [
        header,
        '194201,Leh,Ladakh,LA,true,true,6,9',
        '12345,Too short,,,,,,',
        '',
        '194202,Kargil,Ladakh,LA,false,false,,',
      ].join('\r\n'),
    });
    expect(fromText.status, JSON.stringify(fromText.body)).toBe(200);
    expect(fromText.body.data).toEqual({ imported: 2, skipped: 1 });

    const pins = (codes: string[]) =>
      prisma.shippingPincode.findMany({
        where: { pincode: { in: codes } },
        orderBy: { pincode: 'asc' },
      });
    expect(await pins(['194201', '194202'])).toMatchObject([
      {
        pincode: '194201',
        zoneId: north.id,
        city: 'Leh',
        stateCode: 'LA',
        isServiceable: true,
        codAvailable: true,
        etaMinDays: 6,
        etaMaxDays: 9,
      },
      {
        pincode: '194202',
        zoneId: north.id,
        isServiceable: false,
        codAvailable: false,
        etaMinDays: null,
        etaMaxDays: null,
      },
    ]);

    const south = await zone('Z4');
    const fromFile = await post(`/shipping-zones/${south.id}/pincodes/import`).attach(
      'files',
      Buffer.from(
        [header, '194202,Kargil,Ladakh,LA,true,true,7,10', '194203,Drass,Ladakh,LA,,,,'].join('\n'),
      ),
      'pincodes.csv',
    );
    expect(fromFile.status, JSON.stringify(fromFile.body)).toBe(200);
    expect(fromFile.body.data).toEqual({ imported: 2, skipped: 0 });

    // A pincode already on file moves to the importing zone and keeps its other columns; a blank
    // flag means serviceable without cash on delivery.
    expect(await pins(['194202', '194203'])).toMatchObject([
      { pincode: '194202', zoneId: south.id, isServiceable: false, etaMinDays: null },
      {
        pincode: '194203',
        zoneId: south.id,
        city: 'Drass',
        isServiceable: true,
        codAvailable: false,
        etaMinDays: null,
      },
    ]);
  });
});

/* --------------------------------------------------------------- settings */

describe('pricing settings', () => {
  it('writes several settings in one call and reads them back', async () => {
    const before = await get('/settings');
    expect(before.status).toBe(200);
    expect(before.body.data.shippingTaxRateBp).toBe(1800);
    const badge = before.body.data.showSavingsBadge as boolean;

    const updated = await put('/settings').send({
      showSavingsBadge: !badge,
      defaultPlaceOfSupply: 'KA',
      shippingTaxClassCode: 'GST_12',
    });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    expect(updated.body.data).toMatchObject({
      showSavingsBadge: !badge,
      defaultPlaceOfSupply: 'KA',
      shippingTaxRateBp: 1200,
    });

    const reread = await get('/settings');
    expect(reread.body.data).toMatchObject({
      showSavingsBadge: !badge,
      defaultPlaceOfSupply: 'KA',
      shippingTaxRateBp: 1200,
    });
    const stored = await prisma.appSetting.findUniqueOrThrow({
      where: { key: 'pricing.show_savings_badge' },
    });
    expect(stored.value).toBe(String(!badge));

    const restored = await put('/settings').send({
      showSavingsBadge: badge,
      defaultPlaceOfSupply: before.body.data.defaultPlaceOfSupply,
      shippingTaxClassCode: 'GST_18',
    });
    expect(restored.body.data).toMatchObject({ showSavingsBadge: badge, shippingTaxRateBp: 1800 });
  });
});

/* ---------------------------------------------------------------- explain */

describe('explaining a price', () => {
  it('lists the coupons, tiers, price-list items and rules that can touch a product', async () => {
    const coupon = (suffix: string, appliesTo?: Record<string, string[]>) =>
      created(
        post('/coupons').send({
          code: `CX${stamp}${suffix}`,
          name: `Explain ${suffix}`,
          type: 'PERCENT',
          valueBp: 100,
          ...(appliesTo ? { appliesTo } : {}),
        }),
      );
    await coupon('ALL');
    await coupon('PRD', { productIds: [chair.id] });
    await coupon('CAT', { categoryIds: [chair.categoryId] });
    await coupon('EXC', { excludeProductIds: [chair.id] });
    await coupon('ELS', { productIds: [stool.id] });

    const tier = await created(
      post('/tier-prices').send({
        productId: chair.id,
        minQty: 15,
        discountBp: 700,
        isActive: false,
      }),
    );
    const list = await created(
      post('/price-lists').send({
        code: `COV_${stamp}_EXPL`,
        name: 'Explain list',
        isActive: false,
      }),
    );
    const filled = await put(`/price-lists/${list.id}/items`).send({
      items: [{ variantId: chair.variantId, pricePaise: 3_333_300 }],
    });
    expect(filled.status).toBe(200);
    const rule = await created(
      post('/discount-rules').send({
        code: `COV_${stamp}_EXPLAIN`,
        name: 'Explain rule',
        scope: 'LINE',
        priority: 9_100,
        conditions: {
          match: 'ALL',
          conditions: [{ field: 'qty', operator: 'GREATER_OR_EQUAL', value: 999 }],
        },
        actions: [{ type: 'PERCENT', valueBp: 100 }],
      }),
    );

    const response = await get(`/explain/${chair.id}`);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const explanation = response.body.data;
    expect(explanation).toMatchObject({ productId: chair.id, sku: chair.sku });
    expect(explanation.categoryIds).toContain(chair.categoryId);

    const notes = new Map(
      (explanation.coupons as { code: string; scopeNote: string }[]).map((row) => [
        row.code,
        row.scopeNote,
      ]),
    );
    expect(notes.get(`CX${stamp}ALL`)).toBe('applies to everything');
    expect(notes.get(`CX${stamp}PRD`)).toBe('targeted');
    expect(notes.get(`CX${stamp}CAT`)).toBe('targeted');
    expect(notes.has(`CX${stamp}EXC`)).toBe(false);
    expect(notes.has(`CX${stamp}ELS`)).toBe(false);

    expect(explanation.tiers).toContainEqual({
      id: tier.id,
      minQty: 15,
      pricePaise: null,
      discountBp: 700,
    });
    expect(explanation.priceListItems).toContainEqual(
      expect.objectContaining({
        priceListCode: `COV_${stamp}_EXPL`,
        pricePaise: 3_333_300,
        minQty: 1,
      }),
    );
    expect(explanation.discountRules).toContainEqual({
      id: rule.id,
      code: `COV_${stamp}_EXPLAIN`,
      scope: 'LINE',
      priority: 9_100,
    });
  });

  it('answers 404 for a product that does not exist', async () => {
    const response = await get('/explain/cnosuchproduct00000000000');
    expect(response.status).toBe(404);
    expect(response.body.error).toMatchObject({
      code: 'NOT_FOUND',
      details: { productId: 'cnosuchproduct00000000000' },
    });
  });
});
