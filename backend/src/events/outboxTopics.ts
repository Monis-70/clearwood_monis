import { catalogCacheService } from '../modules/catalog-admin/catalogCache.service';
import { cmsCacheService } from '../modules/cms/cmsCache.service';
import { pagePublicationService } from '../modules/cms/pagePublication.service';
import { invoiceService } from '../modules/documents/invoice.service';
import { shipmentService } from '../modules/fulfilment/shipment.service';
import { notificationService } from '../modules/notifications/notification.service';
import { listingIndexService } from '../modules/storefront/listingIndex.service';
import { listingReconciler } from '../modules/storefront/listingReconciler.service';
import { searchIndexerService } from '../modules/storefront/searchIndexer.service';
import { productStatRepository } from '../repositories/searchAnalytics.repository';
import { storefrontRepository } from '../repositories/storefront.repository';
import { categoryCountsService } from '../services/categoryCounts.service';
import { settingService } from '../services/setting.service';
import { storefrontRevalidator } from '../services/storefrontRevalidation.service';

import { outbox, type OutboxTx } from './outbox';

/**
 * A-129 - every outbox topic, its payload and its handler: what used to be the in-process catalog
 * bus's listeners (`subscribers.ts`), with the same behaviour - except the ProductStat counters,
 * which now move exactly once (a cart add, a confirmed order line) or are recounted from their
 * source (wishlists), and a confirmed line's document rebuild, which is its own row.
 *
 * `workerOnly`: catalogue-wide work (every product's document, the leased whole-index re-price) is
 * delivered by the worker's `outbox-drain` job, never by the API's fast path.
 *
 * `transactional`: the handler runs INSIDE the transaction of the row's fenced acknowledgement, so
 * its writes commit if and only if the row becomes DONE: exactly once by the row's dedupe key.
 * Every other handler may run more than once (a lease that expired mid-run, an acknowledgement
 * that failed after the work was done), so each is idempotent by nature; each says why.
 */

export interface OutboxPayloads {
  /** A product write: its document, the storefront caches, and the counts it can move. */
  'product.changed': { productId: string; reason: string };
  /** A product left the catalog: its document must disappear, not just go cold. */
  'product.removed': { productId: string };
  /** Stock moved: `inStock` in the document, which the availability facet and filter read. */
  'inventory.changed': { productId: string; variantId: string };
  /** These products' catalog prices may have moved: re-priced and re-indexed now. */
  'pricing.changed': { productIds: string[]; reason: string };
  /** Any product's price may have moved: one leased, coalesced re-price of the whole index. */
  'pricing.changed.all': { reason: string };
  /** `categoryIds`: the nodes whose subtree changed ([] = no product's text changed). */
  'category.changed': { categoryIds: string[]; reason: string };
  /** Any category may have changed: every product document. */
  'category.changed.all': { reason: string };
  'collection.changed': { collectionId?: string; reason: string };
  'brand.changed': { brandId: string; reason: string };
  /**
   * `attributeId`: that attribute's names or labels moved (its products are re-indexed);
   * `textUnchanged`: groups, ordering, category mapping - nothing a product document shows.
   */
  'attribute.changed': { attributeId?: string; textUnchanged?: boolean; reason: string };
  /** Any attribute may have changed: every product document. */
  'attribute.changed.all': { reason: string };
  /** A CMS page or help article was published, edited or withdrawn (Prompt B1 Task 4). */
  'content.changed': { reason: string };
  /**
   * D3 (A-052) - a page's scheduled revision is due: delivered at its `scheduledAt` (the row's
   * `notBefore`), it becomes the published one. Keyed on the revision (`page.schedule.due:<id>`).
   */
  'page.schedule.due': { pageId: string; revisionId: string };
  /** A product's document rebuilt from its rows as they are now (prices reused). */
  'product.reindex': { productId: string; reason: string };
  /**
   * Prompt 8 - the counters Prompt 7 left at zero. A cart add counts once, keyed on the CartEvent
   * row the add writes (`cart.item.added:<cartEventId>`).
   */
  'cart.item.added': { productId: string; variantId: string | null; qty: number };
  /** These products' wishlistCount is recounted from the items on live lists. */
  'wishlist.changed': { productIds: string[] };
  /**
   * Prompt 9A - purchaseCount and the product's soldCount, per confirmed order line, keyed on the
   * line (`order.confirmed:<orderItemId>`).
   */
  'order.confirmed': { productId: string; variantId: string | null; qty: number };
  /**
   * A-085 - the message an order's change owes its customer (shipped, out for delivery,
   * delivered, cancelled), written in the change's transaction and keyed by what caused it:
   * "shipped" and "out for delivery" by the parcel's step (`notify:<event>:<shipmentEventId>`,
   * one per handover or attempt), "delivered" and "cancelled" by the order
   * (`notify:<event>:<orderId>`, once per order). `shipmentId` names a live parcel (never a
   * cancelled one); `context` fills the template.
   */
  'notification.order': {
    event: OrderNotificationEvent;
    orderId: string;
    shipmentId: string | null;
    context: Record<string, string>;
  };
  /**
   * A-079 - a GST document issued without its PDF, written in the issue's transaction: rendered
   * from the data frozen at the issue, stored, and its row completed (`invoiceService.ensureStored`),
   * keyed by the document (`document.render:<documentId>`).
   */
  'document.render': { documentId: string };
  /**
   * A-079 - the tax invoice's email (INVOICE_ISSUED), written in the issue's transaction and keyed
   * by the order (`notify:INVOICE_ISSUED:<orderId>`: one tax invoice per order, so one email). It
   * says the invoice is ready, so its delivery stores the PDF first.
   */
  'notification.invoice': { orderId: string; documentId: string; documentNumber: string };
  /**
   * A-209 - the order's derivation from its parcels (`shipmentService.syncOrderStatus`) that a
   * change made elsewhere owes it, written in that change's transaction: a refund booked or failed,
   * whose units taken off the shipping may have been all that was still owed, or are owed again.
   * Keyed by the change (`order.followParcels:refund:<refundId>:<version>`); `reason` says which.
   */
  'order.followParcels': { orderId: string; reason: string };
  /**
   * A-146 - AppSetting rows were written or removed (`settingService.write`): `keys` names them.
   * The settings caches drop, then the storefront is told to read its settings again.
   */
  'settings.changed': { keys: string[] };
  /**
   * F5 - the new-arrival window (`catalog.new_arrival_days`) moved: what "new" means changed for
   * every product without writing one. Rule categories' counts follow, and every automatic
   * collection is evaluated again by the `collections.evaluate-all` job - never in the request.
   */
  'catalog.new-arrivals.changed': { newArrivalDays: number };
}

