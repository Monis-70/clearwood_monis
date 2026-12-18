import { Prisma } from '@prisma/client';

import type { AuditAction, AuditSeverity, MediaKind, PublicationState } from '@shared/enums';
import type {
  MerchandisingInput,
  ProductAttributeValuesInput,
  ProductCategoriesInput,
  ProductCreateInput,
  ProductDuplicateInput,
  ProductPublishInput,
  ProductRelationsInput,
  ProductUpdateInput,
} from '@shared/schemas/catalogAdmin';
import type {
  AdminProductDetailDto,
  AdminProductSummaryDto,
  AdminVariantDto,
  CompletenessFactorDto,
  ProductCompletenessDto,
  ProductRelationDto,
  PublishBlockerDto,
} from '@shared/types/catalogAdmin';

import { prisma } from '../../config/prisma';
import { storage } from '../../container';
import { catalogOutbox } from '../../events/catalogOutbox';
import { runInTransaction, type OutboxTx, type RunInTransactionOptions } from '../../events/outbox';
import type { PageResult } from '../../repositories/helpers';
import {
  productRepository,
  type AdminProductQuery,
  type ProductAdminRow,
  type ProductForAdmin,
} from '../../repositories/product.repository';
import { updateVersioned } from '../../repositories/versioned';
import { writeGuardRepository } from '../../repositories/writeGuard.repository';
import { categoryAttributeService } from '../../services/categoryAttribute.service';
import { AppError } from '../../utils/AppError';
import { jsonColumn } from '../../utils/jsonColumn';
import { ensureUniqueSlug, slugify } from '../../utils/slug';
import { mark } from '../../utils/uniqueMark';
import {
  auditService,
  SYSTEM_ACTOR,
  type AuditChanges,
  type StatusActor,
} from '../auth/audit.service';
import { mediaUsageService } from '../media/media-usage.service';

import { catalogCacheService } from './catalogCache.service';
import { slugRedirectService } from './slugRedirect.service';

/**
 * Admin product CRUD, completeness scoring and the publish gate.
 *
 * Publishing is deliberately strict: a live product with a broken image, a deleted category or a
 * zero price is worse than an unpublished one, so every blocker is reported at once and stored on
 * the row so the UI can show them without a second call.
 */

const blockersColumn = jsonColumn<PublishBlockerDto[]>(undefined, 'Product.publishBlockersJson');

/** A-128 - one product write's audit row, stored by the write's own transaction (S1). */
export function auditProduct(
  tx: Prisma.TransactionClient,
  actor: StatusActor,
  entry: {
    action: AuditAction;
    id: string;
    name: string;
    severity?: AuditSeverity;
    changes?: AuditChanges | null;
    meta?: Record<string, unknown>;
  },
): Promise<void> {
  return auditService.recordActionIn(tx, {
    action: entry.action,
    entity: 'Product',
    entityId: entry.id,
    entityLabel: entry.name,
    actor,
    ...(entry.severity ? { severity: entry.severity } : {}),
    changes: entry.changes ?? null,
    meta: entry.meta ?? null,
  });
}

/** A product's category links as a diff reads them: the primary first, then the others in order. */
async function categoryLinksOf(
  tx: Prisma.TransactionClient,
  productId: string,
): Promise<{ primaryCategoryId: string | null; categoryIds: string[] }> {
  const links = await tx.productCategory.findMany({
    where: { productId },
    select: { categoryId: true, isPrimary: true },
    orderBy: [{ isPrimary: 'desc' }, { categoryId: 'asc' }],
  });
  return {
    primaryCategoryId: links.find((link) => link.isPrimary)?.categoryId ?? null,
    categoryIds: links.map((link) => link.categoryId),
  };
}

/**
 * A-129 - the completeness every product write ends with, and the write's announcement (its
 * search document, the storefront caches, the counts it can move), in the caller's transaction.
 */
async function completeAndAnnounce(tx: OutboxTx, productId: string, reason: string): Promise<void> {
  const product = await productRepository.findForAdmin(productId, true, tx);
  if (product) {
    await tx.product.update({
      where: { id: productId },
      data: { completenessScore: computeCompleteness(product).score },
    });
  }
  await catalogOutbox.product(tx, productId, reason);
}

/** Fields that describe *this* product instance rather than its configuration. */
const NON_COPYABLE = [
  'id',
  'sku',
  'slug',
  'status',
  'publishedAt',
  'lastPublishedAt',
  'publishBlockersJson',
  'completenessScore',
  'soldCount',
  'ratingCount',
  'ratingAvgBp',
  'version',
  'createdAt',
  'updatedAt',
  'deletedAt',
] as const;

const COMPLETENESS_FACTORS: {
  key: string;
  label: string;
  weight: number;
  test: (product: ProductForAdmin) => boolean;
}[] = [
  { key: 'name', label: 'Name', weight: 5, test: (p) => p.name.trim().length >= 3 },
  {
    key: 'description',
    label: 'Description of at least 120 characters',
    weight: 15,
    test: (p) => (p.description ?? '').trim().length >= 120,
  },
  {
    key: 'primaryCategory',
    label: 'Primary category',
    weight: 10,
    test: (p) => p.categories.some((row) => row.isPrimary),
  },
  {
    key: 'primaryMedia',
    label: 'Primary image',
    weight: 15,
    test: (p) => p.media.some((row) => row.role === 'PRIMARY'),
  },
  {
    key: 'gallery',
    label: 'At least three gallery images',
    weight: 10,
    test: (p) => p.media.length >= 3,
  },
  { key: 'price', label: 'Base price', weight: 10, test: (p) => p.basePricePaise > 0 },
  { key: 'taxClass', label: 'Tax class', weight: 5, test: (p) => p.taxClassId !== null },
  {
    key: 'variants',
    label: 'At least one active variant',
    weight: 10,
    test: (p) =>
      p.productType === 'SIMPLE' ? true : p.variants.some((variant) => variant.isActive),
  },
  {
    key: 'dimensions',
    label: 'Dimensions',
    weight: 5,
    test: (p) => p.lengthMm !== null && p.widthMm !== null && p.heightMm !== null,
  },
  { key: 'warranty', label: 'Warranty', weight: 5, test: (p) => p.warrantyMonths !== null },
  {
    key: 'seo',
    label: 'SEO title and description',
    weight: 5,
    test: (p) => Boolean(p.seoTitle) && Boolean(p.seoDescription),
  },
  {
    key: 'searchKeywords',
    label: 'Search keywords',
    weight: 5,
    test: (p) => (p.searchKeywords ?? '').trim().length > 0,
  },
];

export function computeCompleteness(product: ProductForAdmin): ProductCompletenessDto {
  const factors: CompletenessFactorDto[] = COMPLETENESS_FACTORS.map((factor) => ({
    key: factor.key,
    label: factor.label,
    weight: factor.weight,
    satisfied: factor.test(product),
  }));

  const total = factors.reduce((sum, factor) => sum + factor.weight, 0);
  const earned = factors.reduce((sum, factor) => (factor.satisfied ? sum + factor.weight : sum), 0);

  return { score: Math.round((earned / total) * 100), factors };
}

