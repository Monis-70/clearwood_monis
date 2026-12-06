import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { passwordService } from '../src/modules/auth/password.service';

/**
 * The admin's catalog reference data and stock tools end to end over HTTP: attribute groups,
 * attributes and their values, category links, brands, tax classes, category bulk actions and
 * redirects, a product's variants, inventory snapshots and bulk adjustments, price adjustments,
 * import templates and jobs, and the admin user directory. This file's database is its own, so
 * changing seeded rows here touches no other test.
 */

const app = createApp();
const API = '/api/v1';
const TAG = Date.now().toString(36).toUpperCase();
const PASSWORD = 'Sheesham-Teak-2031';

let token = '';
let adminId = '';
const as = {
  get: (url: string) =>
    request(app).get(`${API}/admin${url}`).set('Authorization', `Bearer ${token}`),
  post: (url: string, body: object = {}) =>
    request(app).post(`${API}/admin${url}`).set('Authorization', `Bearer ${token}`).send(body),
  patch: (url: string, body: object) =>
    request(app).patch(`${API}/admin${url}`).set('Authorization', `Bearer ${token}`).send(body),
  delete: (url: string) =>
    request(app).delete(`${API}/admin${url}`).set('Authorization', `Bearer ${token}`),
};

const expectOk = (response: request.Response, status = 200) => {
  expect(response.status, JSON.stringify(response.body)).toBe(status);
  return response.body.data;
};

async function superAdmin(email: string): Promise<string> {
  const role = await prisma.role.findUniqueOrThrow({ where: { code: 'SUPER_ADMIN' } });
  const user = await prisma.adminUser.create({
    data: {
      email,
      name: 'Catalog walk',
      status: 'ACTIVE',
      passwordHash: await passwordService.hash(PASSWORD),
      roles: { create: { roleId: role.id } },
    },
  });
  return user.id;
}

beforeAll(async () => {
  const email = `catalog.walk.${TAG.toLowerCase()}@clearwood.local`;
  adminId = await superAdmin(email);
  const login = await request(app)
    .post(`${API}/admin/auth/login`)
    .send({ email, password: PASSWORD });
  token = expectOk(login).tokens.accessToken as string;
});

describe('attributes', () => {
  it('runs a group, an attribute and its values through their whole life', async () => {
    const group = expectOk(
      await as.post('/catalog/attribute-groups', { name: 'Walk group', code: `WALK_${TAG}` }),
      201,
    );
    expect(
      expectOk(await as.patch(`/catalog/attribute-groups/${group.id}`, { name: 'Walk group 2' }))
        .name,
    ).toBe('Walk group 2');

    const attribute = expectOk(
      await as.post('/catalog/attributes', {
        code: `WALK_FINISH_${TAG}`,
        name: 'Walk finish',
        inputType: 'SELECT',
        groupId: group.id,
      }),
      201,
    );
    const oak = expectOk(
      await as.post(`/catalog/attributes/${attribute.id}/values`, { code: 'OAK', label: 'Oak' }),
      201,
    );
    const teak = expectOk(
      await as.post(`/catalog/attributes/${attribute.id}/values`, { code: 'TEAK', label: 'Teak' }),
      201,
    );
    const oakId = (oak.values ?? [oak]).find((row: { code: string }) => row.code === 'OAK');
    const teakId = (teak.values ?? [teak]).find((row: { code: string }) => row.code === 'TEAK');

    expect(
      expectOk(
        await as.patch(`/catalog/attribute-values/${oakId.id}`, {
          label: 'Oak, natural',
          version: oakId.version,
        }),
      ),
    ).toBeTruthy();
    expectOk(await as.delete(`/catalog/attribute-values/${teakId.id}`));

    expectOk(
      await as.post('/catalog/attributes/reorder', { items: [{ id: attribute.id, position: 3 }] }),
    );
    const renamed = expectOk(
      await as.patch(`/catalog/attributes/${attribute.id}`, {
        name: 'Walk finish, renamed',
        version: attribute.version,
      }),
    );
    expect(renamed.name).toBe('Walk finish, renamed');

    const category = await prisma.category.findFirstOrThrow({ where: { deletedAt: null } });
    expectOk(
      await as.post(`/catalog/categories/${category.id}/attributes`, { attributeId: attribute.id }),
      201,
    );
    expectOk(await as.delete(`/catalog/categories/${category.id}/attributes/${attribute.id}`));
    const linked = await prisma.categoryAttribute.count({
      where: { categoryId: category.id, attributeId: attribute.id },
    });
    expect(linked).toBe(0);

    expectOk(await as.delete(`/catalog/attributes/${attribute.id}`));
    expectOk(await as.delete(`/catalog/attribute-groups/${group.id}`));
    expect((await as.patch(`/catalog/attribute-groups/${group.id}`, { name: 'Gone' })).status).toBe(
      404,
    );
  });
});

