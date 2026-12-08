import { randomUUID } from 'node:crypto';

import { beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../src/config/prisma';

import { expectError, expectOk, superAdminClient, type AdminClient } from './helpers/adminClient';

/**
 * The attribute dictionary's refusals and bookkeeping over the admin API: a group or an attribute
 * that is still referenced cannot be deleted (and the refusal says what references it), a code
 * cannot be taken twice, a swatch image is counted in the media ledger for exactly as long as a
 * value uses it, and a category resolves the attributes it inherits. This file's database is its
 * own, so the seeded dictionary it reads is never shared with another file.
 */

const TAG = randomUUID()
  .slice(0, 6)
  .toUpperCase()
  .replace(/[^A-Z0-9]/g, 'X');

let api: AdminClient;

beforeAll(async () => {
  api = await superAdminClient(`attribute.coverage.${TAG.toLowerCase()}@clearwood.local`);
});

async function createAttribute(code: string, extra: Record<string, unknown> = {}) {
  return expectOk(
    await api.post('/catalog/attributes', {
      code: `${code}_${TAG}`,
      name: `Coverage ${code.toLowerCase()}`,
      inputType: 'SELECT',
      ...extra,
    }),
    201,
  ) as { id: string; code: string; version: number };
}

async function createCategory(name: string, parentId?: string) {
  return expectOk(
    await api.post('/catalog/categories', {
      name: `${name} ${TAG}`,
      ...(parentId ? { parentId } : {}),
    }),
    201,
  ) as { id: string; slug: string };
}

describe('attribute groups', () => {
  it('lists the groups in their order and refuses to delete one that still holds attributes', async () => {
    const groups = expectOk(await api.get('/catalog/attribute-groups')) as {
      id: string;
      code: string;
      position: number;
    }[];
    expect(groups.map((group) => group.code)).toEqual(
      expect.arrayContaining(['APPEARANCE', 'MATERIAL', 'DIMENSIONS']),
    );
    const positions = groups.map((group) => group.position);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));

    const held = await prisma.attribute.findFirstOrThrow({
      where: { deletedAt: null, groupId: { not: null } },
      select: { groupId: true },
    });
    const attributes = await prisma.attribute.count({
      where: { groupId: held.groupId, deletedAt: null },
    });
    expect(attributes).toBeGreaterThan(0);

    const refused = expectError(
      await api.delete(`/catalog/attribute-groups/${held.groupId}`),
      409,
      'ATTRIBUTE_GROUP_IN_USE',
    );
    expect(refused.details).toEqual({ id: held.groupId, attributes });
    expect(await prisma.attributeGroup.count({ where: { id: held.groupId! } })).toBe(1);
  });

  it('refuses a group code that is already in use', async () => {
    const refused = expectError(
      await api.post('/catalog/attribute-groups', { name: 'Second material', code: 'MATERIAL' }),
      409,
      'CONFLICT',
    );
    expect(refused.details).toEqual({ code: 'MATERIAL', field: 'code' });
    expect(await prisma.attributeGroup.count({ where: { code: 'MATERIAL' } })).toBe(1);
  });
});

describe('the attribute list', () => {
  it('filters by the variant-defining flag', async () => {
    const all = await prisma.attribute.count({ where: { deletedAt: null } });
    const variantDefining = await prisma.attribute.count({
      where: { deletedAt: null, isVariantDefining: true },
    });
    expect(variantDefining).toBeGreaterThan(0);
    expect(variantDefining).toBeLessThan(all);

    const response = await api.get('/catalog/attributes?isVariantDefining=true&limit=100');
    const items = expectOk(response) as { code: string; isVariantDefining: boolean }[];
    expect(response.body.meta.total).toBe(variantDefining);
    expect(items.every((item) => item.isVariantDefining)).toBe(true);
    expect(items.map((item) => item.code)).toContain('COLOUR');
    expect(items.map((item) => item.code)).not.toContain('WOOD_TYPE');
  });

  it('finds attributes by a fragment of their name or code', async () => {
    const items = expectOk(await api.get('/catalog/attributes?q=WOOD&limit=100')) as {
      code: string;
      name: string;
    }[];
    expect(items.map((item) => item.code)).toEqual(
      expect.arrayContaining(['WOOD_TYPE', 'WOOD_FINISH']),
    );
    expect(items.map((item) => item.code)).not.toContain('COLOUR');
    for (const item of items) {
      expect(`${item.code} ${item.name}`.toLowerCase()).toContain('wood');
    }
  });
});

describe('attribute refusals', () => {
  it("refuses to take another attribute's code and leaves the attribute as it was", async () => {
    const attribute = await createAttribute('RENAME');

    const refused = expectError(
      await api.patch(`/catalog/attributes/${attribute.id}`, {
        code: 'COLOUR',
        version: attribute.version,
      }),
      409,
      'CONFLICT',
    );
    expect(refused.details).toEqual({ code: 'COLOUR', field: 'code' });
    const reread = expectOk(await api.get(`/catalog/attributes/${attribute.id}`));
    expect(reread.code).toBe(attribute.code);
    expect(reread.version).toBe(attribute.version);
  });

  it('refuses to delete an attribute that products still describe, naming the usage', async () => {
    const used = await prisma.productAttributeValue.findFirstOrThrow({
      select: { attributeId: true },
    });
    const products = await prisma.productAttributeValue.count({
      where: { attributeId: used.attributeId },
    });
    expect(products).toBeGreaterThan(0);

    const refused = expectError(
      await api.delete(`/catalog/attributes/${used.attributeId}`),
      409,
      'ATTRIBUTE_IN_USE',
    );
    expect(refused.details).toMatchObject({
      attributeId: used.attributeId,
      usage: { products },
    });
    const row = await prisma.attribute.findUniqueOrThrow({ where: { id: used.attributeId } });
    expect(row.deletedAt).toBeNull();
  });
});