function toVariantDto(variant: ProductForAdmin['variants'][number]): AdminVariantDto {
  return {
    id: variant.id,
    productId: variant.productId,
    sku: variant.sku,
    name: variant.name,
    pricePaise: variant.pricePaise,
    compareAtPricePaise: variant.compareAtPricePaise,
    costPricePaise: variant.costPricePaise,
    position: variant.position,
    isDefault: variant.isDefault,
    isActive: variant.isActive,
    stockQty: variant.stockQty,
    reservedQty: variant.reservedQty,
    availableQty: Math.max(0, variant.stockQty - variant.reservedQty),
    stockStatus: variant.stockStatus,
    lowStockThreshold: variant.lowStockThreshold,
    allowBackorder: variant.allowBackorder,
    barcode: variant.barcode,
    weightGrams: variant.weightGrams,
    leadTimeDays: variant.leadTimeDays,
    lengthMm: variant.lengthMm,
    widthMm: variant.widthMm,
    heightMm: variant.heightMm,
    attributeValues: variant.attributeValues.map((row) => ({
      attributeId: row.attributeId,
      attributeValueId: row.attributeValueId,
    })),
    version: variant.version,
    createdAt: variant.createdAt.toISOString(),
    updatedAt: variant.updatedAt.toISOString(),
  };
}

function toRelationDto(relation: ProductForAdmin['relations'][number]): ProductRelationDto {
  return {
    id: relation.id,
    relatedProductId: relation.relatedProductId,
    relatedProductName: relation.relatedProduct.name,
    relatedProductSku: relation.relatedProduct.sku,
    type: relation.type as ProductRelationDto['type'],
    position: relation.position,
  };
}

export function toSummaryDto(product: ProductForAdmin): AdminProductSummaryDto {
  const primaryMedia = product.media.find((row) => row.role === 'PRIMARY');
  return {
    id: product.id,
    sku: product.sku,
    // A deleted product's own slug is a placeholder; show the one it gave up.
    slug: product.deletedSlug ?? product.slug,
    name: product.name,
    status: product.status,
    productType: product.productType,
    visibility: product.visibility,
    brandId: product.brandId,
    taxClassId: product.taxClassId,
    basePricePaise: product.basePricePaise,
    completenessScore: product.completenessScore,
    variantCount: product.variants.length,
    mediaCount: product.media.length,
    totalStock: product.variants.reduce((sum, variant) => sum + variant.stockQty, 0),
    primaryCategoryId: product.categories.find((row) => row.isPrimary)?.categoryId ?? null,
    publishedAt: product.publishedAt?.toISOString() ?? null,
    lastPublishedAt: product.lastPublishedAt?.toISOString() ?? null,
    publication: publicationOf(product),
    isFeatured: product.isFeatured,
    isNewArrival: product.isNewArrival,
    allowCustomization: product.allowCustomization,
    thumbnailUrl: primaryMedia ? storage.url(primaryMedia.media.path) : null,
    createdAt: product.createdAt.toISOString(),
    version: product.version,
    updatedAt: product.updatedAt.toISOString(),
    deletedAt: product.deletedAt?.toISOString() ?? null,
  };
}

/** Where a product stands on the storefront, from the same fields the visibility rule reads. */
export function publicationOf(
  product: { status: string; publishedAt: Date | null; deletedAt: Date | null },
  now = new Date(),
): PublicationState {
  if (product.deletedAt || product.status === 'ARCHIVED') return 'ARCHIVED';
  if (product.status !== 'ACTIVE') return 'DRAFT';
  return product.publishedAt && product.publishedAt.getTime() > now.getTime()
    ? 'SCHEDULED'
    : 'LIVE';
}

/** The admin table row, from the compact list select - no variant or media graph is loaded. */
export function toAdminRowDto(row: ProductAdminRow): AdminProductSummaryDto {
  const thumb = row.media[0]?.media;
  const rendition =
    thumb?.variants.find((variant) => variant.format === 'WEBP') ?? thumb?.variants[0];
  return {
    id: row.id,
    sku: row.sku,
    slug: row.deletedSlug ?? row.slug,
    name: row.name,
    status: row.status,
    productType: row.productType,
    visibility: row.visibility,
    brandId: row.brandId,
    taxClassId: row.taxClassId,
    basePricePaise: row.basePricePaise,
    completenessScore: row.completenessScore,
    variantCount: row.variants.length,
    mediaCount: row._count.media,
    totalStock: row.variants.reduce((sum, variant) => sum + variant.stockQty, 0),
    primaryCategoryId: row.categories[0]?.categoryId ?? null,
    publishedAt: row.publishedAt?.toISOString() ?? null,
    lastPublishedAt: row.lastPublishedAt?.toISOString() ?? null,
    publication: publicationOf(row),
    isFeatured: row.isFeatured,
    isNewArrival: row.isNewArrival,
    allowCustomization: row.allowCustomization,
    thumbnailUrl: rendition ? storage.url(rendition.path) : thumb ? storage.url(thumb.path) : null,
    createdAt: row.createdAt.toISOString(),
    version: row.version,
    updatedAt: row.updatedAt.toISOString(),
    deletedAt: row.deletedAt?.toISOString() ?? null,
  };
}

export function toDetailDto(product: ProductForAdmin): AdminProductDetailDto {
  return {
    ...toSummaryDto(product),
    subtitle: product.subtitle,
    shortDescription: product.shortDescription,
    description: product.description,
    compareAtPricePaise: product.compareAtPricePaise,
    costPricePaise: product.costPricePaise,
    isMadeToOrder: product.isMadeToOrder,
    leadTimeDays: product.leadTimeDays,
    allowCustomization: product.allowCustomization,
    manufacturedInHouse: product.manufacturedInHouse,
    manufacturingNote: product.manufacturingNote,
    warrantyMonths: product.warrantyMonths,
    careInstructions: product.careInstructions,
    assemblyRequired: product.assemblyRequired,
    weightGrams: product.weightGrams,
    lengthMm: product.lengthMm,
    widthMm: product.widthMm,
    heightMm: product.heightMm,
    seatHeightMm: product.seatHeightMm,
    isFeatured: product.isFeatured,
    featuredUntil: product.featuredUntil?.toISOString() ?? null,
    isNewArrival: product.isNewArrival,
    isSpecialCollection: product.isSpecialCollection,
    isBestSeller: product.isBestSeller,
    badgeText: product.badgeText,
    badgeColor: product.badgeColor,
    minOrderQty: product.minOrderQty,
    maxOrderQty: product.maxOrderQty,
    seoTitle: product.seoTitle,
    seoDescription: product.seoDescription,
    seoKeywords: product.seoKeywords,
    searchKeywords: product.searchKeywords,
    categories: product.categories.map((row) => ({
      categoryId: row.categoryId,
      isPrimary: row.isPrimary,
      position: row.position,
    })),
    attributeValues: product.attributeValues.map((row) => ({
      attributeId: row.attributeId,
      attributeValueId: row.attributeValueId,
      valueText: row.valueText,
      valueNumber: row.valueNumber,
      valueBoolean: row.valueBoolean,
      position: row.position,
    })),
    variants: product.variants.map(toVariantDto),
    media: product.media.map((row) => ({
      id: row.id,
      mediaId: row.mediaId,
      role: row.role,
      kind: row.media.kind as MediaKind,
      position: row.position,
      deviceTarget: row.deviceTarget,
      attributeValueId: row.attributeValueId,
      variantId: row.variantId,
      url: storage.url(row.media.path),
      status: row.media.status,
    })),
    relations: product.relations.map(toRelationDto),
    priceAdjustmentIds: [],
    completeness: computeCompleteness(product),
    publishBlockers: blockersColumn.parse(product.publishBlockersJson, []),
  };
}

