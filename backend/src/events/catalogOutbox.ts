import { categoryRepository } from '../repositories/category.repository';
import { storefrontRepository } from '../repositories/storefront.repository';

import { outbox, type OutboxTx } from './outbox';

/**
 * A-129 - what a catalog write announces, written in the write's own transaction (`tx`, opened by
 * `runInTransaction`). Each helper is the outbox half of a `catalogCacheService` invalidator: the
 * write calls this inside its transaction and the invalidator (the caches only) after the commit,
 * so a crash or a failing handler can no longer lose the search documents, recounts and
 * revalidation that follow it.
 *
 * `aggregate` names the record the write was about, as staff are shown it when a delivery dies.
 */

export interface Aggregate {
  type: string;
  id: string;
}

/**
 * The most categories whose products the API re-indexes itself after a response (S7); a write
 * reaching more is delivered by the worker.
 */
export const CATEGORY_FAST_PATH_LIMIT = 50;

/**
 * The most products whose documents or prices the API rebuilds itself after a response (S7); an
 * announcement reaching more (a brand, an attribute, a price change, a category subtree) is
 * delivered by the worker.
 */
export const PRODUCT_FAST_PATH_LIMIT = 100;

/** Products per row (`pricing.changed`, `wishlist.changed`): bounded handler work, and a payload
 * its column holds. */
const PRODUCTS_PER_ROW = 500;

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    out.push(items.slice(index, index + size));
  }
  return out;
}

