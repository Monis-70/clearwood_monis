import type { Prisma } from '@prisma/client';

import type { ImportEntity } from '@shared/enums';
import type { ExportQuery } from '@shared/schemas/catalogAdmin';

import { prisma } from '../config/prisma';

import { notDeleted } from './helpers';

/**
 * A-319 - what each catalog export carries, as one `where` per entity: the export's batches read
 * it and `catalogExportRepository.count` counts it, so a refusal names exactly the rows the file
 * would have held.
 */
const live = (query: ExportQuery) => (query.includeDeleted ? {} : notDeleted);

export const catalogExportWhere = {
  PRODUCT: (query: ExportQuery): Prisma.ProductWhereInput => ({
    ...live(query),
    ...(query.status ? { status: query.status } : {}),
    ...(query.brandId ? { brandId: query.brandId } : {}),
    ...(query.categoryId ? { categories: { some: { categoryId: query.categoryId } } } : {}),
    ...(query.q ? { OR: [{ name: { contains: query.q } }, { sku: { contains: query.q } }] } : {}),
  }),
  VARIANT: (query: ExportQuery): Prisma.ProductVariantWhereInput => ({
    ...live(query),
    ...(query.categoryId
      ? { product: { categories: { some: { categoryId: query.categoryId } } } }
      : {}),
  }),
  CATEGORY: (query: ExportQuery): Prisma.CategoryWhereInput => live(query),
  ATTRIBUTE_VALUE: (query: ExportQuery): Prisma.AttributeValueWhereInput => live(query),
  PRICE_ADJUSTMENT: (query: ExportQuery): Prisma.PriceAdjustmentWhereInput => live(query),
  /** The stock of live variants, whatever the query asks. */
  INVENTORY: (): Prisma.ProductVariantWhereInput => notDeleted,
};

const COUNTS: Record<ImportEntity, (query: ExportQuery) => Promise<number>> = {
  PRODUCT: (query) => prisma.product.count({ where: catalogExportWhere.PRODUCT(query) }),
  VARIANT: (query) => prisma.productVariant.count({ where: catalogExportWhere.VARIANT(query) }),
  CATEGORY: (query) => prisma.category.count({ where: catalogExportWhere.CATEGORY(query) }),
  ATTRIBUTE_VALUE: (query) =>
    prisma.attributeValue.count({ where: catalogExportWhere.ATTRIBUTE_VALUE(query) }),
  PRICE_ADJUSTMENT: (query) =>
    prisma.priceAdjustment.count({ where: catalogExportWhere.PRICE_ADJUSTMENT(query) }),
  INVENTORY: () => prisma.productVariant.count({ where: catalogExportWhere.INVENTORY() }),
};

export const catalogExportRepository = {
  /** How many rows the export of `entity` would carry, before any `limit`. */
  count(entity: ImportEntity, query: ExportQuery): Promise<number> {
    return COUNTS[entity](query);
  },
};
