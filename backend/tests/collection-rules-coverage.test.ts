import { randomUUID } from 'node:crypto';

import type { Prisma } from '@prisma/client';
import { beforeAll, describe, expect, it } from 'vitest';

import type { CollectionRules } from '@shared/schemas/catalogAdmin';

import { prisma } from '../src/config/prisma';
import {
  collectionRulesService,
  compileRules,
} from '../src/modules/storefront/collectionRules.service';
import { AppError } from '../src/utils/AppError';
import { mark } from '../src/utils/uniqueMark';

import { expectError, expectOk, superAdminClient, type AdminClient } from './helpers/adminClient';
import { setStockForVariant } from './helpers/stock';

/**
 * AUTOMATIC collection rules, compiled to a Prisma filter and run on MySQL: every operator and
 * every rule field over the admin preview, the refusals for a value an operator cannot use, the
 * compiler's second refusal of what Zod already refuses, and the evaluation of stored rules that
 * are missing or no longer valid (one at a time, and in the all-collections pass, where one failure
 * never stops the others). Every rule is scoped to this file's products by a tag in their search
 * keywords, so each answer is an exact set; a draft carrying the tag proves only live products are
 * ever matched. This file's database is its own.
 */

const TAG = randomUUID()
  .slice(0, 6)
  .toLowerCase()
  .replace(/[^a-z0-9]/g, 'x');
const DAY = 86_400_000;

type Key = 'oak' | 'walnut' | 'teak' | 'pine';
type Rule = CollectionRules['groups'][number]['rules'][number];

let api: AdminClient;
const id: Record<Key, string> = { oak: '', walnut: '', teak: '', pine: '' };
const category = { root: { id: '', path: '' }, child: { id: '', path: '' }, other: { id: '' } };
const brand = { house: '', signature: '' };
const value = { first: '', second: '' };

const scope: Rule = { field: 'tags', operator: 'CONTAINS', value: TAG };

async function createCategory(name: string, parentId?: string) {
  return expectOk(
    await api.post('/catalog/categories', {
      name: `${name} ${TAG}`,
      ...(parentId ? { parentId } : {}),
    }),
    201,
  ) as { id: string; path: string };
}

async function product(
  key: string,
  data: Partial<Prisma.ProductUncheckedCreateInput> & { categoryId: string },
  variant: Partial<Prisma.ProductVariantUncheckedCreateWithoutProductInput> = {},
): Promise<{ id: string; variantId: string }> {
  const { categoryId, ...fields } = data;
  const created = await prisma.product.create({
    data: {
      sku: `RULECOV-${key}-${TAG}`,
      slug: `rulecov-${key}-${TAG}`,
      name: `Rule coverage ${key} ${TAG}`,
      status: 'ACTIVE',
      visibility: 'PUBLIC',
      publishedAt: new Date(Date.now() - 30 * DAY),
      ...fields,
      categories: { create: { categoryId, isPrimary: true, primaryMark: mark(true) } },
      variants: {
        create: {
          sku: `RULECOV-${key}-${TAG}-V`,
          isDefault: true,
          defaultMark: mark(true),
          stockQty: 0,
          ...variant,
        },
      },
    },
    select: { id: true, variants: { select: { id: true } } },
  });
  return { id: created.id, variantId: created.variants[0]!.id };
}

