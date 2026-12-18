import type { Prisma } from '@prisma/client';

import { MEDIA_ROLES_BY_KIND, isMediaKind, type DeviceTarget, type MediaRole } from '@shared/enums';
import type {
  ProductMediaAttachInput,
  ProductMediaReorderInput,
  ProductMediaUpdateInput,
} from '@shared/schemas/media';
import type { ProductMediaItemDto } from '@shared/types/media';

import { env } from '../../config/env';
import { prisma } from '../../config/prisma';
import { mediaRepository } from '../../repositories/media.repository';
import { productRepository } from '../../repositories/product.repository';
import {
  productMediaRepository,
  type ProductMediaWithMedia,
} from '../../repositories/productMedia.repository';
import { AppError } from '../../utils/AppError';
import { mark } from '../../utils/uniqueMark';
import { auditService, SYSTEM_ACTOR, type StatusActor } from '../auth/audit.service';
import { catalogCacheService } from '../catalog-admin/catalogCache.service';
import { productAdminService } from '../catalog-admin/product.admin.service';

import { supportsRenditions } from './image.processor';
import { toMediaDto } from './media.service';
import { mediaUsageService, type UsageRef } from './media-usage.service';

/**
 * Product gallery membership. Every attach/detach also writes a MediaUsage row, which is what makes
 * a hard delete safe. Exactly one PRIMARY per product is enforced here, not hoped for.
 */

function toDto(row: ProductMediaWithMedia): ProductMediaItemDto {
  return {
    id: row.id,
    mediaId: row.mediaId,
    role: row.role as MediaRole,
    position: row.position,
    altText: row.altText,
    deviceTarget: row.deviceTarget as DeviceTarget,
    attributeValueId: row.attributeValueId,
    variantId: row.variantId,
    media: toMediaDto(row.media),
  };
}

/** The attribute value must belong to an attribute the product actually uses. */
async function assertAttributeValueBelongs(
  productId: string,
  attributeValueId: string,
  field: string,
): Promise<void> {
  const value = await prisma.attributeValue.findUnique({
    where: { id: attributeValueId },
    select: { id: true, attributeId: true },
  });
  if (!value) throw AppError.validation('Unknown attribute value', { attributeValueId, field });

  const [onProduct, onVariant] = await Promise.all([
    prisma.productAttributeValue.count({ where: { productId, attributeId: value.attributeId } }),
    prisma.variantAttributeValue.count({
      where: { attributeId: value.attributeId, variant: { productId } },
    }),
  ]);

  if (onProduct + onVariant === 0) {
    throw AppError.validation('That attribute is not used by this product', {
      attributeValueId,
      attributeId: value.attributeId,
      field,
    });
  }
}

async function assertVariantBelongs(
  productId: string,
  variantId: string,
  field: string,
): Promise<void> {
  const variant = await prisma.productVariant.findUnique({
    where: { id: variantId },
    select: { productId: true },
  });

  if (!variant || variant.productId !== productId) {
    throw AppError.validation('That variant belongs to a different product', { variantId, field });
  }
}

/**
 * `field` is where the role was sent: `role`, or `items.N.role` when attaching (UX-58). The roles a
 * kind can fill are the shared map (BC-73), so the admin offers exactly what this accepts: anything
 * else renders broken on the storefront (a PDF as the primary image of every card).
 */
function assertKindFitsRole(
  media: { id: string; kind: string },
  role: MediaRole,
  field = 'role',
): void {
  const allowed: readonly MediaRole[] = isMediaKind(media.kind)
    ? MEDIA_ROLES_BY_KIND[media.kind]
    : [];
  if (allowed.includes(role)) return;
  throw new AppError(
    422,
    'MEDIA_KIND_NOT_ALLOWED',
    `A ${media.kind.toLowerCase()} cannot be the product's ${role.toLowerCase().replace('_', ' ')}`,
    { mediaId: media.id, kind: media.kind, role, allowedRoles: allowed, field },
  );
}

/** Product galleries need raster images of at least MIN_PRODUCT_IMAGE_DIMENSION on the shortest side. */
function assertProductImageSize(
  media: {
    id: string;
    kind: string;
    mimeType: string;
    width: number | null;
    height: number | null;
  },
  field: string,
): void {
  const min = env.MIN_PRODUCT_IMAGE_DIMENSION;
  if (min <= 0 || media.kind !== 'IMAGE' || !supportsRenditions(media.mimeType)) return;
  if (!media.width || !media.height) return;
  if (Math.min(media.width, media.height) >= min) return;
  throw new AppError(
    422,
    'IMAGE_TOO_SMALL',
    `That image is ${media.width} × ${media.height} px; product images need at least ${min} px on the shortest side`,
    { mediaId: media.id, width: media.width, height: media.height, minDimension: min, field },
  );
}