describe('brands, tax classes and categories', () => {
  it('creates and deletes a brand and a tax class', async () => {
    expect(Array.isArray(expectOk(await as.get('/catalog/brands?limit=5')))).toBe(true);
    const brand = expectOk(await as.post('/catalog/brands', { name: `Walk brand ${TAG}` }), 201);
    expectOk(await as.delete(`/catalog/brands/${brand.id}`));

    const taxClass = expectOk(
      await as.post('/catalog/tax-classes', {
        code: `WALK_${TAG}`,
        name: 'Walk 12 %',
        rateBp: 1200,
        hsnCode: '9403',
      }),
      201,
    );
    expect(taxClass.rateBp).toBe(1200);
    expectOk(await as.delete(`/catalog/tax-classes/${taxClass.id}`));
  });

  it('answers a category delete impact, a bulk action and its redirects', async () => {
    const category = await prisma.category.findFirstOrThrow({
      where: { deletedAt: null, isActive: true },
    });
    expect(expectOk(await as.get(`/catalog/categories/${category.id}/delete-impact`))).toBeTruthy();
    expectOk(await as.post('/catalog/categories/bulk', { ids: [category.id], action: 'ACTIVATE' }));
    expect(
      Array.isArray(expectOk(await as.get(`/catalog/categories/${category.id}/redirects`))),
    ).toBe(true);
  });
});

describe('a product, its variants and its stock', () => {
  it('reorders variants, changes the default, removes one, and adjusts stock in bulk', async () => {
    const product = await prisma.product.findFirstOrThrow({
      where: { deletedAt: null, variants: { some: {} } },
      include: { variants: { where: { deletedAt: null }, orderBy: { position: 'asc' } } },
      orderBy: { variants: { _count: 'desc' } },
    });
    expect(product.variants.length).toBeGreaterThanOrEqual(2);
    const [first, second] = product.variants;

    expect(Array.isArray(expectOk(await as.get(`/catalog/products/${product.id}/redirects`)))).toBe(
      true,
    );
    expectOk(
      await as.post(`/catalog/products/${product.id}/variants/reorder`, {
        items: [
          { id: second!.id, position: 0 },
          { id: first!.id, position: 1 },
        ],
      }),
    );
    expectOk(await as.post(`/catalog/products/${product.id}/variants/${second!.id}/set-default`));
    const reread = await prisma.productVariant.findUniqueOrThrow({ where: { id: second!.id } });
    expect(reread.isDefault).toBe(true);

    const snapshot = expectOk(await as.get(`/catalog/variants/${first!.id}/inventory/snapshot`));
    expect(snapshot).toBeTruthy();
    const before = await prisma.productVariant.findUniqueOrThrow({ where: { id: first!.id } });
    const adjusted = expectOk(
      await as.post('/catalog/inventory/bulk-adjust', {
        reason: 'CORRECTION',
        items: [
          { variantId: first!.id, delta: 3, note: 'Counted' },
          { sku: first!.sku, delta: -1 },
        ],
      }),
    );
    expect(adjusted).toBeTruthy();
    const after = await prisma.productVariant.findUniqueOrThrow({ where: { id: first!.id } });
    expect(after.stockQty).toBe(before.stockQty + 2);

    expectOk(await as.delete(`/catalog/products/${product.id}/variants/${first!.id}`));
    expect(
      (await prisma.productVariant.findUniqueOrThrow({ where: { id: first!.id } })).deletedAt,
    ).not.toBeNull();
  });
});

describe('price adjustments, import templates and jobs', () => {
  it('lists, creates and edits a price adjustment', async () => {
    const product = await prisma.product.findFirstOrThrow({ where: { deletedAt: null } });
    const created = expectOk(
      await as.post('/catalog/price-adjustments', {
        name: `Walk adjustment ${TAG}`,
        scope: 'PRODUCT',
        adjustmentType: 'FIXED_AMOUNT',
        valuePaise: 10_000,
        productId: product.id,
      }),
      201,
    );
    const listed = expectOk(await as.get(`/catalog/price-adjustments?productId=${product.id}`));
    expect(listed.map((row: { id: string }) => row.id)).toContain(created.id);

    const edited = expectOk(
      await as.patch(`/catalog/price-adjustments/${created.id}`, {
        valuePaise: 20_000,
        version: created.version,
      }),
    );
    expect(edited.valuePaise).toBe(20_000);
  });

  it('serves an import template and lists import jobs', async () => {
    const template = await as.get('/catalog/import/templates/PRODUCT');
    expect(template.status).toBe(200);
    expect(template.headers['content-type']).toMatch(/text\/csv/);
    expect(template.text.split('\n')[0]).toContain('sku');

    expect(Array.isArray(expectOk(await as.get('/catalog/import/jobs')))).toBe(true);
    expect((await as.post('/catalog/import/jobs/missing-job/commit')).status).toBe(404);
  });
});

describe('the admin user directory', () => {
  it('searches admins by name, email and status, and deletes one', async () => {
    const email = `catalog.walk.other.${TAG.toLowerCase()}@clearwood.local`;
    const otherId = await superAdmin(email);

    const found = await as.get(`/users?search=${encodeURIComponent(email)}&status=ACTIVE&limit=5`);
    expect(expectOk(found).map((row: { id: string }) => row.id)).toEqual([otherId]);
    expect(found.body.meta.total).toBe(1);

    expectOk(await as.delete(`/users/${otherId}`));
    const gone = await as.get(`/users?search=${encodeURIComponent(email)}`);
    expect(expectOk(gone)).toEqual([]);
    expect((await as.delete(`/users/${adminId}`)).status).toBe(403);
  });
});
