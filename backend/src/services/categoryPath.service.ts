import type { Prisma } from '@prisma/client';

import { MAX_CATEGORY_DEPTH } from '@shared/schemas/catalog';

import { categoryRepository } from '../repositories/category.repository';
import {
  ancestorSlugs,
  assertDepthWithinCap,
  assertNoCycle,
  buildPath,
  depthFor,
  recomputeSubtree,
  type MaterializedPathOptions,
  type PathNode,
} from '../utils/materializedPath';

/**
 * `Category.path` is a materialised slug path ("sofas/fabric-sofas"). It is what makes breadcrumbs,
 * descendant lookups and attribute inheritance single queries — so it is only ever written here.
 * The tree algorithm itself lives in utils/materializedPath.ts and is shared with media folders.
 */

const OPTIONS: MaterializedPathOptions = {
  maxDepth: MAX_CATEGORY_DEPTH,
  entity: 'Category',
  cycleCode: 'CATEGORY_CYCLE',
};

function loader(client?: Prisma.TransactionClient) {
  return async (id: string): Promise<PathNode | null> => {
    const row = await categoryRepository.findById(id, client);
    return row
      ? { id: row.id, slug: row.slug, parentId: row.parentId, path: row.path, depth: row.depth }
      : null;
  };
}

const loadNode = loader();

export const categoryPathService = {
  maxDepth: MAX_CATEGORY_DEPTH,
  buildPath,
  depthFor,
  ancestorSlugs,

  assertDepthWithinCap(depth: number, slug: string): void {
    assertDepthWithinCap(depth, slug, OPTIONS);
  },

  /**
   * A category may not become a descendant of itself. `client`: the move's own transaction, so the
   * ancestors are read as the tree's guard holds them (A-278).
   */
  assertNoCycle(
    categoryId: string,
    parentId: string | null,
    client?: Prisma.TransactionClient,
  ): Promise<void> {
    return assertNoCycle(categoryId, parentId, client ? loader(client) : loadNode, OPTIONS);
  },

  /**
   * Rewrites `path`/`depth` for a category and every descendant. Called after a move or a rename
   * by Prompt 5's admin CRUD; returns how many rows changed. `client`: the move's or rename's own
   * transaction, so the subtree is read as that write left it (A-129).
   */
  recomputeSubtree(categoryId: string, client?: Prisma.TransactionClient): Promise<number> {
    return recomputeSubtree(
      categoryId,
      {
        load: loader(client),
        async children(parentId) {
          const rows = await categoryRepository.findChildren(parentId, true, client);
          return rows.map((row) => ({
            id: row.id,
            slug: row.slug,
            parentId: row.parentId,
            path: row.path,
            depth: row.depth,
          }));
        },
        save: (id, path, depth) => categoryRepository.updatePathAndDepth(id, path, depth, client),
      },
      OPTIONS,
    );
  },
};