export const productMediaService = {
  async list(productId: string): Promise<ProductMediaItemDto[]> {
    const rows = await productMediaRepository.findForProduct(productId);
    return rows.map(toDto);
  },

  async attach(
    productId: string,
    input: ProductMediaAttachInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<ProductMediaItemDto[]> {
    const product = await prisma.product.findFirst({
      where: { id: productId, deletedAt: null },
      select: { id: true, name: true },
    });
    if (!product) throw AppError.notFound('Product not found', { productId });

    // All or nothing: every refusal is raised before the first write.
    const assets: NonNullable<Awaited<ReturnType<typeof mediaRepository.findById>>>[] = [];
    const listed = new Set<string>();
    for (const [index, item] of input.items.entries()) {
      const media = await mediaRepository.findById(item.mediaId);
      if (!media) {
        throw AppError.notFound('Media not found', {
          mediaId: item.mediaId,
          field: `items.${index}.mediaId`,
        });
      }
      assertKindFitsRole(media, item.role, `items.${index}.role`);
      assertProductImageSize(media, `items.${index}.mediaId`);

      if (item.attributeValueId) {
        await assertAttributeValueBelongs(
          productId,
          item.attributeValueId,
          `items.${index}.attributeValueId`,
        );
      }
      if (item.variantId) {
        await assertVariantBelongs(productId, item.variantId, `items.${index}.variantId`);
      }

      const key = [item.mediaId, item.attributeValueId ?? '', item.variantId ?? ''].join('|');
      if (listed.has(key)) {
        throw AppError.conflict('That image is listed twice for the same option and variant', {
          mediaId: item.mediaId,
          field: `items.${index}.mediaId`,
        });
      }
      listed.add(key);
      assets.push(media);
    }

    // One transaction under the product lock: the rows are written together or not at all, and
    // an image attached meanwhile by another request is seen here.
    const rows = await productRepository.withProductLock(productId, async (tx) => {
      for (const [index, item] of input.items.entries()) {
        const existing = await productMediaRepository.findExisting(
          productId,
          item.mediaId,
          item.attributeValueId ?? null,
          item.variantId ?? null,
          tx,
        );
        if (existing) {
          throw AppError.conflict('That image is already attached to this product', {
            mediaId: item.mediaId,
            field: `items.${index}.mediaId`,
          });
        }
      }

      let nextPosition = await productMediaRepository.maxPosition(productId, tx);
      const created: ProductMediaWithMedia[] = [];
      for (const [index, item] of input.items.entries()) {
        nextPosition += 1;
        const isPrimary = item.role === 'PRIMARY';
        if (isPrimary) await productMediaRepository.demoteOtherPrimaries(productId, null, tx);
        created.push(
          await productMediaRepository.create(
            {
              productId,
              mediaId: item.mediaId,
              role: item.role,
              primaryMark: mark(isPrimary),
              position: item.position ?? nextPosition,
              altText: item.altText ?? assets[index]!.altText ?? null,
              deviceTarget: item.deviceTarget,
              attributeValueId: item.attributeValueId ?? null,
              variantId: item.variantId ?? null,
            },
            tx,
          ),
        );
      }
      // A-128: the gallery change commits with the product's audit row.
      await auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity: 'Product',
        entityId: productId,
        entityLabel: product.name,
        actor,
        meta: { gallery: 'attach', mediaIds: created.map((row) => row.mediaId) },
      });
      return created;
    });

    for (const row of rows) {
      await mediaUsageService.attach(galleryUsage(productId, row.mediaId, row.variantId));
    }

    await invalidateGallery(productId);
    return rows.map(toDto);
  },

  async update(
    productId: string,
    id: string,
    input: ProductMediaUpdateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<ProductMediaItemDto> {
    const existing = await productMediaRepository.findById(id);
    if (!existing || existing.productId !== productId) {
      throw AppError.notFound('Gallery item not found', { id });
    }

    if (input.role !== undefined) assertKindFitsRole(existing.media, input.role);
    if (input.attributeValueId) {
      await assertAttributeValueBelongs(productId, input.attributeValueId, 'attributeValueId');
    }
    if (input.variantId) await assertVariantBelongs(productId, input.variantId, 'variantId');

    const row = await productRepository.withProductLock(productId, async (tx) => {
      if (input.role === 'PRIMARY') {
        await productMediaRepository.demoteOtherPrimaries(productId, id, tx);
      }
      const before = await tx.productMedia.findUniqueOrThrow({ where: { id } });
      const updated = await productMediaRepository.update(
        id,
        {
          ...(input.role === undefined
            ? {}
            : { role: input.role, primaryMark: mark(input.role === 'PRIMARY') }),
          ...(input.altText === undefined ? {} : { altText: input.altText ?? null }),
          ...(input.deviceTarget === undefined ? {} : { deviceTarget: input.deviceTarget }),
          ...(input.attributeValueId === undefined
            ? {}
            : { attributeValueId: input.attributeValueId ?? null }),
          ...(input.variantId === undefined ? {} : { variantId: input.variantId ?? null }),
        },
        tx,
      );
      // A-128: the gallery item's change commits with the product's audit row (under its lock).
      const shape = (item: typeof before) => ({
        role: item.role,
        altText: item.altText,
        deviceTarget: item.deviceTarget,
        attributeValueId: item.attributeValueId,
        variantId: item.variantId,
      });
      await auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity: 'Product',
        entityId: productId,
        entityLabel: await productName(tx, productId),
        actor,
        changes: auditService.diff(shape(before), shape(updated)),
        meta: { gallery: 'update', productMediaId: id },
      });
      return updated;
    });

    // Moved between the product and a variant: the usage ledger follows, or a hard delete of
    // the asset would be judged against the wrong owner.
    if (row.variantId !== existing.variantId) {
      await mediaUsageService.attach(galleryUsage(productId, row.mediaId, row.variantId));
      await detachIfUnused(productId, existing.mediaId, existing.variantId);
    }

    await invalidateGallery(productId);
    return toDto(row);
  },

  async reorder(
    productId: string,
    input: ProductMediaReorderInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<ProductMediaItemDto[]> {
    await productRepository.withProductLock(productId, async (tx) => {
      // Every item is checked before the first one moves: a refused list moves nothing.
      const own = new Set(await productMediaRepository.idsForProduct(productId, tx));
      for (const [index, item] of input.items.entries()) {
        if (!own.has(item.id)) {
          throw AppError.notFound('Gallery item not found', {
            id: item.id,
            field: `items.${index}.id`,
          });
        }
      }
      for (const item of input.items) {
        await productMediaRepository.setPosition(item.id, item.position, tx);
      }
      // A-128: the new order commits with the product's audit row.
      await auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity: 'Product',
        entityId: productId,
        entityLabel: await productName(tx, productId),
        actor,
        meta: { gallery: 'reorder', count: input.items.length },
      });
    });

    await invalidateGallery(productId);
    return this.list(productId);
  },

  async detach(productId: string, id: string, actor: StatusActor = SYSTEM_ACTOR): Promise<void> {
    const existing = await productMediaRepository.findById(id);
    if (!existing || existing.productId !== productId) {
      throw AppError.notFound('Gallery item not found', { id });
    }

    // A-128: the item goes with the product's audit row, in one transaction under its lock.
    await productRepository.withProductLock(productId, async (tx) => {
      await productMediaRepository.delete(id, tx);
      await auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity: 'Product',
        entityId: productId,
        entityLabel: await productName(tx, productId),
        actor,
        meta: { gallery: 'detach', productMediaId: id, mediaId: existing.mediaId },
      });
    });

    // The removed row's owner (its variant, or the product) keeps its usage row only while
    // another of its own rows still shows the asset: a row of another owner never holds it.
    await detachIfUnused(productId, existing.mediaId, existing.variantId);

    await invalidateGallery(productId);
  },
};

