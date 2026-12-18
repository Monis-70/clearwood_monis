import type { Prisma } from '@prisma/client';

import { prisma } from '../config/prisma';
import { AppError } from '../utils/AppError';

import { updateVersioned } from './versioned';

/** R1 — testimonials, stores and admin navigation reach Prisma only through this file. */

export const testimonialRepository = {
  findById(id: string) {
    return prisma.testimonial.findFirst({ where: { id, deletedAt: null } });
  },

  list(filter: { featured?: boolean; includeInactive?: boolean } = {}) {
    return prisma.testimonial.findMany({
      where: {
        deletedAt: null,
        ...(filter.includeInactive ? {} : { isActive: true }),
        ...(filter.featured === undefined ? {} : { isFeatured: filter.featured }),
      },
      orderBy: [{ isFeatured: 'desc' }, { position: 'asc' }],
    });
  },

  create(data: Prisma.TestimonialUncheckedCreateInput, client: Prisma.TransactionClient = prisma) {
    return client.testimonial.create({ data });
  },

  softDelete(id: string, client: Prisma.TransactionClient = prisma) {
    return client.testimonial.update({ where: { id }, data: { deletedAt: new Date() } });
  },

  /** In the caller's transaction (A-129: with what the write announces). */
  async reorder(
    order: { id: string; position: number }[],
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    for (const entry of order) {
      await tx.testimonial.updateMany({
        where: { id: entry.id },
        data: { position: entry.position },
      });
    }
  },
};

export const storeRepository = {
  findById(id: string) {
    return prisma.storeLocation.findFirst({ where: { id, deletedAt: null } });
  },

  list(includeInactive = false) {
    return prisma.storeLocation.findMany({
      where: { deletedAt: null, ...(includeInactive ? {} : { isActive: true }) },
      orderBy: [{ isFlagship: 'desc' }, { position: 'asc' }],
    });
  },

  create(
    data: Prisma.StoreLocationUncheckedCreateInput,
    client: Prisma.TransactionClient = prisma,
  ) {
    return client.storeLocation.create({ data });
  },

  softDelete(id: string, client: Prisma.TransactionClient = prisma) {
    return client.storeLocation.update({ where: { id }, data: { deletedAt: new Date() } });
  },

  slugExists(slug: string, exceptId: string | null) {
    return prisma.storeLocation.findFirst({
      where: { slug, deletedAt: null, ...(exceptId ? { NOT: { id: exceptId } } : {}) },
      select: { id: true },
    });
  },

  /** In the caller's transaction (A-129: with what the write announces). */
  async reorder(
    order: { id: string; position: number }[],
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    for (const entry of order) {
      await tx.storeLocation.updateMany({
        where: { id: entry.id },
        data: { position: entry.position },
      });
    }
  },
};

export const navigationAdminRepository = {
  findMenu(key: string) {
    return prisma.navigationMenu.findUnique({ where: { key } });
  },

  listMenus() {
    return prisma.navigationMenu.findMany({ orderBy: { key: 'asc' } });
  },

  findItem(id: string, client: Prisma.TransactionClient = prisma) {
    return client.navigationItem.findUnique({ where: { id } });
  },

  itemsForMenu(menuId: string) {
    return prisma.navigationItem.findMany({
      where: { menuId },
      orderBy: [{ parentId: 'asc' }, { position: 'asc' }],
    });
  },

  createItem(
    data: Prisma.NavigationItemUncheckedCreateInput,
    client: Prisma.TransactionClient = prisma,
  ) {
    return client.navigationItem.create({ data });
  },

  updateItem(
    id: string,
    data: Prisma.NavigationItemUncheckedUpdateInput,
    client: Prisma.TransactionClient = prisma,
  ) {
    return client.navigationItem.update({ where: { id }, data });
  },

  deleteItem(id: string, client: Prisma.TransactionClient = prisma) {
    return client.navigationItem.delete({ where: { id } });
  },

  childCount(parentId: string, client: Prisma.TransactionClient = prisma): Promise<number> {
    return client.navigationItem.count({ where: { parentId } });
  },

  /** The first sub-item of an item as staff order them (to name it in a refusal). */
  firstChild(parentId: string, client: Prisma.TransactionClient = prisma) {
    return client.navigationItem.findFirst({
      where: { parentId },
      orderBy: [{ position: 'asc' }, { label: 'asc' }],
      select: { id: true, label: true },
    });
  },

  async reorder(
    menuId: string,
    order: { id: string; position: number }[],
    client: Prisma.TransactionClient,
  ): Promise<void> {
    for (const entry of order) {
      await client.navigationItem.updateMany({
        where: { id: entry.id, menuId },
        data: { position: entry.position },
      });
    }
  },

  /**
   * F4 (A-170) - the first statement of every write to a menu or one of its items: it moves the
   * menu's version, and takes the menu's row lock to the commit, so writes to one menu run one at a
   * time and each reads the menu as the last one left it. With the `version` the caller read, it
   * claims it (409 STALE_RESOURCE when another write came first; nothing is written). Answers the
   * version after the write.
   *
   * S3 (the Part G sweep) - an UPDATE and nothing before it: Prisma's `update` reads the row before
   * it writes, and under REPEATABLE READ that first read fixes the snapshot every later read of the
   * transaction sees - taken before the lock, so a write's checks (the sub-items of one being
   * deleted, the parent one is put under) missed what the write ahead of it had committed.
   */
  async claimMenu(
    menuId: string,
    version: number | undefined,
    client: Prisma.TransactionClient,
  ): Promise<number> {
    if (version !== undefined) {
      await updateVersioned(client.navigationMenu, 'NavigationMenu', menuId, version, {});
      return version + 1;
    }
    const { count } = await client.navigationMenu.updateMany({
      where: { id: menuId },
      data: { version: { increment: 1 } },
    });
    if (count === 0) throw AppError.notFound('Navigation menu not found', { id: menuId });
    const row = await client.navigationMenu.findUniqueOrThrow({
      where: { id: menuId },
      select: { version: true },
    });
    return row.version;
  },

  /** Referential checks for the item validator, batched. */
  categoryExists(id: string) {
    return prisma.category.findFirst({
      where: { id, deletedAt: null, isActive: true },
      select: { id: true },
    });
  },

  collectionExists(id: string) {
    return prisma.collection.findFirst({
      where: { id, deletedAt: null, isActive: true },
      select: { id: true },
    });
  },

  /**
   * The page live at this URL (D3): a menu link must open what customers can see - a page by its
   * live revision's slug, or one the previous release published, before its snapshot, by its own.
   */
  async publishedPage(slug: string) {
    const page = await prisma.page.findFirst({
      where: {
        deletedAt: null,
        status: { in: ['PUBLISHED', 'SCHEDULED'] },
        OR: [
          { liveSlug: slug, publishedRevisionId: { not: null } },
          { slug, publishedRevisionId: null, scheduledRevisionId: null },
        ],
      },
      select: { id: true, slug: true, liveSlug: true, status: true, publishedAt: true },
    });
    return page ? { ...page, slug: page.liveSlug ?? page.slug } : null;
  },
};