/**
 * A-085 - the order messages a change sends through the outbox: its parcels' progress and its
 * cancel, and (S2) its placement and a failed payment.
 */
export type OrderNotificationEvent =
  | 'ORDER_PLACED'
  | 'PAYMENT_FAILED'
  | 'ORDER_SHIPPED'
  | 'OUT_FOR_DELIVERY'
  | 'ORDER_DELIVERED'
  | 'ORDER_CANCELLED';

export type OutboxTopic = keyof OutboxPayloads;

interface AtLeastOnce<P> {
  transactional: false;
  workerOnly: boolean;
  handle(payload: P): Promise<void>;
}

interface ExactlyOnce<P> {
  transactional: true;
  workerOnly: boolean;
  handle(payload: P, tx: OutboxTx): Promise<void>;
}

export type OutboxTopicDefinition<P> = AtLeastOnce<P> | ExactlyOnce<P>;

/** A name a product document shows changed: rebuild those documents (prices are reused). */
async function reindexProductText(productIds: string[] | 'ALL'): Promise<void> {
  const ids = productIds === 'ALL' ? await storefrontRepository.listIndexableIds() : productIds;
  if (ids.length > 0) await searchIndexerService.indexProducts(ids);
}

/**
 * Product writes that cannot move a category count: what a product relates to, its specs, its
 * variants, and the batch fields no count reads. Anything else (status, visibility, publication,
 * links, merchandising flags a rule category reads, deletion) recounts.
 */
const COUNT_NEUTRAL =
  /^(relations|attribute-values|variant-.*|bulk-(assign_collection|set_tax_class|set_brand))$/;

/*
 * Idempotent by nature, for every at-least-once topic below: a search document is rebuilt from
 * the rows as they are now, a cache drop and a revalidation request can be repeated, a recount
 * recomputes from the links, and a re-price request only ever moves forward and coalesces.
 */