export const catalogOutbox = {
  /** A product write that keeps it in the catalog (`reason` decides whether counts move). */
  async product(tx: OutboxTx, productId: string, reason: string): Promise<void> {
    await outbox.enqueue(tx, {
      topic: 'product.changed',
      aggregateType: 'Product',
      aggregateId: productId,
      payload: { productId, reason },
    });
  },

  /** A product left the catalog: its document must disappear, not just go cold. */
  async productRemoved(tx: OutboxTx, productId: string): Promise<void> {
    await outbox.enqueue(tx, {
      topic: 'product.removed',
      aggregateType: 'Product',
      aggregateId: productId,
      payload: { productId },
    });
  },

  /** Stock moved for a variant: `inStock` in its product's document. */
  async inventory(tx: OutboxTx, productId: string, variantId: string): Promise<void> {
    await outbox.enqueue(tx, {
      topic: 'inventory.changed',
      aggregateType: 'ProductVariant',
      aggregateId: variantId,
      payload: { productId, variantId },
    });
  },

  /**
   * Prices may have moved. `productIds`: exactly these are re-priced and re-indexed (none: nothing
   * to announce; more than PRODUCT_FAST_PATH_LIMIT: by the worker, S7); omitted: any product may
   * have moved, so the whole index is re-priced once, by the worker.
   */
  async pricing(
    tx: OutboxTx,
    aggregate: Aggregate,
    productIds?: string[],
    reason = 'pricing-write',
  ): Promise<void> {
    if (!productIds) {
      await outbox.enqueue(tx, {
        topic: 'pricing.changed.all',
        aggregateType: aggregate.type,
        aggregateId: aggregate.id,
        payload: { reason },
      });
      return;
    }
    const ids = [...new Set(productIds)];
    if (ids.length === 0) return;
    const workerOnly = ids.length > PRODUCT_FAST_PATH_LIMIT;
    await outbox.enqueue(
      tx,
      ...chunks(ids, PRODUCTS_PER_ROW).map((part) => ({
        topic: 'pricing.changed' as const,
        aggregateType: aggregate.type,
        aggregateId: aggregate.id,
        payload: { productIds: part, reason },
        workerOnly,
      })),
    );
  },

  /**
   * A category write. `tree`: created, moved, reordered, hidden or deleted (it can change which
   * products a CATEGORY rule reaches); `detail`: renamed or re-flagged. `categoryIds`: the nodes
   * whose subtree changed, whose products' documents are rebuilt ([]: none); omitted: any node may
   * have, so every product's (by the worker).
   *
   * S7: the API's fast path never runs a long handler. A write that `moved` a node (a new parent),
   * or whose nodes' subtrees hold more than CATEGORY_FAST_PATH_LIMIT categories or more than
   * PRODUCT_FAST_PATH_LIMIT product links, is decided here to be the worker's: its row is written
   * worker-only.
   */
  async category(
    tx: OutboxTx,
    aggregate: Aggregate,
    reason: 'tree' | 'detail',
    categoryIds?: string[],
    options: { moved?: boolean } = {},
  ): Promise<void> {
    if (!categoryIds) {
      await outbox.enqueue(tx, {
        topic: 'category.changed.all',
        aggregateType: aggregate.type,
        aggregateId: aggregate.id,
        payload: { reason },
      });
      return;
    }
    const ids = [...new Set(categoryIds)];
    const workerOnly =
      options.moved === true ||
      ids.length > CATEGORY_FAST_PATH_LIMIT ||
      (await categoryRepository.countSubtrees(ids, tx)) > CATEGORY_FAST_PATH_LIMIT ||
      (await categoryRepository.countProductLinksInSubtrees(ids, tx)) > PRODUCT_FAST_PATH_LIMIT;
    await outbox.enqueue(tx, {
      topic: 'category.changed',
      aggregateType: aggregate.type,
      aggregateId: aggregate.id,
      payload: { categoryIds: ids, reason },
      workerOnly,
    });
  },

  /**
   * An attribute write. An attribute id: its names or labels may have changed (its products are
   * re-indexed; more than PRODUCT_FAST_PATH_LIMIT of them by the worker, S7); 'structure': groups,
   * ordering or category mapping, no product text; omitted: anything may have changed (every
   * product's document, by the worker).
   */
  async attributes(
    tx: OutboxTx,
    aggregate: Aggregate,
    affects?: string | 'structure',
  ): Promise<void> {
    if (affects === undefined) {
      await outbox.enqueue(tx, {
        topic: 'attribute.changed.all',
        aggregateType: aggregate.type,
        aggregateId: aggregate.id,
        payload: { reason: 'attribute-write' },
      });
      return;
    }
    if (affects === 'structure') {
      await outbox.enqueue(tx, {
        topic: 'attribute.changed',
        aggregateType: aggregate.type,
        aggregateId: aggregate.id,
        payload: { textUnchanged: true, reason: 'attribute-write' },
      });
      return;
    }
    const reached = await storefrontRepository.findProductIdsByAttribute(
      affects,
      tx,
      PRODUCT_FAST_PATH_LIMIT + 1,
    );
    await outbox.enqueue(tx, {
      topic: 'attribute.changed',
      aggregateType: aggregate.type,
      aggregateId: aggregate.id,
      payload: { attributeId: affects, reason: 'attribute-write' },
      workerOnly: reached.length > PRODUCT_FAST_PATH_LIMIT,
    });
  },

  /** A collection, its members or its rules changed. */
  async collection(tx: OutboxTx, aggregate: Aggregate, reason = 'collection-write'): Promise<void> {
    await outbox.enqueue(tx, {
      topic: 'collection.changed',
      aggregateType: aggregate.type,
      aggregateId: aggregate.id,
      payload: {
        ...(aggregate.type === 'Collection' ? { collectionId: aggregate.id } : {}),
        reason,
      },
    });
  },

  /**
   * A brand was created, renamed or removed: its documents and its products' (more than
   * PRODUCT_FAST_PATH_LIMIT products: by the worker, S7).
   */
  async brand(tx: OutboxTx, brandId: string, reason: string): Promise<void> {
    const products = await storefrontRepository.countProductsByBrand(brandId, tx);
    await outbox.enqueue(tx, {
      topic: 'brand.changed',
      aggregateType: 'Brand',
      aggregateId: brandId,
      payload: { brandId, reason },
      workerOnly: products > PRODUCT_FAST_PATH_LIMIT,
    });
  },

  /**
   * A CMS page (or what a page renders) or a help article was written. `notBefore`: what changes
   * by itself at that instant (a page's window ending, D3), announced now and delivered then.
   */
  async content(
    tx: OutboxTx,
    aggregate: Aggregate,
    reason: 'page-write' | 'help-write',
    options: { notBefore?: Date } = {},
  ): Promise<void> {
    await outbox.enqueue(tx, {
      topic: 'content.changed',
      aggregateType: aggregate.type,
      aggregateId: aggregate.id,
      payload: { reason },
      ...(options.notBefore ? { notBefore: options.notBefore } : {}),
    });
  },

  /**
   * Items were saved, removed or retired with their list: these products' wishlistCount is
   * recounted from the items on live lists (none: nothing to announce).
   */
  async wishlistCounts(tx: OutboxTx, aggregate: Aggregate, productIds: string[]): Promise<void> {
    const ids = [...new Set(productIds)];
    if (ids.length === 0) return;
    await outbox.enqueue(
      tx,
      ...chunks(ids, PRODUCTS_PER_ROW).map((part) => ({
        topic: 'wishlist.changed' as const,
        aggregateType: aggregate.type,
        aggregateId: aggregate.id,
        payload: { productIds: part },
      })),
    );
  },
};