async function loadOrThrow(
  id: string,
  client: Prisma.TransactionClient = prisma,
): Promise<ProductForAdmin> {
  const product = await productRepository.findForAdmin(id, true, client);
  if (!product) throw AppError.notFound('Product not found', { id });
  return product;
}

/**
 * A-098 (S3) - the publish gate and the write that makes a product live, in one transaction under
 * the product's row lock: an edit that would break the gate (a price, a category, a variant, the
 * trash) either commits first and is seen by the gate, or waits until the product is live. A
 * product in the trash is refused (409 PRODUCT_DELETED) and nothing is written; one with blockers
 * keeps them on its row and is refused (422 PRODUCT_NOT_PUBLISHABLE, the blockers listed).
 * `goLive` writes the product live, in the same transaction.
 */
async function publishUnderLock(
  id: string,
  action: 'publishing' | 'activating',
  goLive: (tx: OutboxTx, product: ProductForAdmin) => Promise<void>,
): Promise<void> {
  const blockers = await productRepository.withProductLock(id, async (tx) => {
    const product = await loadOrThrow(id, tx);
    if (product.deletedAt) {
      throw new AppError(409, 'PRODUCT_DELETED', `Restore this product before ${action} it`, {
        id,
      });
    }

    const found = await gateOf(product, tx);
    if (found.length > 0) {
      await tx.product.update({
        where: { id },
        data: { publishBlockersJson: blockersColumn.serialize(found) },
      });
      return found;
    }
    await goLive(tx, product);
    return [];
  });

  if (blockers.length > 0) {
    throw new AppError(422, 'PRODUCT_NOT_PUBLISHABLE', 'This product cannot be published yet', {
      productId: id,
      blockers,
    });
  }
}

/**
 * Everything that must be true before a product may go live, read with `client` (the publish's own
 * transaction, under the product's lock). All blockers are collected in one pass so the editor can
 * fix them together rather than one 422 at a time.
 */
async function gateOf(
  product: ProductForAdmin,
  client: Prisma.TransactionClient = prisma,
): Promise<PublishBlockerDto[]> {
  const blockers: PublishBlockerDto[] = [];

  const add = (code: string, message: string, field?: string, details?: Record<string, unknown>) =>
    blockers.push({
      code,
      message,
      ...(field ? { field } : {}),
      ...(details ? { details } : {}),
    });

  if (await productRepository.skuExists(product.sku, product.id)) {
    add('DUPLICATE_SKU', `SKU "${product.sku}" is already used by another product`, 'sku');
  }
  if (await productRepository.slugExists(product.slug, product.id)) {
    add('DUPLICATE_SLUG', `Slug "${product.slug}" is already used by another product`, 'slug');
  }

  if (product.basePricePaise <= 0) {
    const anyVariantPriced = product.variants.some(
      (variant) => variant.isActive && (variant.pricePaise ?? 0) > 0,
    );
    if (!anyVariantPriced) {
      add('INVALID_PRICE', 'The effective base price must be greater than zero', 'basePricePaise');
    }
  }

  const primary = product.categories.find((row) => row.isPrimary);
  if (!primary) {
    add('NO_PRIMARY_CATEGORY', 'Choose a primary category', 'categories');
  } else {
    const category = await client.category.findUnique({ where: { id: primary.categoryId } });
    if (!category || category.deletedAt || !category.isActive) {
      add(
        'PRIMARY_CATEGORY_UNAVAILABLE',
        'The primary category is inactive or deleted',
        'categories',
        { categoryId: primary.categoryId },
      );
    }
  }

  if (!product.taxClassId) {
    add('NO_TAX_CLASS', 'Assign a tax class', 'taxClassId');
  } else if (product.taxClass && (!product.taxClass.isActive || product.taxClass.deletedAt)) {
    add('TAX_CLASS_INACTIVE', 'The assigned tax class is inactive', 'taxClassId', {
      taxClassId: product.taxClassId,
    });
  }

  if (product.brandId && product.brand && (!product.brand.isActive || product.brand.deletedAt)) {
    add('BRAND_INACTIVE', 'The assigned brand is inactive', 'brandId', {
      brandId: product.brandId,
    });
  }

  if (product.productType !== 'SIMPLE') {
    const active = product.variants.filter((variant) => variant.isActive);
    if (active.length === 0) {
      add(
        'NO_ACTIVE_VARIANT',
        product.variants.length === 0
          ? 'Add at least one variant'
          : 'Every variant is inactive — activate at least one',
        'variants',
        { variantCount: product.variants.length },
      );
    }
  }

  // Media must exist AND have finished processing, or the storefront would render a broken image.
  if (!product.media.some((row) => row.role === 'PRIMARY')) {
    add('NO_PRIMARY_MEDIA', 'Set a primary image', 'media');
  }
  const brokenMedia = product.media.filter(
    (row) => !row.media || row.media.deletedAt !== null || row.media.status !== 'READY',
  );
  if (brokenMedia.length > 0) {
    add('MEDIA_NOT_READY', 'Some images are missing or still processing', 'media', {
      mediaIds: brokenMedia.map((row) => row.mediaId),
    });
  }

  // Specs must belong to attributes the primary category actually resolves.
  if (primary && product.attributeValues.length > 0) {
    const resolved = await categoryAttributeService.resolveForCategory(primary.categoryId);
    const allowed = new Set(resolved.map((row) => row.id));
    const foreign = product.attributeValues.filter((row) => !allowed.has(row.attributeId));
    if (foreign.length > 0) {
      add(
        'INVALID_CATEGORY_ATTRIBUTES',
        'Some specifications do not belong to the primary category',
        'attributeValues',
        { attributeIds: [...new Set(foreign.map((row) => row.attributeId))] },
      );
    }
  }

  return blockers;
}

/**
 * A product filed under a specific child ("Fabric Sofas") also belongs to its parent "All Sofas"
 * bucket. Exposed so the admin UI can preview the categories it is about to add.
 */
export async function expandCategorySelection(categoryIds: string[]): Promise<string[]> {
  if (categoryIds.length === 0) return [];

  const selected = await prisma.category.findMany({
    where: { id: { in: categoryIds }, deletedAt: null },
    select: { id: true, path: true },
  });

  const ancestorPaths = new Set<string>();
  for (const category of selected) {
    const segments = category.path.split('/');
    for (let index = 1; index < segments.length; index += 1) {
      ancestorPaths.add(segments.slice(0, index).join('/'));
    }
  }

  const allBuckets =
    ancestorPaths.size === 0
      ? []
      : await prisma.category.findMany({
          where: { deletedAt: null, kind: 'ALL', parentId: { not: null } },
          select: { id: true, path: true },
        });

  const extra = allBuckets
    .filter((bucket) => {
      const parentPath = bucket.path.split('/').slice(0, -1).join('/');
      return ancestorPaths.has(parentPath) || ancestorPaths.has(bucket.path);
    })
    .map((bucket) => bucket.id);

  return [...new Set([...categoryIds, ...extra])];
}

