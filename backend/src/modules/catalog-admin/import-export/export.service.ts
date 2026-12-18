import type { Response } from 'express';

import type { ImportEntity } from '@shared/enums';
import type { ExportQuery } from '@shared/schemas/catalogAdmin';
import { istDateString } from '@shared/time';

import { env } from '../../../config/env';
import { prisma } from '../../../config/prisma';
import { notDeleted } from '../../../repositories/helpers';
import { clock } from '../../../utils/clock';

import { csvRow, paiseToCsv } from './csv';
import { asCells, inBatches, sendCsv } from './csvDownload';

/**
 * Streaming CSV export. Rows are written as they are read so a 50k-row export never buffers in
 * memory, and every cell goes through escapeCsvValue (formula-injection safe).
 */

export const EXPORT_HEADERS: Record<ImportEntity, string[]> = {
  PRODUCT: [
    'sku',
    'slug',
    'name',
    'productType',
    'status',
    'visibility',
    'brandSlug',
    'taxClassCode',
    'basePriceRupees',
    'compareAtPriceRupees',
    'primaryCategorySlug',
    'categorySlugs',
    'shortDescription',
    'description',
    'warrantyMonths',
    'weightGrams',
    'lengthMm',
    'widthMm',
    'heightMm',
    'seoTitle',
    'seoDescription',
    'searchKeywords',
  ],
  VARIANT: [
    'sku',
    'productSku',
    'name',
    'priceRupees',
    'compareAtPriceRupees',
    'barcode',
    'position',
    'isDefault',
    'isActive',
    'lowStockThreshold',
    'allowBackorder',
    'attributeCodes',
    'attributeValueCodes',
  ],
  CATEGORY: [
    'slug',
    'name',
    'parentSlug',
    'kind',
    'position',
    'isActive',
    'showInMenu',
    'shortDescription',
    'seoTitle',
    'seoDescription',
  ],
  ATTRIBUTE_VALUE: [
    'attributeCode',
    'code',
    'label',
    'position',
    'colorHex',
    'isActive',
    'description',
  ],
  PRICE_ADJUSTMENT: [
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
    // Last, so a reader of the earlier columns by position is not moved (additive).
    'attributeCode',
  ],
  INVENTORY: ['variantSku', 'stockQty', 'reservedQty', 'lowStockThreshold', 'allowBackorder'],
};

/** The IST day the export was taken on, as the admin would write it. */
function filename(entity: ImportEntity): string {
  const stamp = istDateString(clock.now());
  return `clearwood-${entity.toLowerCase().replace('_', '-')}-${stamp}.csv`;
}

export const exportService = {
  headersFor(entity: ImportEntity): string[] {
    return EXPORT_HEADERS[entity];
  },

  /** A header-only CSV the admin can fill in and re-upload. */
  template(entity: ImportEntity): string {
    return csvRow(EXPORT_HEADERS[entity]);
  },

  /**
   * A-150 - the export as a download that is whole or visibly broken: each entity's rows are read
   * a batch of EXPORT_BATCH_ROWS at a time (A-113: never the whole table in memory), the first
   * before anything is sent (`sendCsv`). At most `limit` rows, and never more than EXPORT_MAX_ROWS.
   */
  stream(entity: ImportEntity, query: ExportQuery, res: Response): Promise<number> {
    const limit = Math.min(query.limit ?? env.EXPORT_MAX_ROWS, env.EXPORT_MAX_ROWS);
    return sendCsv(res, {
      filename: filename(entity),
      header: EXPORT_HEADERS[entity],
      batches: EXPORT_BATCHES[entity](query, limit),
    });
  },
};

/** The page after `after` in a fixed order (that order ends with the id). */
const pageAfter = (after: string | null, take: number) => ({
  take,
  ...(after ? { cursor: { id: after }, skip: 1 } : {}),
});

type Batches = (query: ExportQuery, limit: number) => AsyncIterable<unknown[][]>;

