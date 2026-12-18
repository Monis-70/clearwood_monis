import type { MediaFolder, Prisma } from '@prisma/client';

import { prisma } from '../config/prisma';

import { notDeleted } from './helpers';

type Client = Prisma.TransactionClient | typeof prisma;

export const mediaFolderRepository = {
  findById(id: string, client: Client = prisma): Promise<MediaFolder | null> {
    return client.mediaFolder.findFirst({ where: { id, ...notDeleted } });
  },

  findBySlug(slug: string): Promise<MediaFolder | null> {
    return prisma.mediaFolder.findFirst({ where: { slug, ...notDeleted } });
  },

  findByPath(path: string): Promise<MediaFolder | null> {
    return prisma.mediaFolder.findFirst({ where: { path, ...notDeleted } });
  },

  findAll(): Promise<MediaFolder[]> {
    return prisma.mediaFolder.findMany({
      where: notDeleted,
      orderBy: [{ depth: 'asc' }, { position: 'asc' }, { name: 'asc' }],
    });
  },

  findChildren(parentId: string, client: Client = prisma): Promise<MediaFolder[]> {
    return client.mediaFolder.findMany({
      where: { parentId, ...notDeleted },
      orderBy: [{ position: 'asc' }, { name: 'asc' }],
    });
  },

  /** The deepest live folder below `path`, which a move of that subtree takes along. */
  deepestDescendant(
    path: string,
    client: Client = prisma,
  ): Promise<{ slug: string; depth: number } | null> {
    return client.mediaFolder.findFirst({
      where: { path: { startsWith: `${path}/` }, ...notDeleted },
      orderBy: { depth: 'desc' },
      select: { slug: true, depth: true },
    });
  },

  /**
   * Locks folders until the caller's transaction ends. Always in one order (by id), so two moves
   * that lock the same two folders wait for each other instead of deadlocking.
   */
  async lock(ids: string[], client: Prisma.TransactionClient): Promise<void> {
    for (const id of [...new Set(ids)].sort()) {
      await client.$queryRaw`SELECT id FROM MediaFolder WHERE id = ${id} FOR UPDATE`;
    }
  },

  create(
    data: Prisma.MediaFolderUncheckedCreateInput,
    client: Client = prisma,
  ): Promise<MediaFolder> {
    return client.mediaFolder.create({ data });
  },

  update(
    id: string,
    data: Prisma.MediaFolderUncheckedUpdateInput,
    client: Client = prisma,
  ): Promise<MediaFolder> {
    return client.mediaFolder.update({ where: { id }, data });
  },

  updatePathAndDepth(
    id: string,
    path: string,
    depth: number,
    client: Client = prisma,
  ): Promise<MediaFolder> {
    return client.mediaFolder.update({ where: { id }, data: { path, depth } });
  },

  softDelete(id: string, client: Client = prisma): Promise<MediaFolder> {
    return client.mediaFolder.update({ where: { id }, data: { deletedAt: new Date() } });
  },

  async slugExists(slug: string, excludeId?: string): Promise<boolean> {
    const found = await prisma.mediaFolder.findFirst({
      where: { slug, ...(excludeId ? { id: { not: excludeId } } : {}) },
      select: { id: true },
    });
    return found !== null;
  },

  countMedia(folderId: string): Promise<number> {
    return prisma.media.count({ where: { folderId, ...notDeleted } });
  },

  /** One grouped query rather than a count per folder. */
  async mediaCounts(): Promise<Map<string, number>> {
    const rows = await prisma.media.groupBy({
      by: ['folderId'],
      _count: { _all: true },
      where: { ...notDeleted, folderId: { not: null } },
    });
    return new Map(rows.map((row) => [row.folderId!, row._count._all]));
  },

  count(): Promise<number> {
    return prisma.mediaFolder.count({ where: notDeleted });
  },
};