/**
 * Contract work stays out of the purchasable catalog: a SERVICE category is a service line whose
 * page opens an enquiry form (its leadFormKey), so no product may be filed under one. Shared by
 * the admin API, bulk actions and CSV import. `fieldFor` names the request key that chose a
 * category (UX-58).
 */
export function assertPurchasableCategories(
  categories: { id: string; kind: string }[],
  fieldFor: (categoryId: string) => string = () => 'categoryIds',
): void {
  const services = categories.filter((category) => category.kind === 'SERVICE');
  if (services.length > 0) {
    throw new AppError(
      422,
      'CATEGORY_NOT_PURCHASABLE',
      'A service category takes enquiries, not products',
      { categoryIds: services.map((category) => category.id), field: fieldFor(services[0]!.id) },
    );
  }
}

/**
 * Rewrites a product's category links inside the caller's transaction. `position` is the
 * product's place in each category's curated order: a category the product already had keeps
 * its position, a new one appends the product at the end. Used by the admin API and CSV import.
 */
export async function writeCategoryLinks(
  tx: Prisma.TransactionClient,
  productId: string,
  requested: string[],
  primaryCategoryId: string,
): Promise<void> {
  const current = await tx.productCategory.findMany({
    where: { productId },
    select: { categoryId: true, position: true },
  });
  const kept = new Map(current.map((row) => [row.categoryId, row.position]));
  const fresh = requested.filter((categoryId) => !kept.has(categoryId));
  const tails =
    fresh.length === 0
      ? []
      : await tx.productCategory.groupBy({
          by: ['categoryId'],
          where: { categoryId: { in: fresh } },
          _max: { position: true },
        });
  const appendAt = new Map(tails.map((row) => [row.categoryId, (row._max.position ?? -1) + 1]));

  await tx.productCategory.deleteMany({ where: { productId } });
  if (requested.length > 0) {
    await tx.productCategory.createMany({
      data: requested.map((categoryId) => ({
        productId,
        categoryId,
        isPrimary: categoryId === primaryCategoryId,
        primaryMark: mark(categoryId === primaryCategoryId),
        position: kept.get(categoryId) ?? appendAt.get(categoryId) ?? 0,
      })),
    });
  }
}

/** A-128 - a product's specs as a diff reads them: `attributeId=value`, in their order. */
async function specsOf(tx: Prisma.TransactionClient, productId: string): Promise<string[]> {
  const rows = await tx.productAttributeValue.findMany({
    where: { productId },
    orderBy: [{ position: 'asc' }, { attributeId: 'asc' }],
  });
  return rows.map(
    (row) =>
      `${row.attributeId}=${row.attributeValueId ?? row.valueText ?? row.valueNumber ?? row.valueBoolean ?? ''}`,
  );
}

/** A-128 - a product's relations as a diff reads them: `TYPE:relatedProductId`, in their order. */
async function relationsOf(tx: Prisma.TransactionClient, productId: string): Promise<string[]> {
  const rows = await tx.productRelation.findMany({
    where: { productId },
    orderBy: [{ type: 'asc' }, { position: 'asc' }, { relatedProductId: 'asc' }],
  });
  return rows.map((row) => `${row.type}:${row.relatedProductId}`);
}

/**
 * A-128 - `writeCategoryLinks` for a staff or bulk write: the links before and after, and the
 * product's name, in its audit row, in the same transaction.
 */
async function writeAuditedCategoryLinks(
  tx: Prisma.TransactionClient,
  productId: string,
  requested: string[],
  primaryCategoryId: string,
  actor: StatusActor,
  meta?: Record<string, unknown>,
): Promise<void> {
  const before = await categoryLinksOf(tx, productId);
  await writeCategoryLinks(tx, productId, requested, primaryCategoryId);
  const after = await categoryLinksOf(tx, productId);
  const product = await tx.product.findUniqueOrThrow({
    where: { id: productId },
    select: { name: true },
  });
  await auditProduct(tx, actor, {
    action: 'UPDATE',
    id: productId,
    name: product.name,
    changes: auditService.diff(before, after),
    meta: { categories: after.categoryIds.length, ...meta },
  });
}

/**
 * A-099 (S3) - how a write of a product's links runs: READ COMMITTED, so deleting the old links
 * locks those rows alone. Under REPEATABLE READ the delete also locked the gaps beside them in the
 * (productId, categoryId) index, which a neighbouring product's new link falls into: two such
 * writes on different products deadlocked (409 WRITE_CONFLICT).
 */
const LINKS_WRITE: RunInTransactionOptions = {
  isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
};

/**
 * A-099 (S3) - a rewrite of a product's category links, in a fixed lock order: the links' guard
 * first (`writeGuard.repository.ts`: the unique-key checks of two rewrites on neighbouring
 * products lock into each other's entries even under READ COMMITTED), then the product's row,
 * then only its own links (the categories are share-locked by the foreign keys).
 */
function withCategoryLinksLock<T>(
  productId: string,
  work: (tx: OutboxTx) => Promise<T>,
): Promise<T> {
  return writeGuardRepository.withGuard(
    'categoryLinks',
    async (tx) => {
      await productRepository.lock(productId, tx);
      return work(tx);
    },
    LINKS_WRITE,
  );
}

/** A-099 - 404 unless the product exists (in the trash too: its links may still be edited). */
async function assertProductExists(productId: string): Promise<void> {
  const product = await prisma.product.findFirst({
    where: { id: productId },
    select: { id: true },
  });
  if (!product) throw AppError.notFound('Product not found', { id: productId });
}

/**
 * The links a categories write asks for: the chosen categories with the "All X" buckets above them,
 * each live and purchasable, else 422 naming the request key that chose the first one in the way.
 * Read before the write's transaction, which then only writes.
 */
async function resolveCategoryLinks(input: ProductCategoriesInput): Promise<string[]> {
  const requested = await expandCategorySelection([input.primaryCategoryId, ...input.categoryIds]);

  const found = await prisma.category.findMany({
    where: { id: { in: requested }, deletedAt: null },
    select: { id: true, kind: true },
  });
  const valid = new Set(found.map((row) => row.id));
  // The request key that chose a category; an "All X" bucket added here answers for the list.
  const fieldFor = (categoryId: string): string => {
    if (categoryId === input.primaryCategoryId) return 'primaryCategoryId';
    const index = input.categoryIds.indexOf(categoryId);
    return index < 0 ? 'categoryIds' : `categoryIds.${index}`;
  };

  const missing = requested.filter((categoryId) => !valid.has(categoryId));
  if (missing.length > 0) {
    throw AppError.validation('Unknown category', {
      categoryIds: missing,
      field: fieldFor(missing[0]!),
    });
  }
  assertPurchasableCategories(found, fieldFor);
  return requested;
}

