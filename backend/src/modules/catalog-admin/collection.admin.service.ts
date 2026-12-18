import type { Collection } from '@prisma/client';

import type { MediaUsageType } from '@shared/enums';
import type {
  AdminCollectionListQuery,
  CollectionCreateInput,
  CollectionProductsInput,
  CollectionReorderInput,
  CollectionUpdateInput,
} from '@shared/schemas/catalogAdmin';
import type { CollectionRules } from '@shared/schemas/catalogAdmin';
import type { ListQuery } from '@shared/schemas/common';
import type { AdminCollectionProductDto } from '@shared/types/catalogAdmin';

import { prisma } from '../../config/prisma';
import { catalogOutbox } from '../../events/catalogOutbox';
import { runInTransaction, type OutboxTx } from '../../events/outbox';
import { collectionRepository } from '../../repositories/collection.repository';
import {
  notDeleted,
  orderBy,
  pageResult,
  skipTake,
  type PageResult,
} from '../../repositories/helpers';
import { updateVersioned } from '../../repositories/versioned';
import { AppError } from '../../utils/AppError';
import { jsonColumn } from '../../utils/jsonColumn';
import { ensureUniqueSlug, slugify } from '../../utils/slug';
import { auditService, SYSTEM_ACTOR, type StatusActor } from '../auth/audit.service';
import { mediaUsageService } from '../media/media-usage.service';
import { collectionRulesService } from '../storefront/collectionRules.service';

import { catalogCacheService } from './catalogCache.service';
import { publicationOf } from './product.admin.service';
import { slugRedirectService } from './slugRedirect.service';

/** H2 (A-106): what the admin's collection list sorts by; otherwise the storefront's order. */
const COLLECTION_SORTS = ['name', 'slug', 'type', 'position', 'createdAt', 'updatedAt'] as const;

/**
 * Collections. MANUAL ones list products explicitly; AUTOMATIC ones store a validated rule tree.
 *
 * This file only validates and stores `rulesJson`. Evaluating it belongs to
 * `storefront/collectionRules.service`, which compiles the tree to a Prisma filter — one evaluator,
 * so the admin preview and the storefront listing can never disagree.
 */

const rulesColumn = jsonColumn<CollectionRules>(undefined, 'Collection.rulesJson');

const slugOwner = {
  async slugExists(slug: string, excludeId?: string): Promise<boolean> {
    const found = await prisma.collection.findFirst({
      where: { slug, ...(excludeId ? { id: { not: excludeId } } : {}) },
      select: { id: true },
    });
    return found !== null;
  },
};

const MEDIA_FIELDS = [
  ['imageMediaId', 'COLLECTION_IMAGE'],
  ['bannerMediaId', 'COLLECTION_BANNER'],
  ['mobileBannerMediaId', 'COLLECTION_BANNER'],
] as const satisfies readonly (readonly [keyof Collection, MediaUsageType])[];

/** Keeps the usage ledger equal to the three image columns, so a hard delete stays safe. */
async function syncMediaUsage(collection: Collection, previous?: Collection): Promise<void> {
  for (const [field, usageType] of MEDIA_FIELDS) {
    const next = collection[field];
    const before = previous?.[field] ?? null;
    if (next === before) continue;
    if (before) {
      await mediaUsageService.detach({
        mediaId: before,
        usageType,
        entityId: collection.id,
        field,
      });
    }
    if (next) {
      await mediaUsageService.attach({ mediaId: next, usageType, entityId: collection.id, field });
    }
  }
}

/**
 * BC-48 - the first statement of a membership write, which serialises it with every other one on
 * the collection (one at a time: both would read the same members). With the `version` the caller
 * read, it claims it (409 STALE_RESOURCE when another change came first) and moves it by one;
 * without, it only locks the row, as before the version existed. Answers the version after it.
 */
