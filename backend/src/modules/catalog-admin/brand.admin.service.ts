import type { Brand } from '@prisma/client';

import type {
  BrandCreateInput,
  BrandListQuery,
  BrandUpdateInput,
} from '@shared/schemas/catalogAdmin';

import { prisma } from '../../config/prisma';
import { catalogOutbox } from '../../events/catalogOutbox';
import { runInTransaction } from '../../events/outbox';
import {
  notDeleted,
  orderBy,
  pageResult,
  skipTake,
  type PageResult,
} from '../../repositories/helpers';
import { updateVersioned } from '../../repositories/versioned';
import { AppError } from '../../utils/AppError';
import { ensureUniqueSlug, slugify } from '../../utils/slug';
import { auditService, SYSTEM_ACTOR, type StatusActor } from '../auth/audit.service';
import { mediaUsageService } from '../media/media-usage.service';

import { catalogCacheService } from './catalogCache.service';

/** H2 (A-106): what the brand list sorts by; otherwise the storefront's order. */
const BRAND_SORTS = ['name', 'slug', 'position', 'createdAt', 'updatedAt'] as const;

const slugOwner = {
  async slugExists(slug: string, excludeId?: string): Promise<boolean> {
    const found = await prisma.brand.findFirst({
      where: { slug, ...(excludeId ? { id: { not: excludeId } } : {}) },
      select: { id: true },
    });
    return found !== null;
  },
};

export const brandAdminService = {
  async list(query: BrandListQuery): Promise<PageResult<Brand>> {
    const args = {
      where: {
        ...notDeleted,
        ...(query.includeInactive ? {} : { isActive: true }),
        ...(query.q
          ? { OR: [{ name: { contains: query.q } }, { slug: { contains: query.q } }] }
          : {}),
      },
    };

    const [items, total] = await Promise.all([
      prisma.brand.findMany({
        ...args,
        ...skipTake(query),
        orderBy: orderBy(query.sort, query.order, BRAND_SORTS, [
          { position: 'asc' },
          { name: 'asc' },
        ]),
      }),
      prisma.brand.count(args),
    ]);

    return pageResult(items, total, query);
  },

  async get(id: string): Promise<Brand> {
    const brand = await prisma.brand.findFirst({ where: { id, ...notDeleted } });
    if (!brand) throw AppError.notFound('Brand not found', { id });
    return brand;
  },

  async create(input: BrandCreateInput, actor: StatusActor = SYSTEM_ACTOR): Promise<Brand> {
    const slug = await ensureUniqueSlug(slugOwner, slugify(input.slug ?? input.name));

    // A-129: the brand and what it announces (its documents, its products') commit together;
    // A-128: with its audit row.
    const brand = await runInTransaction(async (tx) => {
      const created = await tx.brand.create({
        data: {
          name: input.name,
          slug,
          logoMediaId: input.logoMediaId ?? null,
          description: input.description ?? null,
          isActive: input.isActive,
          position: input.position,
        },
      });
      await auditService.recordActionIn(tx, {
        action: 'CREATE',
        entity: 'Brand',
        entityId: created.id,
        entityLabel: created.name,
        actor,
      });
      await catalogOutbox.brand(tx, created.id, 'create');
      return created;
    });

    if (brand.logoMediaId) {
      await mediaUsageService.attach({
        mediaId: brand.logoMediaId,
        usageType: 'BRAND_LOGO',
        entityId: brand.id,
        field: 'logoMediaId',
      });
    }

    await catalogCacheService.invalidateProduct();
    return brand;
  },

  async update(
    id: string,
    input: BrandUpdateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<Brand> {
    const existing = await this.get(id);
    const { version, slug: requestedSlug, ...rest } = input;

    const data: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rest)) {
      if (value !== undefined) data[key] = value;
    }
    if (requestedSlug && slugify(requestedSlug) !== existing.slug) {
      data.slug = await ensureUniqueSlug(slugOwner, slugify(requestedSlug), id);
    }

    // A-128: the brand as this transaction found it (the version makes it the one replaced).
    await runInTransaction(async (tx) => {
      const before = await tx.brand.findUniqueOrThrow({ where: { id } });
      await updateVersioned(tx.brand, 'Brand', id, version, data);
      const after = await tx.brand.findUniqueOrThrow({ where: { id } });
      await auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity: 'Brand',
        entityId: id,
        entityLabel: after.name,
        actor,
        changes: auditService.recordChanges(before, after),
      });
      await catalogOutbox.brand(tx, id, 'update');
    });
    const updated = await this.get(id);

    if (updated.logoMediaId !== existing.logoMediaId) {
      if (existing.logoMediaId) {
        await mediaUsageService.detach({
          mediaId: existing.logoMediaId,
          usageType: 'BRAND_LOGO',
          entityId: id,
          field: 'logoMediaId',
        });
      }
      if (updated.logoMediaId) {
        await mediaUsageService.attach({
          mediaId: updated.logoMediaId,
          usageType: 'BRAND_LOGO',
          entityId: id,
          field: 'logoMediaId',
        });
      }
    }

    await catalogCacheService.invalidateProduct();
    return updated;
  },

  async remove(id: string, actor: StatusActor = SYSTEM_ACTOR): Promise<void> {
    const brand = await this.get(id);

    const products = await prisma.product.count({ where: { brandId: id, ...notDeleted } });
    if (products > 0) {
      throw new AppError(409, 'BRAND_IN_USE', 'Products are still assigned to this brand', {
        id,
        products,
      });
    }

    await runInTransaction(async (tx) => {
      await tx.brand.update({ where: { id }, data: { deletedAt: new Date(), isActive: false } });
      await auditService.recordActionIn(tx, {
        action: 'DELETE',
        entity: 'Brand',
        entityId: id,
        entityLabel: brand.name,
        severity: 'WARNING',
        actor,
      });
      await catalogOutbox.brand(tx, id, 'delete');
    });
    await catalogCacheService.invalidateProduct();
  },
};
