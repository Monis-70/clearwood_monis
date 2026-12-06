import type { ListQuery } from '@shared/schemas/common';

import { prisma } from '../config/prisma';

import { notDeleted, orderBy, pageResult, skipTake } from './helpers';

const MEMBER_SORTABLE = ['position', 'createdAt'] as const;

export const collectionRepository = {
  /** A-059: a collection's members in its own order (position, then id), paginated. */
  async listMembers(collectionId: string, query: ListQuery) {
    const membersWhere = { collectionId, product: notDeleted };
    const [items, total] = await Promise.all([
      prisma.collectionProduct.findMany({
        where: membersWhere,
        ...skipTake(query),
        orderBy: orderBy(query.sort, query.order, MEMBER_SORTABLE, [{ position: 'asc' }]),
        select: {
          productId: true,
          position: true,
          product: {
            select: {
              sku: true,
              name: true,
              slug: true,
              status: true,
              visibility: true,
              publishedAt: true,
              deletedAt: true,
            },
          },
        },
      }),
      prisma.collectionProduct.count({ where: membersWhere }),
    ]);
    return pageResult(items, total, query);
  },
};