async function claimMembership(
  tx: OutboxTx,
  id: string,
  version: number | undefined,
): Promise<number> {
  if (version === undefined) {
    await tx.$queryRaw`SELECT id FROM Collection WHERE id = ${id} FOR UPDATE`;
    const row = await tx.collection.findUniqueOrThrow({ where: { id }, select: { version: true } });
    return row.version;
  }
  await updateVersioned(tx.collection, 'Collection', id, version, {});
  return version + 1;
}

/** An automatic collection's membership follows its rules from the moment they change. */
async function evaluateIfAutomatic(collection: Collection): Promise<void> {
  if (collection.type === 'AUTOMATIC' && collection.rulesJson && !collection.deletedAt) {
    await collectionRulesService.evaluate(collection.id);
  }
}

export const collectionAdminService = {
  async list(query: AdminCollectionListQuery): Promise<PageResult<Collection>> {
    const args = { where: query.includeDeleted ? {} : notDeleted };
    const [items, total] = await Promise.all([
      prisma.collection.findMany({
        ...args,
        ...skipTake(query),
        orderBy: orderBy(query.sort, query.order, COLLECTION_SORTS, [
          { position: 'asc' },
          { name: 'asc' },
        ]),
      }),
      prisma.collection.count(args),
    ]);
    return pageResult(items, total, query);
  },

  async get(id: string): Promise<Collection> {
    const collection = await prisma.collection.findFirst({ where: { id, ...notDeleted } });
    if (!collection) throw AppError.notFound('Collection not found', { id });
    return collection;
  },

  async create(
    input: CollectionCreateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<Collection> {
    if (input.type === 'AUTOMATIC' && !input.rules) {
      throw AppError.validation('An automatic collection needs rules', { field: 'rules' });
    }

    const slug = await ensureUniqueSlug(slugOwner, slugify(input.slug ?? input.name));
    await slugRedirectService.assertSlugFree('COLLECTION', slug, null);

    // A-129: the collection and what it announces (its search documents) commit together.
    const collection = await runInTransaction(async (tx) => {
      const created = await tx.collection.create({
        data: {
          name: input.name,
          slug,
          type: input.type,
          description: input.description ?? null,
          rulesJson: rulesColumn.serialize(input.rules ?? null),
          imageMediaId: input.imageMediaId ?? null,
          bannerMediaId: input.bannerMediaId ?? null,
          mobileBannerMediaId: input.mobileBannerMediaId ?? null,
          isActive: input.isActive,
          position: input.position,
          startsAt: input.startsAt ?? null,
          endsAt: input.endsAt ?? null,
          seoTitle: input.seoTitle ?? null,
          seoDescription: input.seoDescription ?? null,
        },
      });
      // A-128: and with its audit row.
      await auditService.recordActionIn(tx, {
        action: 'CREATE',
        entity: 'Collection',
        entityId: created.id,
        entityLabel: created.name,
        actor,
        meta: { slug: created.slug, type: created.type },
      });
      await catalogOutbox.collection(tx, { type: 'Collection', id: created.id });
      return created;
    });

    await syncMediaUsage(collection);
    await catalogCacheService.invalidateCollection();
    await evaluateIfAutomatic(collection);
    return this.get(collection.id);
  },

  async update(
    id: string,
    input: CollectionUpdateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<Collection> {
    const existing = await this.get(id);
    const { version, slug: requestedSlug, rules, ...rest } = input;

    const nextType = rest.type ?? existing.type;
    const nextRules = rules === undefined ? existing.rulesJson : rules;
    if (nextType === 'AUTOMATIC' && !nextRules) {
      throw AppError.validation('An automatic collection needs rules', { field: 'rules' });
    }
    const effectiveStart = rest.startsAt === undefined ? existing.startsAt : rest.startsAt;
    const effectiveEnd = rest.endsAt === undefined ? existing.endsAt : rest.endsAt;
    if (effectiveStart && effectiveEnd && effectiveEnd <= effectiveStart) {
      throw AppError.validation('endsAt must be after startsAt', { field: 'endsAt' });
    }

    const data: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rest)) {
      if (value !== undefined) data[key] = value;
    }
    if (rules !== undefined) data.rulesJson = rulesColumn.serialize(rules ?? null);

    let slug = existing.slug;
    if (requestedSlug && slugify(requestedSlug) !== existing.slug) {
      slug = await ensureUniqueSlug(slugOwner, slugify(requestedSlug), id);
      await slugRedirectService.assertSlugFree('COLLECTION', slug, id);
      data.slug = slug;
    }

    // A-128: the edit commits with its audit row, the collection as this transaction found it (the
    // version makes it the state replaced).
    await runInTransaction(async (tx) => {
      const before = await tx.collection.findUniqueOrThrow({ where: { id } });
      await updateVersioned(tx.collection, 'Collection', id, version, data);
      if (slug !== existing.slug) {
        await slugRedirectService.recordSlugChange('COLLECTION', id, existing.slug, slug, tx);
      }
      const after = await tx.collection.findUniqueOrThrow({ where: { id } });
      await auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity: 'Collection',
        entityId: id,
        entityLabel: after.name,
        actor,
        changes: auditService.recordChanges(before, after),
      });
      await catalogOutbox.collection(tx, { type: 'Collection', id });
    });

    const updated = await this.get(id);
    await syncMediaUsage(updated, existing);
    await catalogCacheService.invalidateCollection();
    if (rules !== undefined || rest.type !== undefined) await evaluateIfAutomatic(updated);
    return this.get(id);
  },

  async remove(id: string, actor: StatusActor = SYSTEM_ACTOR): Promise<void> {
    const collection = await this.get(id);
    await runInTransaction(async (tx) => {
      await tx.collection.update({
        where: { id },
        data: { deletedAt: new Date(), isActive: false },
      });
      await auditService.recordActionIn(tx, {
        action: 'DELETE',
        entity: 'Collection',
        entityId: id,
        entityLabel: collection.name,
        severity: 'WARNING',
        actor,
      });
      await catalogOutbox.collection(tx, { type: 'Collection', id });
    });
    await mediaUsageService.detachEntity('COLLECTION_BANNER', id);
    await mediaUsageService.detachEntity('COLLECTION_IMAGE', id);
    await catalogCacheService.invalidateCollection();
  },

  /** Undoes a soft delete; the slug was never released, so it is still this collection's. */
  async restore(id: string, actor: StatusActor = SYSTEM_ACTOR): Promise<Collection> {
    const collection = await prisma.collection.findUnique({ where: { id } });
    if (!collection) throw AppError.notFound('Collection not found', { id });
    if (!collection.deletedAt) return collection;

    const restored = await runInTransaction(async (tx) => {
      const row = await tx.collection.update({
        where: { id },
        data: { deletedAt: null, isActive: true, version: { increment: 1 } },
      });
      await auditService.recordActionIn(tx, {
        action: 'RESTORE',
        entity: 'Collection',
        entityId: id,
        entityLabel: row.name,
        actor,
      });
      await catalogOutbox.collection(tx, { type: 'Collection', id });
      return row;
    });
    await syncMediaUsage(restored);
    await catalogCacheService.invalidateCollection();
    await evaluateIfAutomatic(restored);
    return this.get(id);
  },

  /**
   * A-059 — MANUAL collections only: the list says WHO is in, never the order. A retained product
   * keeps its position, a new one is appended after the last retained one in the order given, and
   * an absent one leaves; `POST …/products/reorder` is how the order changes. It used to delete
   * every member and renumber from the array, so each add or remove re-sorted the collection.
   */
  async setProducts(
    id: string,
    input: CollectionProductsInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<{ products: number; version: number }> {
    const collection = await this.get(id);
    if (collection.type !== 'MANUAL') {
      throw new AppError(
        409,
        'COLLECTION_NOT_MANUAL',
        'An automatic collection is defined by its rules, not by a product list',
        { id, type: collection.type },
      );
    }

    const repeated = input.productIds.filter(
      (productId, index) => input.productIds.indexOf(productId) !== index,
    );
    if (repeated.length > 0) {
      throw AppError.validation('A product may appear only once', {
        productIds: repeated,
        field: `productIds.${input.productIds.findIndex((productId, index) => input.productIds.indexOf(productId) !== index)}`,
      });
    }

    const found = await prisma.product.findMany({
      where: { id: { in: input.productIds }, ...notDeleted },
      select: { id: true },
    });
    const known = new Set(found.map((row) => row.id));
    const missing = input.productIds.filter((productId) => !known.has(productId));
    if (missing.length > 0) {
      throw AppError.validation('Unknown product', {
        productIds: missing,
        field: `productIds.${input.productIds.indexOf(missing[0]!)}`,
      });
    }

    const version = await runInTransaction(async (tx) => {
      const after = await claimMembership(tx, id, input.version);

      const wanted = new Set(input.productIds);
      const existing = await tx.collectionProduct.findMany({
        where: { collectionId: id },
        select: { productId: true, position: true },
      });

      const leaving = existing.filter((row) => !wanted.has(row.productId));
      if (leaving.length > 0) {
        await tx.collectionProduct.deleteMany({
          where: { collectionId: id, productId: { in: leaving.map((row) => row.productId) } },
        });
      }

      const kept = existing.filter((row) => wanted.has(row.productId));
      const present = new Set(kept.map((row) => row.productId));
      const last = kept.reduce((highest, row) => Math.max(highest, row.position), -1);
      const joining = input.productIds.filter((productId) => !present.has(productId));
      if (joining.length > 0) {
        await tx.collectionProduct.createMany({
          data: joining.map((productId, index) => ({
            collectionId: id,
            productId,
            position: last + 1 + index,
          })),
        });
      }
      // A-128: who joined and who left, in the membership's audit row.
      await auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity: 'Collection',
        entityId: id,
        entityLabel: collection.name,
        actor,
        changes:
          joining.length + leaving.length > 0
            ? {
                before: { productIds: existing.map((row) => row.productId).sort() },
                after: { productIds: [...input.productIds].sort() },
              }
            : null,
        meta: {
          products: input.productIds.length,
          joined: joining,
          left: leaving.map((row) => row.productId),
        },
      });
      await catalogOutbox.collection(tx, { type: 'Collection', id });
      return after;
    });

    await catalogCacheService.invalidateCollection();
    return { products: input.productIds.length, version };
  },

  /** A-059 — the members in the collection's own order, as the storefront shows them. */
  async listProducts(id: string, query: ListQuery): Promise<PageResult<AdminCollectionProductDto>> {
    await this.get(id);
    const page = await collectionRepository.listMembers(id, query);
    return {
      ...page,
      items: page.items.map((member) => ({
        productId: member.productId,
        sku: member.product.sku,
        name: member.product.name,
        slug: member.product.slug,
        status: member.product.status,
        visibility: member.product.visibility,
        publication: publicationOf(member.product),
        position: member.position,
      })),
    };
  },

  async reorderProducts(
    id: string,
    input: CollectionReorderInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<{ reordered: number; version: number }> {
    const collection = await this.get(id);
    const version = await runInTransaction(async (tx) => {
      const after = await claimMembership(tx, id, input.version);
      for (const item of input.items) {
        await tx.collectionProduct.updateMany({
          where: { collectionId: id, productId: item.id },
          data: { position: item.position },
        });
      }
      await auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity: 'Collection',
        entityId: id,
        entityLabel: collection.name,
        actor,
        meta: { reordered: input.items.length, productIds: input.items.map((item) => item.id) },
      });
      await catalogOutbox.collection(tx, { type: 'Collection', id });
      return after;
    });
    await catalogCacheService.invalidateCollection();
    return { reordered: input.items.length, version };
  },
};