export const productAdminService = {
  computeCompleteness,
  expandCategorySelection,
  toDetailDto,

  async list(query: AdminProductQuery): Promise<PageResult<AdminProductSummaryDto>> {
    const page = await productRepository.listForAdmin(query);
    return { ...page, items: page.items.map(toAdminRowDto) };
  },

  async get(id: string): Promise<AdminProductDetailDto> {
    return toDetailDto(await loadOrThrow(id));
  },

  async create(
    input: ProductCreateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<AdminProductDetailDto> {
    if (await productRepository.skuExists(input.sku)) {
      throw AppError.conflict('That SKU is already in use', { sku: input.sku, field: 'sku' });
    }

    const slug = await ensureUniqueSlug(productRepository, slugify(input.slug ?? input.name));
    await slugRedirectService.assertSlugFree('PRODUCT', slug, null);

    const { categoryIds, primaryCategoryId, ...fields } = input;
    const links = primaryCategoryId
      ? await resolveCategoryLinks({ primaryCategoryId, categoryIds: categoryIds ?? [] })
      : [];

    // A-099: the product, its category links, its completeness and its announcement are one
    // transaction, so a failure anywhere leaves no product behind and a retry makes exactly one.
    const created = await runInTransaction(async (tx) => {
      const row = await productRepository.create(
        {
          ...fields,
          slug,
          status: 'DRAFT',
          subtitle: fields.subtitle ?? null,
          shortDescription: fields.shortDescription ?? null,
          description: fields.description ?? null,
          brandId: fields.brandId ?? null,
          taxClassId: fields.taxClassId ?? null,
          compareAtPricePaise: fields.compareAtPricePaise ?? null,
          costPricePaise: fields.costPricePaise ?? null,
          leadTimeDays: fields.leadTimeDays ?? null,
          manufacturingNote: fields.manufacturingNote ?? null,
          featuredUntil: fields.featuredUntil ?? null,
          badgeText: fields.badgeText ?? null,
          badgeColor: fields.badgeColor ?? null,
          warrantyMonths: fields.warrantyMonths ?? null,
          careInstructions: fields.careInstructions ?? null,
          weightGrams: fields.weightGrams ?? null,
          lengthMm: fields.lengthMm ?? null,
          widthMm: fields.widthMm ?? null,
          heightMm: fields.heightMm ?? null,
          seatHeightMm: fields.seatHeightMm ?? null,
          maxOrderQty: fields.maxOrderQty ?? null,
          seoTitle: fields.seoTitle ?? null,
          seoDescription: fields.seoDescription ?? null,
          seoKeywords: fields.seoKeywords ?? null,
          searchKeywords: fields.searchKeywords ?? null,
        },
        tx,
      );
      if (primaryCategoryId) await writeCategoryLinks(tx, row.id, links, primaryCategoryId);
      await auditProduct(tx, actor, {
        action: 'CREATE',
        id: row.id,
        name: fields.name,
        meta: { sku: fields.sku, slug },
      });
      await completeAndAnnounce(tx, row.id, 'create');
      return row;
    }, LINKS_WRITE);
    await catalogCacheService.invalidateProduct();

    return this.get(created.id);
  },

  async update(
    id: string,
    input: ProductUpdateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<AdminProductDetailDto> {
    const existing = await loadOrThrow(id);
    const { version, slug: requestedSlug, sku, ...rest } = input;

    if (sku && sku !== existing.sku && (await productRepository.skuExists(sku, id))) {
      throw AppError.conflict('That SKU is already in use', { sku, field: 'sku' });
    }

    let slug = existing.slug;
    if (requestedSlug && slugify(requestedSlug) !== existing.slug) {
      slug = await ensureUniqueSlug(productRepository, slugify(requestedSlug), id);
      await slugRedirectService.assertSlugFree('PRODUCT', slug, id);
    }

    const data: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rest)) {
      if (value !== undefined) data[key] = value;
    }
    if (sku) data.sku = sku;
    if (slug !== existing.slug) data.slug = slug;

    // The edit, its slug's redirect, its completeness and its announcement commit together;
    // A-128: with its audit row, the product as this transaction found it (the version makes it
    // the state replaced).
    await runInTransaction(async (tx) => {
      const before = await tx.product.findUniqueOrThrow({ where: { id } });
      await updateVersioned(tx.product, 'Product', id, version, data);
      if (slug !== existing.slug) {
        await slugRedirectService.recordSlugChange('PRODUCT', id, existing.slug, slug, tx);
      }
      const after = await tx.product.findUniqueOrThrow({ where: { id } });
      await auditProduct(tx, actor, {
        action: 'UPDATE',
        id,
        name: after.name,
        changes: auditService.recordChanges(before, after),
      });
      await completeAndAnnounce(tx, id, 'update');
    });
    await catalogCacheService.invalidateProduct();

    return this.get(id);
  },

  /**
   * Exactly one primary category; "All X" buckets are added automatically. A-099: the links, the
   * completeness they move and the announcement commit together, under the links' guard and the
   * product's lock.
   */
  async setCategories(
    productId: string,
    input: ProductCategoriesInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<AdminProductDetailDto> {
    await assertProductExists(productId);
    const links = await resolveCategoryLinks(input);

    await withCategoryLinksLock(productId, async (tx) => {
      await writeAuditedCategoryLinks(tx, productId, links, input.primaryCategoryId, actor);
      await completeAndAnnounce(tx, productId, 'categories');
    });
    await catalogCacheService.invalidateProduct();

    return this.get(productId);
  },

  /**
   * Writes the category links; `announce` (bulk actions) announces the product with them, in the
   * links' transaction. `position` is the product's place in that category's curated order, so a
   * category the product already had keeps its position and a new one appends it at the end.
   */
  async applyCategories(
    productId: string,
    input: ProductCategoriesInput,
    announce?: string,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<void> {
    await assertProductExists(productId);
    const links = await resolveCategoryLinks(input);

    await withCategoryLinksLock(productId, async (tx) => {
      await writeAuditedCategoryLinks(tx, productId, links, input.primaryCategoryId, actor, {
        bulk: announce ?? null,
      });
      if (announce) await catalogOutbox.product(tx, productId, announce);
    });
  },

  /** The product's current links, primary first - what an additive bulk change starts from. */
  async currentCategories(
    productId: string,
  ): Promise<{ primaryCategoryId: string | null; categoryIds: string[] }> {
    const links = await prisma.productCategory.findMany({
      where: { productId },
      select: { categoryId: true, isPrimary: true },
      orderBy: [{ isPrimary: 'desc' }, { position: 'asc' }],
    });
    return {
      primaryCategoryId: links.find((link) => link.isPrimary)?.categoryId ?? null,
      categoryIds: links.map((link) => link.categoryId),
    };
  },

  /** Merchandising flags and badge; `announce` (bulk actions) announces it in the write. */
  async applyMerchandising(
    productId: string,
    input: MerchandisingInput,
    announce?: string,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<void> {
    const data: Prisma.ProductUpdateManyMutationInput = { version: { increment: 1 } };
    if (input.isFeatured !== undefined) data.isFeatured = input.isFeatured;
    if (input.featuredUntil !== undefined) data.featuredUntil = input.featuredUntil;
    if (input.isNewArrival !== undefined) data.isNewArrival = input.isNewArrival;
    if (input.isBestSeller !== undefined) data.isBestSeller = input.isBestSeller;
    if (input.isSpecialCollection !== undefined) {
      data.isSpecialCollection = input.isSpecialCollection;
    }
    if (input.badgeText !== undefined) data.badgeText = input.badgeText;
    if (input.badgeColor !== undefined) data.badgeColor = input.badgeColor;

    await runInTransaction(async (tx) => {
      const before = await tx.product.findFirst({ where: { id: productId, deletedAt: null } });
      const { count } = await tx.product.updateMany({
        where: { id: productId, deletedAt: null },
        data,
      });
      if (count === 0 || !before) throw AppError.notFound('Product not found', { id: productId });
      const after = await tx.product.findUniqueOrThrow({ where: { id: productId } });
      await auditProduct(tx, actor, {
        action: 'UPDATE',
        id: productId,
        name: after.name,
        changes: auditService.recordChanges(before, after),
        meta: { merchandising: true, bulk: announce ?? null },
      });
      if (announce) await catalogOutbox.product(tx, productId, announce);
    });
  },

  async setAttributeValues(
    productId: string,
    input: ProductAttributeValuesInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<AdminProductDetailDto> {
    const product = await loadOrThrow(productId);

    // Accepting a spec that publishing will then refuse only moves the error somewhere less clear.
    const primary = await prisma.productCategory.findFirst({
      where: { productId, isPrimary: true },
      select: { categoryId: true, category: { select: { name: true } } },
    });
    if (primary && input.values.length > 0) {
      const resolved = await categoryAttributeService.resolveForCategory(primary.categoryId);
      // Specs the product already has stay editable; only newly added foreign ones are refused.
      const stored = await prisma.productAttributeValue.findMany({
        where: { productId },
        select: { attributeId: true },
      });
      const allowed = new Set([
        ...resolved.map((row) => row.id),
        ...stored.map((row) => row.attributeId),
      ]);
      const foreignIds = [
        ...new Set(
          input.values
            .map((row) => row.attributeId)
            .filter((attributeId) => !allowed.has(attributeId)),
        ),
      ];
      if (foreignIds.length > 0) {
        const names = await prisma.attribute.findMany({
          where: { id: { in: foreignIds } },
          select: { name: true },
          orderBy: { name: 'asc' },
        });
        throw new AppError(
          422,
          'INVALID_CATEGORY_ATTRIBUTES',
          `Link ${names.map((row) => `"${row.name}"`).join(', ') || 'these attributes'} to "${primary.category.name}" (or a parent category) before using them here`,
          {
            attributeIds: foreignIds,
            categoryId: primary.categoryId,
            field: `values.${input.values.findIndex((row) => row.attributeId === foreignIds[0])}.attributeId`,
          },
        );
      }
    }

    await runInTransaction(async (tx) => {
      const before = await specsOf(tx, productId);
      await tx.productAttributeValue.deleteMany({ where: { productId } });
      for (const value of input.values) {
        await tx.productAttributeValue.create({
          data: {
            productId,
            attributeId: value.attributeId,
            attributeValueId: value.attributeValueId ?? null,
            valueText: value.valueText ?? null,
            valueNumber: value.valueNumber ?? null,
            valueBoolean: value.valueBoolean ?? null,
            position: value.position,
          },
        });
      }
      // A-128: the specs before and after, in the write's audit row.
      await auditProduct(tx, actor, {
        action: 'UPDATE',
        id: productId,
        name: product.name,
        changes: auditService.diff({ specs: before }, { specs: await specsOf(tx, productId) }),
        meta: { specs: input.values.length },
      });
      await completeAndAnnounce(tx, productId, 'attribute-values');
    });

    await catalogCacheService.invalidateProduct();

    return this.get(productId);
  },

  async setRelations(
    productId: string,
    input: ProductRelationsInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<AdminProductDetailDto> {
    const product = await loadOrThrow(productId);

    // Each refusal names the first relation it is about, by its place in the list (UX-58).
    const at = (index: number) => `relations.${index}.relatedProductId`;
    const self = input.relations.findIndex((relation) => relation.relatedProductId === productId);
    if (self >= 0) {
      throw AppError.validation('A product cannot relate to itself', {
        productId,
        field: at(self),
      });
    }

    // The same product twice under one type is one relation, not two (and not a 500).
    const seen = new Set<string>();
    const repeatedAt: number[] = [];
    const repeated = input.relations.filter((relation, index) => {
      const key = `${relation.type}|${relation.relatedProductId}`;
      if (seen.has(key)) {
        repeatedAt.push(index);
        return true;
      }
      seen.add(key);
      return false;
    });
    if (repeated.length > 0) {
      throw AppError.validation('A product is listed twice under the same relation type', {
        repeated: repeated.map(({ type, relatedProductId }) => ({ type, relatedProductId })),
        field: at(repeatedAt[0]!),
      });
    }

    // A deleted product cannot be curated; a draft or hidden one may be (the storefront skips it).
    const targets = await prisma.product.findMany({
      where: {
        id: { in: input.relations.map((relation) => relation.relatedProductId) },
        deletedAt: null,
      },
      select: { id: true },
    });
    const known = new Set(targets.map((row) => row.id));
    const missing = input.relations
      .map((relation) => relation.relatedProductId)
      .filter((relatedId) => !known.has(relatedId));

    if (missing.length > 0) {
      throw AppError.validation('Unknown related product', {
        productIds: missing,
        field: at(
          input.relations.findIndex((relation) => relation.relatedProductId === missing[0]),
        ),
      });
    }

    // A-099's class: READ COMMITTED (LINKS_WRITE), so deleting the product's relations locks those
    // rows alone, not the gaps beside them a neighbouring product's new relation falls into; and
    // the relations' guard first, so two saves (two products made SIMILAR to each other, or two
    // neighbours each keeping a relation) queue instead of locking into each other's rows.
    await writeGuardRepository.withGuard(
      'productRelations',
      async (tx) => {
        // F4 (A-170) - a save that names the product's version claims it first: another change made
        // since answers 409 STALE_RESOURCE and nothing is written; the version moves by one.
        if (input.version !== undefined) {
          await updateVersioned(tx.product, 'Product', productId, input.version, {});
        }
        const before = await relationsOf(tx, productId);
        await tx.productRelation.deleteMany({ where: { productId } });
        if (input.relations.length > 0) {
          await tx.productRelation.createMany({
            data: input.relations.map((relation) => ({
              productId,
              relatedProductId: relation.relatedProductId,
              type: relation.type,
              position: relation.position,
            })),
          });
        }

        // SIMILAR reads naturally in both directions, so it is mirrored automatically.
        for (const relation of input.relations.filter((row) => row.type === 'SIMILAR')) {
          await tx.productRelation.upsert({
            where: {
              productId_relatedProductId_type: {
                productId: relation.relatedProductId,
                relatedProductId: productId,
                type: 'SIMILAR',
              },
            },
            update: {},
            create: {
              productId: relation.relatedProductId,
              relatedProductId: productId,
              type: 'SIMILAR',
              position: relation.position,
            },
          });
        }
        // A-128: the relations before and after, in the write's audit row.
        await auditProduct(tx, actor, {
          action: 'UPDATE',
          id: productId,
          name: product.name,
          changes: auditService.diff(
            { relations: before },
            { relations: await relationsOf(tx, productId) },
          ),
          meta: { relations: input.relations.length },
        });
        await catalogOutbox.product(tx, productId, 'relations');
      },
      LINKS_WRITE,
    );

    await catalogCacheService.invalidateProduct();
    return this.get(productId);
  },

  /** The blockers that would refuse a publish now (`GET .../publish-blockers`). */
  async publishBlockers(productId: string): Promise<PublishBlockerDto[]> {
    return gateOf(await loadOrThrow(productId));
  },

  async publish(
    id: string,
    input: ProductPublishInput = {},
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<AdminProductDetailDto> {
    await publishUnderLock(id, 'publishing', async (tx, product) => {
      // A future publishAt schedules it: ACTIVE now, visible from then (the one visibility rule).
      // A product published before keeps its date, so republishing never makes it a new arrival
      // (BC-23).
      const now = new Date();
      const previous = product.publishedAt;
      const goLive =
        input.publishAt && input.publishAt.getTime() > now.getTime()
          ? input.publishAt
          : previous && previous.getTime() <= now.getTime()
            ? previous
            : now;
      await tx.product.update({
        where: { id },
        data: {
          status: 'ACTIVE',
          publishedAt: goLive,
          lastPublishedAt: now,
          publishBlockersJson: null,
          version: { increment: 1 },
        },
      });
      await completeAndAnnounce(tx, id, 'publish');
      // A-128: the publication commits with its audit row.
      const published = await tx.product.findUniqueOrThrow({
        where: { id },
        select: { completenessScore: true },
      });
      await auditProduct(tx, actor, {
        action: 'PUBLISH',
        id,
        name: product.name,
        severity: 'NOTICE',
        changes: auditService.diff(
          { status: product.status, publishedAt: product.publishedAt },
          { status: 'ACTIVE', publishedAt: goLive },
        ),
        meta: {
          completeness: published.completenessScore,
          publishedAt: goLive.toISOString(),
          scheduled: goLive.getTime() > now.getTime(),
        },
      });
    });

    await catalogCacheService.invalidateProduct();

    return this.get(id);
  },

  /**
   * Bulk ACTIVATE: the publish gate applies exactly as it does to a single publish, under the same
   * lock - a draft that was never published would otherwise go live with no image or no price. A
   * product that was published before keeps its publishedAt (a scheduled one stays scheduled).
   * `announce`: the batch's reason, written with the activation.
   */
  async activate(id: string, announce?: string, actor: StatusActor = SYSTEM_ACTOR): Promise<void> {
    await publishUnderLock(id, 'activating', async (tx, product) => {
      const now = new Date();
      await tx.product.update({
        where: { id },
        data: {
          status: 'ACTIVE',
          publishedAt: product.publishedAt ?? now,
          ...(product.publishedAt ? {} : { lastPublishedAt: now }),
          publishBlockersJson: null,
          version: { increment: 1 },
        },
      });
      await auditProduct(tx, actor, {
        action: 'PUBLISH',
        id,
        name: product.name,
        severity: 'NOTICE',
        changes: auditService.diff({ status: product.status }, { status: 'ACTIVE' }),
        meta: { bulk: announce ?? null },
      });
      if (announce) await catalogOutbox.product(tx, id, announce);
    });
  },

  /**
   * A-289 (A-098's sibling): under the product's row lock, so a trash meanwhile is seen. A product
   * in the trash is refused (409 PRODUCT_DELETED): it stays ARCHIVED until it is restored.
   */
  async unpublish(id: string, actor: StatusActor = SYSTEM_ACTOR): Promise<AdminProductDetailDto> {
    await productRepository.withProductLock(id, async (tx) => {
      const product = await loadOrThrow(id, tx);
      if (product.deletedAt) {
        throw new AppError(409, 'PRODUCT_DELETED', 'Restore this product before unpublishing it', {
          id,
        });
      }
      const scheduled = product.publishedAt !== null && product.publishedAt.getTime() > Date.now();
      await tx.product.update({
        where: { id },
        // DRAFT alone hides it; a past date stays so a republish keeps it (BC-23). A future date
        // is dropped: nothing is scheduled any more.
        data: {
          status: 'DRAFT',
          ...(scheduled ? { publishedAt: null } : {}),
          version: { increment: 1 },
        },
      });
      await auditProduct(tx, actor, {
        action: 'UNPUBLISH',
        id,
        name: product.name,
        severity: 'NOTICE',
        changes: auditService.diff({ status: product.status }, { status: 'DRAFT' }),
        ...(scheduled ? { meta: { scheduleDropped: true } } : {}),
      });
      await catalogOutbox.product(tx, id, 'unpublish');
    });
    await catalogCacheService.invalidateProduct();
    return this.get(id);
  },

  /**
   * Deep copy for "make another one like this".
   *
   * Copies the business configuration (pricing setup, dimensions, specs, variants, media links,
   * relations, price rules) and nothing that belongs to the original's life in the shop: the copy
   * starts as DRAFT with no publish history, no stock, no reservations and no sales or rating
   * counters. Every SKU and slug is regenerated collision-safely.
   */
  async duplicate(
    id: string,
    input: ProductDuplicateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<AdminProductDetailDto> {
    const source = await loadOrThrow(id);

    const sku = await nextFreeSku(input.sku ?? `${source.sku}-COPY`);
    const name = input.name ?? `${source.name} (copy)`;
    const slug = await ensureUniqueSlug(productRepository, slugify(input.slug ?? name));
    // A-099: as a create does, a slug a redirect still holds for another product is refused.
    await slugRedirectService.assertSlugFree('PRODUCT', slug, null);

    // Read the row without relations: a relation key (even a null one) would turn the create into
    // a checked write and reject the scalar foreign keys we want to copy verbatim.
    const scalars = await prisma.product.findUniqueOrThrow({ where: { id } });

    const copyable: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(scalars)) {
      if ((NON_COPYABLE as readonly string[]).includes(key)) continue;
      copyable[key] = value;
    }

    const adjustments = input.includePriceAdjustments
      ? await prisma.priceAdjustment.findMany({ where: { productId: id, deletedAt: null } })
      : [];

    // A-099: the copy, every part of it, its completeness and its announcement are one
    // transaction: a failure anywhere leaves no half-copied draft, so a retry makes exactly one.
    const created = await runInTransaction(async (tx) => {
      const copy = await tx.product.create({
        data: {
          ...(copyable as Prisma.ProductUncheckedCreateInput),
          sku,
          slug,
          name,
          status: 'DRAFT',
          publishedAt: null,
          lastPublishedAt: null,
          publishBlockersJson: null,
          completenessScore: 0,
          soldCount: 0,
          ratingCount: 0,
          ratingAvgBp: 0,
          version: 0,
        },
        select: { id: true },
      });

      if (source.categories.length > 0) {
        await tx.productCategory.createMany({
          data: source.categories.map((row) => ({
            productId: copy.id,
            categoryId: row.categoryId,
            isPrimary: row.isPrimary,
            primaryMark: mark(row.isPrimary),
            position: row.position,
          })),
        });
      }

      if (source.attributeValues.length > 0) {
        await tx.productAttributeValue.createMany({
          data: source.attributeValues.map((row) => ({
            productId: copy.id,
            attributeId: row.attributeId,
            attributeValueId: row.attributeValueId,
            valueText: row.valueText,
            valueNumber: row.valueNumber,
            valueBoolean: row.valueBoolean,
            position: row.position,
          })),
        });
      }

      const variantIdMap = new Map<string, string>();

      if (input.includeVariants) {
        for (const variant of source.variants) {
          const variantSku = await nextFreeVariantSku(`${variant.sku}-COPY`, tx);
          const variantCopy = await tx.productVariant.create({
            data: {
              productId: copy.id,
              sku: variantSku,
              name: variant.name,
              pricePaise: variant.pricePaise,
              compareAtPricePaise: variant.compareAtPricePaise,
              costPricePaise: variant.costPricePaise,
              weightGrams: variant.weightGrams,
              barcode: null,
              position: variant.position,
              isDefault: variant.isDefault,
              defaultMark: mark(variant.isDefault),
              // Keys depend only on the options, so the copy's are as unique as the source's.
              combinationKey: variant.combinationKey,
              isActive: variant.isActive,
              // Stock belongs to the original: the copy starts empty and gets its own ledger.
              stockQty: 0,
              reservedQty: 0,
              stockStatus: variant.allowBackorder ? 'PREORDER' : 'OUT_OF_STOCK',
              lowStockThreshold: variant.lowStockThreshold,
              allowBackorder: variant.allowBackorder,
              leadTimeDays: variant.leadTimeDays,
              lengthMm: variant.lengthMm,
              widthMm: variant.widthMm,
              heightMm: variant.heightMm,
            },
            select: { id: true },
          });

          variantIdMap.set(variant.id, variantCopy.id);

          if (variant.attributeValues.length > 0) {
            await tx.variantAttributeValue.createMany({
              data: variant.attributeValues.map((row) => ({
                variantId: variantCopy.id,
                attributeId: row.attributeId,
                attributeValueId: row.attributeValueId,
              })),
            });
          }
        }
      }

      if (input.includeMedia && source.media.length > 0) {
        await tx.productMedia.createMany({
          data: source.media.map((row) => ({
            productId: copy.id,
            mediaId: row.mediaId,
            role: row.role,
            primaryMark: mark(row.role === 'PRIMARY'),
            position: row.position,
            altText: row.altText,
            deviceTarget: row.deviceTarget,
            attributeValueId: row.attributeValueId,
            variantId: row.variantId ? (variantIdMap.get(row.variantId) ?? null) : null,
          })),
        });
      }

      if (input.includeRelations && source.relations.length > 0) {
        await tx.productRelation.createMany({
          data: source.relations.map((row) => ({
            productId: copy.id,
            relatedProductId: row.relatedProductId,
            type: row.type,
            position: row.position,
          })),
        });
      }

      for (const adjustment of adjustments) {
        const {
          id: _id,
          createdAt: _createdAt,
          updatedAt: _updatedAt,
          version: _version,
          ...rest
        } = adjustment;
        await tx.priceAdjustment.create({
          data: {
            ...rest,
            productId: copy.id,
            variantId: rest.variantId ? (variantIdMap.get(rest.variantId) ?? null) : null,
          },
        });
      }

      await auditProduct(tx, actor, {
        action: 'CREATE',
        id: copy.id,
        name,
        meta: { duplicatedFrom: id, sku, slug },
      });
      await completeAndAnnounce(tx, copy.id, 'duplicate');
      return copy;
    }, LINKS_WRITE);

    // The usage ledger follows the committed copy (it is not part of the catalogue write).
    if (input.includeMedia) {
      for (const row of source.media) {
        await mediaUsageService.attach({
          mediaId: row.mediaId,
          usageType: 'PRODUCT',
          entityId: created.id,
        });
      }
    }
    await catalogCacheService.invalidateProduct();

    return this.get(created.id);
  },

  async refreshCompleteness(id: string): Promise<number> {
    const product = await productRepository.findForAdmin(id);
    if (!product) return 0;

    const { score } = computeCompleteness(product);
    await prisma.product.update({ where: { id }, data: { completenessScore: score } });
    return score;
  },

  async softDelete(id: string, actor: StatusActor = SYSTEM_ACTOR): Promise<void> {
    const product = await loadOrThrow(id);
    if (product.deletedAt) return;

    await runInTransaction(async (tx) => {
      await productRepository.softDelete(id, product.slug, tx);
      await auditProduct(tx, actor, {
        action: 'DELETE',
        id,
        name: product.name,
        severity: 'WARNING',
        meta: { sku: product.sku, slug: product.slug },
      });
      await catalogOutbox.productRemoved(tx, id);
    });
    await mediaUsageService.detachEntity('PRODUCT', id);
    await catalogCacheService.invalidateProductRemoved();
  },

  /** Takes its old slug back when that is still free, otherwise the next free variant of it. */
  async restore(id: string, actor: StatusActor = SYSTEM_ACTOR): Promise<AdminProductDetailDto> {
    const product = await loadOrThrow(id);
    if (!product.deletedAt) return this.get(id);

    const slug = await ensureUniqueSlug(productRepository, product.deletedSlug ?? product.slug, id);
    await slugRedirectService.assertSlugFree('PRODUCT', slug, id);

    await runInTransaction(async (tx) => {
      await productRepository.restore(id, slug, tx);
      await auditProduct(tx, actor, {
        action: 'RESTORE',
        id,
        name: product.name,
        meta: { slug },
      });
      await catalogOutbox.product(tx, id, 'restore');
    });
    await catalogCacheService.invalidateProduct();
    return this.get(id);
  },

  async hardDelete(id: string): Promise<void> {
    await loadOrThrow(id);
    await mediaUsageService.detachEntity('PRODUCT', id);

    // Price rules reference the product by plain id (no FK), so they must be cleared explicitly
    // or they linger as orphans the pricing engine would still load.
    const variantIds = (
      await prisma.productVariant.findMany({ where: { productId: id }, select: { id: true } })
    ).map((row) => row.id);

    // The rules, the product and its announcement go together (A-129).
    await runInTransaction(async (tx) => {
      await tx.priceAdjustment.deleteMany({
        where: { OR: [{ productId: id }, { variantId: { in: variantIds } }] },
      });
      await tx.tierPrice.deleteMany({
        where: { OR: [{ productId: id }, { variantId: { in: variantIds } }] },
      });
      await tx.priceListItem.deleteMany({
        where: { OR: [{ productId: id }, { variantId: { in: variantIds } }] },
      });

      await productRepository.hardDelete(id, tx);
      await catalogOutbox.productRemoved(tx, id);
    });
    await catalogCacheService.invalidateProductRemoved();
  },
};

/** Appends -2, -3 … until the SKU is free, mirroring ensureUniqueSlug. */
async function nextFreeSku(base: string): Promise<string> {
  let candidate = base;
  let suffix = 2;

  while (await productRepository.skuExists(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

async function nextFreeVariantSku(
  base: string,
  client: Prisma.TransactionClient = prisma,
): Promise<string> {
  let candidate = base;
  let suffix = 2;

  while ((await client.productVariant.count({ where: { sku: candidate } })) > 0) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

export { nextFreeSku, nextFreeVariantSku };