export const OUTBOX_TOPICS: { [K in OutboxTopic]: OutboxTopicDefinition<OutboxPayloads[K]> } = {
  'product.changed': {
    transactional: false,
    workerOnly: false,
    async handle({ productId, reason }) {
      await searchIndexerService.indexProduct(productId);
      await catalogCacheService.invalidateStorefront();
      if (!COUNT_NEUTRAL.test(reason)) await categoryCountsService.recount();
    },
  },

  'product.removed': {
    transactional: false,
    workerOnly: false,
    async handle({ productId }) {
      await searchIndexerService.removeProduct(productId);
      await listingIndexService.remove(productId);
      await catalogCacheService.invalidateStorefront();
      await categoryCountsService.recount();
    },
  },

  'inventory.changed': {
    transactional: false,
    workerOnly: false,
    async handle({ productId }) {
      await searchIndexerService.indexProduct(productId, { reprice: false });
      await catalogCacheService.invalidateStorefront();
    },
  },

  'pricing.changed': {
    transactional: false,
    workerOnly: false,
    async handle({ productIds, reason }) {
      await listingIndexService.refreshMany(productIds);
      await searchIndexerService.indexProducts(productIds);
      await catalogCacheService.invalidateStorefront();
      // An imported product row may also have been filed, moved or re-published.
      if (reason === 'import-product') await categoryCountsService.recount();
    },
  },

  'pricing.changed.all': {
    transactional: false,
    workerOnly: true,
    async handle() {
      // The re-price reads the cached pricing configuration (default group, tax class, settings):
      // dropped here too, so a delivery that overtakes the write's own drop cannot price from it.
      await catalogCacheService.invalidatePricing();
      // It drops the storefront caches itself once the new prices are in.
      await listingReconciler.requestRebuild();
    },
  },

  'category.changed': {
    transactional: false,
    workerOnly: false,
    async handle({ reason, categoryIds }) {
      await searchIndexerService.indexCategories();
      await catalogCacheService.invalidateStorefront();
      // Product documents carry their categories' names and paths, and only live ones.
      await reindexProductText(
        await storefrontRepository.findProductIdsInCategorySubtrees(categoryIds),
      );
      // A move changes which products a CATEGORY rule reaches without writing any product row.
      if (reason === 'tree') await listingReconciler.requestRebuildIfRulesRead('categoryId');
      // Hiding, moving or deleting a node changes what a rule category's parent subtree holds.
      await categoryCountsService.recount();
    },
  },

  'category.changed.all': {
    transactional: false,
    workerOnly: true,
    async handle({ reason }) {
      await searchIndexerService.indexCategories();
      await catalogCacheService.invalidateStorefront();
      await reindexProductText('ALL');
      if (reason === 'tree') await listingReconciler.requestRebuildIfRulesRead('categoryId');
      await categoryCountsService.recount();
    },
  },

  'collection.changed': {
    transactional: false,
    workerOnly: false,
    async handle() {
      await searchIndexerService.indexCollections();
      await catalogCacheService.invalidateStorefront();
      await listingReconciler.requestRebuildIfRulesRead('collectionId');
    },
  },

  'brand.changed': {
    transactional: false,
    workerOnly: false,
    async handle({ brandId }) {
      await searchIndexerService.indexBrands();
      await catalogCacheService.invalidateStorefront();
      await reindexProductText(await storefrontRepository.findProductIdsByBrand(brandId));
    },
  },

  'attribute.changed': {
    transactional: false,
    workerOnly: false,
    async handle({ attributeId, textUnchanged }) {
      await catalogCacheService.invalidateStorefront();
      if (!textUnchanged && attributeId) {
        await reindexProductText(await storefrontRepository.findProductIdsByAttribute(attributeId));
      }
      // Deleting a value drops it from every variant without writing a variant row.
      await listingReconciler.requestRebuildIfRulesRead('attributeValueId');
    },
  },

  'attribute.changed.all': {
    transactional: false,
    workerOnly: true,
    async handle() {
      await catalogCacheService.invalidateStorefront();
      await reindexProductText('ALL');
      await listingReconciler.requestRebuildIfRulesRead('attributeValueId');
    },
  },

  'content.changed': {
    transactional: false,
    workerOnly: false,
    async handle({ reason }) {
      // A published page or help article must be findable, and a withdrawn one must stop being.
      await searchIndexerService.indexPages();
      await searchIndexerService.indexHelpArticles();
      await searchIndexerService.pruneContent();
      // A page that went live or ended by itself (D3) leaves no write behind to drop its renders.
      if (reason === 'page-write') await cmsCacheService.invalidatePages();
    },
  },

  /*
   * D3: exactly once, in the acknowledgement's transaction - the scheduled revision becomes the
   * live one only together with this row becoming DONE. A revision no longer scheduled (the page
   * was rescheduled, unpublished or deleted) is nothing to do.
   */
  'page.schedule.due': {
    transactional: true,
    workerOnly: false,
    async handle(payload, tx) {
      await pagePublicationService.activateScheduled(payload, tx);
    },
  },

  'product.reindex': {
    transactional: false,
    workerOnly: false,
    async handle({ productId }) {
      await searchIndexerService.indexProduct(productId, { reprice: false });
    },
  },

  /*
   * The counters: exactly once. Each handler runs in the transaction that marks its row DONE, and
   * each row's dedupe key is the source row it counts, so a repeated announcement is skipped and
   * a delivery that fails, or loses its lease, commits nothing.
   */
  'cart.item.added': {
    transactional: true,
    workerOnly: false,
    async handle({ productId }, tx) {
      await productStatRepository.incrementCartAdd(productId, tx);
    },
  },

  /** A recount, so repeating it is harmless too; transactional for its locks (see the repository). */
  'wishlist.changed': {
    transactional: true,
    workerOnly: false,
    async handle({ productIds }, tx) {
      await productStatRepository.recountWishlists(productIds, tx);
    },
  },

  'order.confirmed': {
    transactional: true,
    workerOnly: false,
    async handle({ productId, qty }, tx) {
      if (!(await productStatRepository.incrementPurchase(productId, qty, tx))) return;
      // The document shows the sold count: rebuilt by its own row, so a search failure retries
      // the rebuild and never the count.
      await outbox.enqueue(tx, {
        topic: 'product.reindex',
        aggregateType: 'Product',
        aggregateId: productId,
        payload: { productId, reason: 'order-confirmed' },
      });
    },
  },

  /*
   * At least once, like every message: a lease lost mid-send could send it twice, as a crash
   * after a send always could. `dispatch` never throws - a failed send is a FAILED log row the
   * notification queue shows - so the row is never retried into a second message.
   */
  'notification.order': {
    transactional: false,
    workerOnly: false,
    async handle({ event, orderId, shipmentId, context }) {
      await notificationService.dispatch(
        event,
        { orderId, ...(shipmentId ? { shipmentId } : {}) },
        context,
      );
    },
  },

  /*
   * A-079 - idempotent by the fenced completion (`checksum IS NULL`): a stored document is left as
   * it is, and two renders of one document are the same file (a pure function of its frozen data).
   */
  'document.render': {
    transactional: false,
    workerOnly: false,
    async handle({ documentId }) {
      await invoiceService.ensureStored(documentId);
    },
  },

  /*
   * At least once, like every message (see `notification.order`). A PDF that cannot be stored yet
   * fails the delivery before anything is sent, so the email is retried with it, never sent ahead.
   */
  'notification.invoice': {
    transactional: false,
    workerOnly: false,
    async handle({ orderId, documentId, documentNumber }) {
      if (!(await invoiceService.ensureStored(documentId))) return;
      await notificationService.dispatch('INVOICE_ISSUED', { orderId }, { documentNumber });
    },
  },

  /*
   * A-209 - at least once, and idempotent by nature: the derivation reads the order's parcels and
   * refunds as they are now, under the order's lock, and writes nothing when the order already
   * follows them; what it tells the customer is keyed per order event (§11), so a second run sends
   * no second message.
   */
  'order.followParcels': {
    transactional: false,
    workerOnly: false,
    async handle({ orderId }) {
      await shipmentService.syncOrderStatus(orderId, { actorType: 'SYSTEM' });
    },
  },

  /*
   * The cache drop comes first, so the storefront, once told, reads the new values: before A-146
   * a pricing settings write asked it to revalidate while the public map was still cached.
   */
  'settings.changed': {
    transactional: false,
    workerOnly: false,
    async handle({ keys }) {
      await settingService.invalidate();
      // The engine's own copy of the pricing settings (free delivery, tax, rounding) and what
      // was priced with it.
      if (keys.some((key) => key.startsWith('pricing.'))) {
        await catalogCacheService.invalidatePricing();
      }
      storefrontRevalidator.request(['settings']);
    },
  },

  /*
   * A recount recomputes from the links and the job form answers the same work already queued or
   * running with that job, so a repeated delivery queues nothing twice. The job module is loaded
   * when needed: it reaches the job runner, which loads this file.
   */
  'catalog.new-arrivals.changed': {
    transactional: false,
    workerOnly: false,
    async handle() {
      await categoryCountsService.recount();
      await catalogCacheService.invalidateSchedule();
      const { adminJobService } = await import('../modules/jobs/adminJob.service');
      await adminJobService.enqueue({
        kind: 'collections.evaluate-all',
        options: {},
        requestedById: null,
      });
    },
  },
};

/** The topics a deliverer may claim: all of them for the worker, the fast path's for the API. */
export function deliverableTopics(includeWorkerOnly: boolean): OutboxTopic[] {
  return (Object.keys(OUTBOX_TOPICS) as OutboxTopic[]).filter(
    (topic) => includeWorkerOnly || !OUTBOX_TOPICS[topic].workerOnly,
  );
}

export function isOutboxTopic(topic: string): topic is OutboxTopic {
  return Object.prototype.hasOwnProperty.call(OUTBOX_TOPICS, topic);
}
