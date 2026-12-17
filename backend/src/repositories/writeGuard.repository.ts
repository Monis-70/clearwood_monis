import type { Prisma } from '@prisma/client';

import { prisma } from '../config/prisma';
import { runInTransaction, type OutboxTx, type RunInTransactionOptions } from '../events/outbox';

/**
 * One guard row per set of writes that must run one at a time, a `MaintenanceTask` row named for
 * it.
 *
 * A-278 (S3) - the materialised-path trees (categories, help categories, media folders). A tree
 * has no single root row to lock (a node without a parent is a root), and a move, a rename that
 * changes a slug or a node made under a parent reads one part of the tree and writes paths into
 * another: two such writes running at once could each pass their cycle and depth checks on what
 * the other had not committed yet (A under B beside B under A), or write a child's path from a
 * slug another write was changing.
 *
 * Every such write takes its guard FIRST, before any other lock and before it reads, so the writes
 * one guard covers run one at a time and each reads what the last one committed. Being first is
 * what keeps it from deadlocking: a write waiting for the guard holds no lock of its own yet, and
 * the writes that never take it (a node's own fields, its products, a reorder) never wait for it.
 *
 * A-099 (S3) - a product's category links. Rewriting them inserts a key the same transaction has
 * just deleted (the primary mark always), and InnoDB checks such a key against the unique index
 * with next-key locks on it AND on the next product's first entry, even under READ COMMITTED; the
 * next product's own rewrite then inserts into the gap before that entry: two link writes on
 * neighbouring products deadlocked (409 WRITE_CONFLICT). One at a time, they queue instead.
 *
 * A-099's class - a product's relations, the same way (a kept relation is deleted and inserted
 * again), and more: a SIMILAR relation is mirrored onto the other product's own relations, so two
 * saves that make A and B similar to each other each wait for a row the other has written.
 */
export const WRITE_GUARDS = {
  category: 'tree-guard:category',
  helpCategory: 'tree-guard:help-category',
  mediaFolder: 'tree-guard:media-folder',
  categoryLinks: 'links-guard:product-category',
  productRelations: 'links-guard:product-relation',
} as const;

export type WriteGuard = keyof typeof WRITE_GUARDS;

/** The guards whose row this process has made sure of: made once, then only locked. */
const ensured = new Set<WriteGuard>();

export const writeGuardRepository = {
  /**
   * Makes the guard row on first use, outside any transaction (so it holds no lock while it does:
   * two first uses at once insert one row, the other is skipped).
   */
  async ensure(guard: WriteGuard): Promise<void> {
    if (ensured.has(guard)) return;
    await prisma.maintenanceTask.createMany({
      data: [{ name: WRITE_GUARDS[guard] }],
      skipDuplicates: true,
    });
    ensured.add(guard);
  },

  /** Holds the guard's row to the end of `tx`. */
  async lock(guard: WriteGuard, tx: Prisma.TransactionClient): Promise<void> {
    const name = WRITE_GUARDS[guard];
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM MaintenanceTask WHERE name = ${name} FOR UPDATE`;
    if (rows.length === 0) {
      ensured.delete(guard);
      throw new Error(`The ${name} guard row is missing; the next write makes it again`);
    }
  },

  /** Runs `work` in one transaction that holds the guard before it does anything else. */
  async withGuard<T>(
    guard: WriteGuard,
    work: (tx: OutboxTx) => Promise<T>,
    options?: RunInTransactionOptions,
  ): Promise<T> {
    await this.ensure(guard);
    return runInTransaction(async (tx) => {
      await this.lock(guard, tx);
      return work(tx);
    }, options);
  },
};