beforeAll(async () => {
  api = await superAdminClient(`rules.coverage.${TAG}@clearwood.local`);

  const root = await createCategory('Rule root');
  const child = await createCategory('Rule child', root.id);
  const other = await createCategory('Rule other');
  Object.assign(category, { root, child, other });

  const brands = await prisma.brand.findMany({
    where: { slug: { in: ['clearwood', 'clearwood-signature'] } },
    select: { id: true, slug: true },
  });
  brand.house = brands.find((row) => row.slug === 'clearwood')!.id;
  brand.signature = brands.find((row) => row.slug === 'clearwood-signature')!.id;

  const attribute = expectOk(
    await api.post('/catalog/attributes', {
      code: `RULE_TIMBER_${TAG.toUpperCase()}`,
      name: 'Rule timber',
      inputType: 'SELECT',
    }),
    201,
  ) as { id: string };
  for (const code of ['FIRST', 'SECOND'] as const) {
    const created = expectOk(
      await api.post(`/catalog/attributes/${attribute.id}/values`, { code, label: code }),
      201,
    ) as { id: string };
    value[code === 'FIRST' ? 'first' : 'second'] = created.id;
  }

  const oak = await product('oak', {
    categoryId: root.id,
    basePricePaise: 10_000_00,
    brandId: brand.house,
    searchKeywords: `oak teak ${TAG}`,
    attributeValues: { create: { attributeId: attribute.id, attributeValueId: value.first } },
  });
  await setStockForVariant(oak.variantId, 10);

  const walnut = await product(
    'walnut',
    {
      categoryId: root.id,
      basePricePaise: 20_000_00,
      brandId: brand.signature,
      searchKeywords: `walnut ${TAG}`,
    },
    {
      lowStockThreshold: 5,
      attributeValues: { create: { attributeId: attribute.id, attributeValueId: value.second } },
    },
  );
  await setStockForVariant(walnut.variantId, 2);

  const teak = await product('teak', {
    categoryId: child.id,
    basePricePaise: 30_000_00,
    brandId: brand.signature,
    searchKeywords: `teak ${TAG}`,
  });
  await setStockForVariant(teak.variantId, 0);

  const pine = await product('pine', {
    categoryId: other.id,
    basePricePaise: 40_000_00,
    brandId: brand.house,
    searchKeywords: `pine ${TAG}`,
  });
  await setStockForVariant(pine.variantId, 10);

  // Carries the tag and would match most rules, but is not live: it must never be matched.
  await product('draft', {
    categoryId: root.id,
    status: 'DRAFT',
    publishedAt: null,
    basePricePaise: 10_000_00,
    brandId: brand.house,
    searchKeywords: `oak walnut teak ${TAG}`,
  });

  Object.assign(id, { oak: oak.id, walnut: walnut.id, teak: teak.id, pine: pine.id });
});

const ids = (...keys: Key[]) => keys.map((key) => id[key]).sort();

/** What the preview matches for `rule` among this file's products. */
async function matches(rule: Rule): Promise<string[]> {
  const preview = expectOk(
    await api.post('/collections/rules/preview', {
      rules: { match: 'ALL', groups: [{ match: 'ALL', rules: [scope, rule] }] },
      sampleSize: 50,
    }),
  ) as { matched: number; sample: { id: string }[] };
  expect(preview.sample).toHaveLength(preview.matched);
  return preview.sample.map((row) => row.id).sort();
}

describe('comparison operators', () => {
  it('compares numbers: at least, below, at most, between, and not equal', async () => {
    const price = (operator: Rule['operator'], at: Rule['value']) =>
      matches({ field: 'basePricePaise', operator, value: at });

    expect(await price('GREATER_OR_EQUAL', 20_000_00)).toEqual(ids('walnut', 'teak', 'pine'));
    expect(await price('LESS_THAN', 20_000_00)).toEqual(ids('oak'));
    expect(await price('LESS_OR_EQUAL', 20_000_00)).toEqual(ids('oak', 'walnut'));
    expect(await price('BETWEEN', [15_000_00, 30_000_00])).toEqual(ids('walnut', 'teak'));
    expect(await price('NOT_EQUALS', 20_000_00)).toEqual(ids('oak', 'teak', 'pine'));
  });

  it('matches text by fragment and by prefix', async () => {
    expect(await matches({ field: 'searchKeywords', operator: 'CONTAINS', value: 'teak' })).toEqual(
      ids('oak', 'teak'),
    );
    expect(
      await matches({ field: 'searchKeywords', operator: 'STARTS_WITH', value: 'walnut' }),
    ).toEqual(ids('walnut'));
  });

  it('matches a column against a list, and outside it', async () => {
    expect(await matches({ field: 'brandId', operator: 'IN', value: [brand.signature] })).toEqual(
      ids('walnut', 'teak'),
    );
    expect(
      await matches({ field: 'brandId', operator: 'NOT_IN', value: [brand.signature] }),
    ).toEqual(ids('oak', 'pine'));
  });
});