const EXPORT_BATCHES: Record<ImportEntity, Batches> = {
  PRODUCT: (query, limit) =>
    asCells(
      inBatches(
        (after, take) =>
          prisma.product.findMany({
            where: {
              ...(query.includeDeleted ? {} : notDeleted),
              ...(query.status ? { status: query.status } : {}),
              ...(query.brandId ? { brandId: query.brandId } : {}),
              ...(query.categoryId
                ? { categories: { some: { categoryId: query.categoryId } } }
                : {}),
              ...(query.q
                ? { OR: [{ name: { contains: query.q } }, { sku: { contains: query.q } }] }
                : {}),
            },
            include: {
              brand: { select: { slug: true } },
              taxClass: { select: { code: true } },
              categories: { include: { category: { select: { slug: true } } } },
            },
            orderBy: [{ sku: 'asc' }, { id: 'asc' }],
            ...pageAfter(after, take),
          }),
        env.EXPORT_BATCH_ROWS,
        limit,
      ),
      (products) =>
        products.map((product) => [
          product.sku,
          product.slug,
          product.name,
          product.productType,
          product.status,
          product.visibility,
          product.brand?.slug ?? '',
          product.taxClass?.code ?? '',
          paiseToCsv(product.basePricePaise),
          paiseToCsv(product.compareAtPricePaise),
          product.categories.find((row) => row.isPrimary)?.category.slug ?? '',
          product.categories.map((row) => row.category.slug).join('|'),
          product.shortDescription,
          product.description,
          product.warrantyMonths,
          product.weightGrams,
          product.lengthMm,
          product.widthMm,
          product.heightMm,
          product.seoTitle,
          product.seoDescription,
          product.searchKeywords,
        ]),
    ),

  VARIANT: (query, limit) =>
    asCells(
      inBatches(
        (after, take) =>
          prisma.productVariant.findMany({
            where: {
              ...(query.includeDeleted ? {} : notDeleted),
              ...(query.categoryId
                ? { product: { categories: { some: { categoryId: query.categoryId } } } }
                : {}),
            },
            include: {
              product: { select: { sku: true } },
              attributeValues: {
                include: {
                  attribute: { select: { code: true } },
                  attributeValue: { select: { code: true } },
                },
              },
            },
            orderBy: [{ sku: 'asc' }, { id: 'asc' }],
            ...pageAfter(after, take),
          }),
        env.EXPORT_BATCH_ROWS,
        limit,
      ),
      (variants) =>
        variants.map((variant) => [
          variant.sku,
          variant.product.sku,
          variant.name,
          paiseToCsv(variant.pricePaise),
          paiseToCsv(variant.compareAtPricePaise),
          variant.barcode,
          variant.position,
          variant.isDefault,
          variant.isActive,
          variant.lowStockThreshold,
          variant.allowBackorder,
          variant.attributeValues.map((row) => row.attribute.code).join('|'),
          variant.attributeValues.map((row) => row.attributeValue.code).join('|'),
        ]),
    ),

  CATEGORY: (query, limit) =>
    asCells(
      inBatches(
        (after, take) =>
          prisma.category.findMany({
            where: query.includeDeleted ? {} : notDeleted,
            include: { parent: { select: { slug: true } } },
            orderBy: [{ depth: 'asc' }, { position: 'asc' }, { id: 'asc' }],
            ...pageAfter(after, take),
          }),
        env.EXPORT_BATCH_ROWS,
        limit,
      ),
      (categories) =>
        categories.map((category) => [
          category.slug,
          category.name,
          category.parent?.slug ?? '',
          category.kind,
          category.position,
          category.isActive,
          category.showInMenu,
          category.shortDescription,
          category.seoTitle,
          category.seoDescription,
        ]),
    ),

  ATTRIBUTE_VALUE: (query, limit) =>
    asCells(
      inBatches(
        (after, take) =>
          prisma.attributeValue.findMany({
            where: query.includeDeleted ? {} : notDeleted,
            include: { attribute: { select: { code: true } } },
            orderBy: [{ attributeId: 'asc' }, { position: 'asc' }, { id: 'asc' }],
            ...pageAfter(after, take),
          }),
        env.EXPORT_BATCH_ROWS,
        limit,
      ),
      (values) =>
        values.map((value) => [
          value.attribute.code,
          value.code,
          value.label,
          value.position,
          value.colorHex,
          value.isActive,
          value.description,
        ]),
    ),

  PRICE_ADJUSTMENT: (query, limit) =>
    asCells(
      inBatches(
        (after, take) =>
          prisma.priceAdjustment.findMany({
            where: query.includeDeleted ? {} : notDeleted,
            orderBy: [{ scope: 'asc' }, { priority: 'asc' }, { id: 'asc' }],
            ...pageAfter(after, take),
          }),
        env.EXPORT_BATCH_ROWS,
        limit,
      ),
      async (rows) => {
        // Only the rows these rules name, never the whole catalog (S7).
        const idsOf = (pick: (row: (typeof rows)[number]) => string | null): string[] => [
          ...new Set(rows.map(pick).filter((id): id is string => id !== null)),
        ];
        const [products, variants, categories, values, attributes] = await Promise.all([
          prisma.product.findMany({
            where: { id: { in: idsOf((row) => row.productId) } },
            select: { id: true, sku: true },
          }),
          prisma.productVariant.findMany({
            where: { id: { in: idsOf((row) => row.variantId) } },
            select: { id: true, sku: true },
          }),
          prisma.category.findMany({
            where: { id: { in: idsOf((row) => row.categoryId) } },
            select: { id: true, slug: true },
          }),
          prisma.attributeValue.findMany({
            where: { id: { in: idsOf((row) => row.attributeValueId) } },
            select: { id: true, code: true, attribute: { select: { code: true } } },
          }),
          prisma.attribute.findMany({
            where: { id: { in: idsOf((row) => row.attributeId) } },
            select: { id: true, code: true },
          }),
        ]);
        const productSku = new Map(products.map((row) => [row.id, row.sku]));
        const variantSku = new Map(variants.map((row) => [row.id, row.sku]));
        const categorySlug = new Map(categories.map((row) => [row.id, row.slug]));
        const valueById = new Map(values.map((row) => [row.id, row]));
        const attributeCode = new Map(attributes.map((row) => [row.id, row.code]));

        return rows.map((row) => {
          const value = row.attributeValueId ? valueById.get(row.attributeValueId) : undefined;
          return [
            row.name,
            row.scope,
            row.adjustmentType,
            row.basis,
            row.priority,
            row.isActive,
            paiseToCsv(row.valuePaise),
            row.valueBp,
            row.productId ? (productSku.get(row.productId) ?? '') : '',
            row.variantId ? (variantSku.get(row.variantId) ?? '') : '',
            row.categoryId ? (categorySlug.get(row.categoryId) ?? '') : '',
            value?.code ?? '',
            row.startsAt,
            row.endsAt,
            // A value code alone may name values of several attributes: its attribute says which.
            value?.attribute.code ??
              (row.attributeId ? (attributeCode.get(row.attributeId) ?? '') : ''),
          ];
        });
      },
    ),

  INVENTORY: (_query, limit) =>
    asCells(
      inBatches(
        (after, take) =>
          prisma.productVariant.findMany({
            where: notDeleted,
            orderBy: [{ sku: 'asc' }, { id: 'asc' }],
            ...pageAfter(after, take),
          }),
        env.EXPORT_BATCH_ROWS,
        limit,
      ),
      (variants) =>
        variants.map((variant) => [
          variant.sku,
          variant.stockQty,
          variant.reservedQty,
          variant.lowStockThreshold,
          variant.allowBackorder,
        ]),
    ),
};