describe('a swatch image in the media ledger', () => {
  it('is counted while a value uses it, moved when the value changes it, and released on delete', async () => {
    const [first, second] = await prisma.media.findMany({
      where: { deletedAt: null, status: 'READY' },
      orderBy: { id: 'asc' },
      take: 2,
      select: { id: true },
    });
    expect(second).toBeDefined();
    const usageCount = async (id: string) =>
      (await prisma.media.findUniqueOrThrow({ where: { id } })).usageCount;
    const before = { first: await usageCount(first!.id), second: await usageCount(second!.id) };

    const attribute = await createAttribute('SWATCH', { showInSwatch: true });
    const value = expectOk(
      await api.post(`/catalog/attributes/${attribute.id}/values`, {
        code: 'OAK',
        label: 'Oak',
        swatchMediaId: first!.id,
      }),
      201,
    ) as { id: string; version: number };
    const swatches = () =>
      prisma.mediaUsage.findMany({
        where: { usageType: 'ATTRIBUTE_SWATCH', entityId: value.id },
        select: { mediaId: true, field: true },
      });

    expect(await swatches()).toEqual([{ mediaId: first!.id, field: 'swatchMediaId' }]);
    expect(await usageCount(first!.id)).toBe(before.first + 1);

    const changed = expectOk(
      await api.patch(`/catalog/attribute-values/${value.id}`, {
        swatchMediaId: second!.id,
        version: value.version,
      }),
    );
    expect(changed.swatchMediaId).toBe(second!.id);
    expect(await swatches()).toEqual([{ mediaId: second!.id, field: 'swatchMediaId' }]);
    expect(await usageCount(first!.id)).toBe(before.first);
    expect(await usageCount(second!.id)).toBe(before.second + 1);

    expectOk(await api.delete(`/catalog/attribute-values/${value.id}`));
    expect(await swatches()).toEqual([]);
    expect(await usageCount(second!.id)).toBe(before.second);
    const removed = await prisma.attributeValue.findUniqueOrThrow({ where: { id: value.id } });
    expect(removed.deletedAt).not.toBeNull();
    expect(removed.isActive).toBe(false);
  });
});

describe('category mapping', () => {
  it("resolves a category's own attributes and the ones it inherits from its parent", async () => {
    const parent = await createCategory('Coverage parent');
    const child = await createCategory('Coverage child', parent.id);
    const inherited = await createAttribute('INHERITED');
    const own = await createAttribute('OWN');

    expectOk(
      await api.post(`/catalog/categories/${parent.id}/attributes`, { attributeId: inherited.id }),
      201,
    );
    expectOk(
      await api.post(`/catalog/categories/${child.id}/attributes`, {
        attributeId: own.id,
        isRequired: true,
      }),
      201,
    );

    const resolved = expectOk(
      await api.get(`/catalog/categories/${child.id}/attributes/resolved`),
    ) as { id: string; inheritedFrom: string; isRequiredForCategory: boolean }[];
    const byId = new Map(resolved.map((row) => [row.id, row]));
    expect(byId.get(inherited.id)).toMatchObject({
      inheritedFrom: parent.slug,
      isRequiredForCategory: false,
    });
    expect(byId.get(own.id)).toMatchObject({
      inheritedFrom: child.slug,
      isRequiredForCategory: true,
    });

    const onParent = expectOk(
      await api.get(`/catalog/categories/${parent.id}/attributes/resolved`),
    ) as { id: string }[];
    expect(onParent.map((row) => row.id)).toEqual([inherited.id]);
  });

  it('answers 404 for the resolved attributes of a category that does not exist', async () => {
    const missing = `missing${TAG}`;
    const refused = expectError(
      await api.get(`/catalog/categories/${missing}/attributes/resolved`),
      404,
      'NOT_FOUND',
    );
    expect(refused.details).toEqual({ categoryId: missing });
  });

  it('refuses to unlink an attribute the variants in that category are built on', async () => {
    const built = await prisma.variantAttributeValue.findFirstOrThrow({
      where: { variant: { deletedAt: null, product: { categories: { some: {} } } } },
      select: {
        attributeId: true,
        variant: {
          select: { product: { select: { categories: { select: { categoryId: true } } } } },
        },
      },
    });
    const categoryId = built.variant.product.categories[0]!.categoryId;
    const variants = await prisma.variantAttributeValue.count({
      where: {
        attributeId: built.attributeId,
        variant: { product: { categories: { some: { categoryId } } } },
      },
    });
    expect(variants).toBeGreaterThan(0);
    const linksBefore = await prisma.categoryAttribute.count({
      where: { categoryId, attributeId: built.attributeId },
    });

    const refused = expectError(
      await api.delete(`/catalog/categories/${categoryId}/attributes/${built.attributeId}`),
      409,
      'ATTRIBUTE_IN_USE',
    );
    expect(refused.details).toEqual({ categoryId, attributeId: built.attributeId, variants });
    expect(
      await prisma.categoryAttribute.count({
        where: { categoryId, attributeId: built.attributeId },
      }),
    ).toBe(linksBefore);
  });
});