describe('rule fields', () => {
  it('matches categories by id, in and out of a list, and a whole subtree by path', async () => {
    const { root, child, other } = category;
    expect(await matches({ field: 'categoryId', operator: 'IN', value: [child.id] })).toEqual(
      ids('teak'),
    );
    expect(await matches({ field: 'categoryId', operator: 'EQUALS', value: root.id })).toEqual(
      ids('oak', 'walnut'),
    );
    expect(await matches({ field: 'categoryId', operator: 'NOT_IN', value: [root.id] })).toEqual(
      ids('teak', 'pine'),
    );
    expect(await matches({ field: 'categoryId', operator: 'NOT_EQUALS', value: other.id })).toEqual(
      ids('oak', 'walnut', 'teak'),
    );
    expect(await matches({ field: 'categoryPath', operator: 'EQUALS', value: root.path })).toEqual(
      ids('oak', 'walnut', 'teak'),
    );
    expect(
      await matches({ field: 'categoryPath', operator: 'EQUALS', value: category.child.path }),
    ).toEqual(ids('teak'));
  });

  it('matches an attribute value held by the product or by a live variant', async () => {
    const { first, second } = value;
    expect(
      await matches({ field: 'attributeValueId', operator: 'IN', value: [first, second] }),
    ).toEqual(ids('oak', 'walnut'));
    expect(await matches({ field: 'attributeValueId', operator: 'EQUALS', value: second })).toEqual(
      ids('walnut'),
    );
    expect(
      await matches({ field: 'attributeValueId', operator: 'NOT_IN', value: [first] }),
    ).toEqual(ids('walnut', 'teak', 'pine'));
    expect(
      await matches({ field: 'attributeValueId', operator: 'NOT_EQUALS', value: second }),
    ).toEqual(ids('oak', 'teak', 'pine'));
  });

  it("matches a variant's stock status, one or several", async () => {
    expect(
      await matches({
        field: 'stockStatus',
        operator: 'IN',
        value: ['LOW_STOCK', 'OUT_OF_STOCK'],
      }),
    ).toEqual(ids('walnut', 'teak'));
    expect(await matches({ field: 'stockStatus', operator: 'EQUALS', value: 'IN_STOCK' })).toEqual(
      ids('oak', 'pine'),
    );
  });

  it('matches any group when the tree asks for ANY', async () => {
    const preview = expectOk(
      await api.post('/collections/rules/preview', {
        rules: {
          match: 'ANY',
          groups: [
            {
              match: 'ALL',
              rules: [scope, { field: 'basePricePaise', operator: 'LESS_THAN', value: 15_000_00 }],
            },
            {
              match: 'ALL',
              rules: [scope, { field: 'searchKeywords', operator: 'STARTS_WITH', value: 'pine' }],
            },
          ],
        },
        sampleSize: 50,
      }),
    ) as { matched: number; sample: { id: string }[] };
    expect(preview.matched).toBe(2);
    expect(preview.sample.map((row) => row.id).sort()).toEqual(ids('oak', 'pine'));
  });
});

describe('a value an operator cannot use', () => {
  it('is refused with 422 and the value that was wrong', async () => {
    const refused = async (rule: Rule, message: string, wrong: unknown) => {
      const error = expectError(
        await api.post('/collections/rules/preview', {
          rules: { match: 'ALL', groups: [{ match: 'ALL', rules: [scope, rule] }] },
        }),
        422,
        'VALIDATION_ERROR',
      );
      expect(error.message).toBe(message);
      expect(error.details).toEqual({ value: wrong });
    };

    await refused(
      { field: 'basePricePaise', operator: 'GREATER_THAN', value: 'cheap' },
      'This operator needs a number',
      'cheap',
    );
    await refused(
      { field: 'basePricePaise', operator: 'BETWEEN', value: ['low', 'high'] },
      'This operator needs a number',
      'low',
    );
    await refused(
      { field: 'basePricePaise', operator: 'IN', value: 5 },
      'This operator needs a list of values',
      5,
    );
    await refused(
      { field: 'searchKeywords', operator: 'CONTAINS', value: 5 },
      'This operator needs a string',
      5,
    );
    await refused(
      { field: 'categoryPath', operator: 'EQUALS', value: 7 },
      'This operator needs a string',
      7,
    );
  });

  it('is refused by the compiler too when an operator or a field is outside the DSL', () => {
    const context = { now: new Date(), newArrivalSince: null };
    const compile = (rule: Record<string, unknown>) => () =>
      compileRules(
        { match: 'ALL', groups: [{ match: 'ALL', rules: [rule as unknown as Rule] }] },
        context,
      );

    const caught = (run: () => unknown): unknown => {
      try {
        run();
      } catch (error) {
        return error;
      }
      throw new Error('expected the compiler to refuse');
    };

    const operator = caught(compile({ field: 'basePricePaise', operator: 'LIKE', value: 5 }));
    expect(operator).toBeInstanceOf(AppError);
    expect(operator).toMatchObject({
      statusCode: 422,
      code: 'VALIDATION_ERROR',
      message: 'Unsupported operator "LIKE"',
    });

    const field = caught(compile({ field: 'costPricePaise', operator: 'IN', value: [1] }));
    expect(field).toBeInstanceOf(AppError);
    expect(field).toMatchObject({
      statusCode: 422,
      code: 'VALIDATION_ERROR',
      message: 'Unsupported rule field "costPricePaise"',
    });
  });
});

