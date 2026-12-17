import type { Prisma } from '@prisma/client';

import { prisma } from '../config/prisma';
import { runInTransaction, type OutboxTx, type RunInTransactionOptions } from '../events/outbox';

/**
 * A-278 (S3) - one guard row per materialised-path tree (categories, help categories, media
 * folders), a `MaintenanceTask` row named for the tree. A tree has no single root row to lock (a
 * node without a parent is a root), and a move, a rename that changes a slug or a node made under
 * a parent reads one part of the tree and writes paths into another: two such writes running at
 * once could each pass their cycle and depth checks on what the other had not committed yet (A
 * under B beside B under A), or write a child's path from a slug another write was changing.
 *
 * Every such write takes its tree's guard FIRST, before any other lock and before it reads the
 * tree, so the writes of one tree run one at a time and each reads what the last one committed.
 * Being first is what keeps it from deadlocking: a write waiting for the guard holds no lock of
 * its own yet, and the writes that never take it (a node's own fields, its products, a reorder)
 * never wait for it.
 */
export const TREE_GUARDS = {
  category: 'tree-guard:category',
  helpCategory: 'tree-guard:help-category',
  mediaFolder: 'tree-guard:media-folder',
} as const;

export type TreeGuard = keyof typeof TREE_GUARDS;

/** The trees whose guard row this process has made sure of: made once, then only locked. */
const ensured = new Set<TreeGuard>();

export const treeGuardRepository = {
  /**
   * Makes the guard row on first use, outside any transaction (so it holds no lock while it does:
   * two first uses at once insert one row, the other is skipped).
   */
  async ensure(tree: TreeGuard): Promise<void> {
    if (ensured.has(tree)) return;
    await prisma.maintenanceTask.createMany({
      data: [{ name: TREE_GUARDS[tree] }],
      skipDuplicates: true,
    });
    ensured.add(tree);
  },

  /** Holds the tree's guard row to the end of `tx`. */
  async lock(tree: TreeGuard, tx: Prisma.TransactionClient): Promise<void> {
    const name = TREE_GUARDS[tree];
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM MaintenanceTask WHERE name = ${name} FOR UPDATE`;
    if (rows.length === 0) {
      ensured.delete(tree);
      throw new Error(`The ${name} guard row is missing; the next write makes it again`);
    }
  },

  /** Runs `work` in one transaction that holds the tree's guard before it does anything else. */
  async withGuard<T>(
    tree: TreeGuard,
    work: (tx: OutboxTx) => Promise<T>,
    options?: RunInTransactionOptions,
  ): Promise<T> {
    await this.ensure(tree);
    return runInTransaction(async (tx) => {
      await this.lock(tree, tx);
      return work(tx);
    }, options);
  },
};
