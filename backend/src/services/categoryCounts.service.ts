import { logger } from '../config/logger';
import { PROCESS_OWNER } from '../jobs/jobRunner';
import { catalogCacheService } from '../modules/catalog-admin/catalogCache.service';
import { maintenanceTaskRepository } from '../repositories/maintenanceTask.repository';

import { categoryService } from './category.service';

/**
 * Keeps `Category.productCountCache` and the rolled-up `listingCountCache` (BC-12; the admin's
 * category counts, UX-54) in step with the writes that move them (a product filed, moved,
 * published, deleted or restored; a category moved, hidden or deleted) - asked for by those writes'
 * outbox rows - and with the clock, by the listing reconciler. Never counted per request.
 *
 * ONE writer at a time, in every process (S3): a pass recounts from the rows under the MaintenanceTask
 * lease 'category-counts'. A pass that read the catalog before a write therefore never finishes
 * after one that read it after and overwrites the newer counts. Every request is recorded first
 * (`rebuildRequestedAt`, which only moves forward); the holder runs another pass when a request
 * arrived after its own pass began, so a recount asked for while another process counts is served
 * by that process and the last write is always counted. A holder that dies leaves a lease that
 * expires; the next request or reconcile pass takes over.
 *
 * Coalesced per process as well: a burst of writes shares one pass.
 */

export const CATEGORY_COUNTS_TASK = 'category-counts';

/** Longer than any pass takes: a lease is only ever lost to a holder that died. */
const LEASE_MS = 300_000;

export interface CategoryCounter {
  /** Asks for a recount and serves it unless another process is counting; the categories updated. */
  recount(): Promise<number>;
}

export function createCategoryCounter(owner: string): CategoryCounter {
  let running: Promise<number> | null = null;
  let again = false;
  let ensured = false;

  /** One leased pass; null when another process holds the counts (it serves the request). */
  async function pass(): Promise<number | null> {
    const started = new Date();
    const held = await maintenanceTaskRepository.tryAcquire(
      CATEGORY_COUNTS_TASK,
      owner,
      started,
      new Date(started.getTime() + LEASE_MS),
    );
    if (!held) return null;

    try {
      const updated = await categoryService.recomputeProductCounts(started);
      const recorded = await maintenanceTaskRepository.complete(CATEGORY_COUNTS_TASK, owner, {
        watermarkAt: started,
        rebuiltAt: started,
        completedAt: new Date(),
      });
      if (!recorded) logger.warn({ owner }, 'category recount finished after losing its lease');
      if (updated > 0) await catalogCacheService.invalidateCategoryCounts();
      return updated;
    } catch (error) {
      await maintenanceTaskRepository
        .fail(
          CATEGORY_COUNTS_TASK,
          owner,
          error instanceof Error ? error.message : String(error),
          new Date(),
        )
        // Safe to drop: the lease then expires on its own.
        .catch(() => undefined);
      throw error;
    }
  }

  async function loop(): Promise<number> {
    let updated = 0;
    try {
      for (;;) {
        again = false;
        const counted = await pass();
        if (counted === null) return updated;
        updated += counted;

        // A request recorded after this pass began may name a write it did not read.
        const state = await maintenanceTaskRepository.read(CATEGORY_COUNTS_TASK);
        const pending =
          state?.rebuildRequestedAt &&
          (!state.lastRebuiltAt || state.rebuildRequestedAt > state.lastRebuiltAt);
        if (!again && !pending) return updated;
      }
    } finally {
      running = null;
    }
  }

  return {
    async recount(): Promise<number> {
      if (!ensured) {
        await maintenanceTaskRepository.ensure(CATEGORY_COUNTS_TASK);
        ensured = true;
      }
      // Recorded before anything else, so whichever process holds the counts sees it.
      await maintenanceTaskRepository.requestRebuild(CATEGORY_COUNTS_TASK, new Date());
      if (running) {
        again = true;
        return running;
      }
      running = loop();
      return running;
    },
  };
}

export const categoryCountsService = createCategoryCounter(`counts:${PROCESS_OWNER}`);