describe('evaluating stored rules', () => {
  const collection = { valid: '', invalid: '', unreadable: '', empty: '', manual: '' };

  beforeAll(async () => {
    const create = async (name: string, body: Record<string, unknown>) =>
      (
        expectOk(
          await api.post('/catalog/collections', { name: `${name} ${TAG}`, ...body }),
          201,
        ) as { id: string }
      ).id;
    const rules = {
      match: 'ALL',
      groups: [
        {
          match: 'ALL',
          rules: [scope, { field: 'basePricePaise', operator: 'LESS_OR_EQUAL', value: 20_000_00 }],
        },
      ],
    };

    collection.valid = await create('Rules valid', { type: 'AUTOMATIC', rules });
    collection.invalid = await create('Rules invalid', { type: 'AUTOMATIC', rules });
    collection.unreadable = await create('Rules unreadable', { type: 'AUTOMATIC', rules });
    collection.empty = await create('Rules empty', { type: 'AUTOMATIC', rules });
    collection.manual = await create('Rules manual', { type: 'MANUAL' });

    // Rows the API would refuse today, as an older release or a hand edit could have left them.
    await prisma.collection.update({
      where: { id: collection.invalid },
      data: { rulesJson: JSON.stringify({ match: 'ALL', groups: [] }) },
    });
    await prisma.collection.update({
      where: { id: collection.unreadable },
      data: { rulesJson: '{"match": "ALL", "groups": [' },
    });
    await prisma.collection.update({
      where: { id: collection.empty },
      data: { rulesJson: null },
    });
  });

  it('materialises valid rules and refuses missing, unreadable or invalid ones', async () => {
    const members = await prisma.collectionProduct.findMany({
      where: { collectionId: collection.valid },
      select: { productId: true },
    });
    expect(members.map((row) => row.productId).sort()).toEqual(ids('oak', 'walnut'));

    const evaluated = expectOk(await api.post(`/collections/${collection.valid}/evaluate`));
    expect(evaluated).toMatchObject({
      collectionId: collection.valid,
      matched: 2,
      added: 0,
      removed: 0,
      kept: 2,
    });

    const invalid = expectError(
      await api.post(`/collections/${collection.invalid}/evaluate`),
      422,
      'VALIDATION_ERROR',
    );
    expect(invalid.message).toBe('The stored collection rules are not valid');
    expect((invalid.details as { issues: unknown[] }).issues.length).toBeGreaterThan(0);

    for (const broken of [collection.unreadable, collection.empty]) {
      const missing = expectError(
        await api.post(`/collections/${broken}/evaluate`),
        400,
        'COLLECTION_RULES_MISSING',
      );
      expect(missing.details).toEqual({ collectionId: broken });
    }

    const manual = expectError(
      await api.post(`/collections/${collection.manual}/evaluate`),
      400,
      'COLLECTION_NOT_AUTOMATIC',
    );
    expect(manual.details).toEqual({ collectionId: collection.manual, type: 'MANUAL' });

    expectError(await api.post(`/collections/missing${TAG}/evaluate`), 404, 'NOT_FOUND');
  });

  it('evaluates every stored rule set in one pass, reporting each failure without stopping', async () => {
    const stored = await prisma.collection.findMany({
      where: { type: 'AUTOMATIC', deletedAt: null, rulesJson: { not: null } },
      select: { id: true },
    });
    const failed: { collectionId: string; error: unknown }[] = [];
    const progress: [number, number][] = [];
    let keptAlive = 0;

    const results = await collectionRulesService.evaluateAll({
      failed: (collectionId, error) => failed.push({ collectionId, error }),
      progress: async (processed, total) => {
        progress.push([processed, total]);
      },
      keepAlive: async () => {
        keptAlive += 1;
      },
    });

    expect(failed.map((row) => row.collectionId).sort()).toEqual(
      [collection.invalid, collection.unreadable].sort(),
    );
    const codes = new Map(
      failed.map((row) => [row.collectionId, (row.error as AppError).code] as const),
    );
    expect(codes.get(collection.invalid)).toBe('VALIDATION_ERROR');
    expect(codes.get(collection.unreadable)).toBe('COLLECTION_RULES_MISSING');

    expect(stored.length).toBeGreaterThan(2);
    expect(progress).toEqual(stored.map((_, index) => [index + 1, stored.length]));
    expect(keptAlive).toBe(stored.length);
    expect(results).toHaveLength(stored.length - 2);
    expect(results.find((row) => row.collectionId === collection.valid)).toMatchObject({
      matched: 2,
      kept: 2,
    });
    expect(results.map((row) => row.collectionId)).not.toContain(collection.empty);
  });
});