/** UX-76 - the product a gallery change is about, by name, read in the change's transaction. */
async function productName(
  tx: Prisma.TransactionClient,
  productId: string,
): Promise<string | null> {
  return (
    (await tx.product.findUnique({ where: { id: productId }, select: { name: true } }))?.name ??
    null
  );
}

/** Who owns a gallery row in the usage ledger: its variant, or the product itself. */
function galleryUsage(productId: string, mediaId: string, variantId: string | null): UsageRef {
  return {
    mediaId,
    usageType: variantId ? 'PRODUCT_VARIANT' : 'PRODUCT',
    entityId: variantId ?? productId,
    field: 'gallery',
  };
}

/** Drops an owner's usage row once none of its gallery rows shows the asset any more. */
async function detachIfUnused(
  productId: string,
  mediaId: string,
  variantId: string | null,
): Promise<void> {
  const remaining = await prisma.productMedia.count({ where: { productId, mediaId, variantId } });
  if (remaining === 0) await mediaUsageService.detach(galleryUsage(productId, mediaId, variantId));
}

/**
 * A gallery change touches that product's pages and the card payloads, nothing else - and its
 * stored completeness score, which counts the primary image and the gallery.
 */
async function invalidateGallery(productId: string): Promise<void> {
  const product = await prisma.product.findUnique({
    where: { id: productId },
    select: { slug: true },
  });
  if (!product) return;
  await productAdminService.refreshCompleteness(productId);
  await catalogCacheService.invalidateProductMedia(product.slug);
}
