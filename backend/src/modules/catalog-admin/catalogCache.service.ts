import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { cache } from '../../container';
import { VIEW_WINDOW_PREFIX } from '../../drivers/cache/cache.driver';
import {
  storefrontRevalidator,
  type StorefrontCacheTag,
} from '../../services/storefrontRevalidation.service';

/**
 * The single place that knows every catalog cache key in the system.
 *
 * Prompts 2, 4 and 7 read through these prefixes; every admin write in Prompt 5 calls the matching
 * invalidator, which is why an edit shows up on the storefront without a restart. If you add a new
 * cached read, register its prefix here instead of inventing a private one.
 *
 * A-129: an invalidator drops caches only, after the write committed. What used to hang off the
 * catalog event bus here (search documents, recounts, re-pricing) is announced by the write itself,
 * in its own transaction, through `events/catalogOutbox.ts`.
 *
 *   cat:tree:*     category trees (CategoryService.getTree)
 *   cat:slug:*     single category detail (CategoryService.getBySlug)
 *   cat:attrs:*    resolved category attributes (CategoryAttributeService)
 *   attr:swatch:*  every attribute value's swatch image, resolved (publicImageService, §51)
 *   nav:*          navigation menus (NavigationService)
 *   prod:*         product detail/list caches (Prompt 7)
 *   coll:*         collection caches (Prompt 7)
 *   price:set:*    resolved pricing settings (Prompt 6), default tax class and group (5B)
 *   price:quote:*  public quotes keyed by contextHash (Prompt 6)
 *   price:ship:*   shipping zone per pincode, rates per zone (Prompt 6; used since 5B)
 *   sf:set:*       storefront settings: page sizes, popularity weights (Prompt 7)
 *   sf:list:*      product listings keyed by their filter hash (Prompt 7)
 *   sf:facet:*     facet counts keyed by scope + filter hash (Prompt 7)
 *   sf:pdp:*       assembled product detail payloads (Prompt 7)
 *   sf:sugg:*      autocomplete results (Prompt 7)
 *   sf:view:*      per-session view dedupe windows (Prompt 7)
 *   addr:pin:*     pincode autofill + serviceability lookups (Prompt 8)
 *
 * Carts themselves are deliberately absent: a cart is per-shopper, mutable and money-bearing, so it
 * is always read live from the database and re-quoted by the pricing engine. Nothing about a cart
 * is ever cached.
 */
export const CATALOG_CACHE_PREFIXES = {
  categoryTree: 'cat:tree:',
  category: 'cat:slug:',
  categoryAttributes: 'cat:attrs:',
  attributeSwatches: 'attr:swatch:',
  navigation: 'nav:',
  product: 'prod:',
  collection: 'coll:',
  pricingSettings: 'price:set:',
  pricingQuote: 'price:quote:',
  pricingShipping: 'price:ship:',
  storefrontSettings: 'sf:set:',
  storefrontListing: 'sf:list:',
  storefrontFacets: 'sf:facet:',
  storefrontPdp: 'sf:pdp:',
  storefrontSuggest: 'sf:sugg:',
  // One entry for every release (A-180, RELEASE_SHARED_PREFIXES): a deploy must not reset it.
  storefrontView: VIEW_WINDOW_PREFIX,
  addressPincode: 'addr:pin:',
  cmsPage: 'cms:page:',
  cmsBanner: 'cms:banner:',
  cmsFaq: 'cms:faq:',
  cmsHelp: 'cms:help:',
  cmsSettings: 'cms:set:',
  cmsSitemap: 'cms:sitemap:',
} as const;

/** Named separately so the pricing module does not have to know the catalog key names. */
export const PRICING_CACHE_PREFIXES = {
  settings: CATALOG_CACHE_PREFIXES.pricingSettings,
  quote: CATALOG_CACHE_PREFIXES.pricingQuote,
  shipping: CATALOG_CACHE_PREFIXES.pricingShipping,
} as const;

/** Prompt 8: the address book's only cacheable read. */
export const CART_CACHE_PREFIXES = {
  pincode: CATALOG_CACHE_PREFIXES.addressPincode,
} as const;

/** Likewise for the storefront module. */
export const STOREFRONT_CACHE_PREFIXES = {
  settings: CATALOG_CACHE_PREFIXES.storefrontSettings,
  listing: CATALOG_CACHE_PREFIXES.storefrontListing,
  facets: CATALOG_CACHE_PREFIXES.storefrontFacets,
  pdp: CATALOG_CACHE_PREFIXES.storefrontPdp,
  suggest: CATALOG_CACHE_PREFIXES.storefrontSuggest,
  view: CATALOG_CACHE_PREFIXES.storefrontView,
} as const;

export const CATALOG_CACHE_TTL = env.CATALOG_CACHE_TTL_SECONDS;

type CachePrefix = (typeof CATALOG_CACHE_PREFIXES)[keyof typeof CATALOG_CACHE_PREFIXES];

/**
 * The storefront's cache tags each backend prefix feeds (frontend `src/lib/api/endpoints.ts`).
 * Checkout-only data (quotes, shipping, pincodes, view windows) is never cached by the storefront.
 */
const STOREFRONT_TAGS: Record<CachePrefix, readonly StorefrontCacheTag[]> = {
  'cat:tree:': ['catalog'],
  'cat:slug:': ['catalog'],
  'cat:attrs:': ['catalog'],
  'attr:swatch:': ['catalog'],
  'nav:': ['nav'],
  'prod:': ['catalog'],
  'coll:': ['catalog'],
  'price:set:': ['settings'],
  'price:quote:': [],
  'price:ship:': [],
  'sf:set:': ['settings'],
  'sf:list:': ['catalog'],
  'sf:facet:': ['catalog'],
  'sf:pdp:': ['catalog'],
  'sf:sugg:': [],
  'sf:view:': [],
  'addr:pin:': [],
  'cms:page:': ['cms'],
  'cms:banner:': ['cms'],
  'cms:faq:': ['cms'],
  'cms:help:': ['cms'],
  'cms:set:': ['settings', 'cms'],
  'cms:sitemap:': [],
};

export function storefrontTagsFor(prefixes: readonly string[]): StorefrontCacheTag[] {
  const tags = new Set<StorefrontCacheTag>();
  for (const prefix of prefixes) {
    // Product-scoped keys (`sf:pdp:<slug>:`) belong to their family's prefix.
    const family = (Object.keys(STOREFRONT_TAGS) as CachePrefix[]).find((known) =>
      prefix.startsWith(known),
    );
    for (const tag of family ? STOREFRONT_TAGS[family] : []) tags.add(tag);
  }
  return [...tags];
}

async function drop(...prefixes: string[]): Promise<void> {
  try {
    await Promise.all(prefixes.map((prefix) => cache.delByPrefix(prefix)));
  } catch (error) {
    // A cache miss is always safe; a failed invalidation must not fail the write.
    logger.warn({ err: error, prefixes }, 'catalog cache invalidation failed');
  }
  storefrontRevalidator.request(storefrontTagsFor(prefixes));
}

/**
 * Everything the storefront renders from the catalog: listings, facets, PDPs, autocomplete, and
 * CMS pages, whose product, category and collection blocks are hydrated into the cached render.
 */
async function dropStorefront(): Promise<void> {
  await drop(
    CATALOG_CACHE_PREFIXES.storefrontListing,
    CATALOG_CACHE_PREFIXES.storefrontFacets,
    CATALOG_CACHE_PREFIXES.storefrontPdp,
    CATALOG_CACHE_PREFIXES.storefrontSuggest,
    CATALOG_CACHE_PREFIXES.cmsPage,
  );
}

async function dropProductCaches(): Promise<void> {
  await drop(
    CATALOG_CACHE_PREFIXES.product,
    CATALOG_CACHE_PREFIXES.categoryTree,
    CATALOG_CACHE_PREFIXES.collection,
    // A price rule, tax class or base price change must show on the very next quote.
    CATALOG_CACHE_PREFIXES.pricingQuote,
  );
  await dropStorefront();
}

/**
 * Where product images are rendered: the products' own pages (PDP keys start with the slug), and
 * every payload made of product cards. Facets, trees and prices carry no product image.
 */
function mediaBearingPrefixes(productSlugs: string[]): string[] {
  return [
    ...productSlugs.map((slug) => `${CATALOG_CACHE_PREFIXES.storefrontPdp}${slug}:`),
    CATALOG_CACHE_PREFIXES.storefrontListing,
    CATALOG_CACHE_PREFIXES.storefrontSuggest,
    CATALOG_CACHE_PREFIXES.cmsPage,
  ];
}

export const catalogCacheService = {
  prefixes: CATALOG_CACHE_PREFIXES,

  /**
   * Any structural change to the tree: create, move, reorder, rename, activate, delete. The write
   * announces which subtrees' products changed (`catalogOutbox.category`).
   */
  async invalidateCategoryTree(): Promise<void> {
    await drop(
      CATALOG_CACHE_PREFIXES.categoryTree,
      CATALOG_CACHE_PREFIXES.category,
      CATALOG_CACHE_PREFIXES.navigation,
      CATALOG_CACHE_PREFIXES.cmsPage,
    );
    await dropStorefront();
  },

  async invalidateCategory(): Promise<void> {
    await drop(
      CATALOG_CACHE_PREFIXES.category,
      CATALOG_CACHE_PREFIXES.categoryTree,
      CATALOG_CACHE_PREFIXES.categoryAttributes,
      CATALOG_CACHE_PREFIXES.navigation,
      CATALOG_CACHE_PREFIXES.cmsPage,
    );
    await dropStorefront();
  },

  /** Any attribute write; the write announces whose product text moved (`catalogOutbox`). */
  async invalidateAttributes(): Promise<void> {
    await drop(
      CATALOG_CACHE_PREFIXES.categoryAttributes,
      CATALOG_CACHE_PREFIXES.attributeSwatches,
      CATALOG_CACHE_PREFIXES.product,
    );
    await dropStorefront();
  },

  /** A product's position inside a category moved: curated grids and CMS product blocks. */
  async invalidateCategoryMerchandising(): Promise<void> {
    await drop(CATALOG_CACHE_PREFIXES.cmsPage);
    await dropStorefront();
  },

  async invalidateNavigation(): Promise<void> {
    await drop(CATALOG_CACHE_PREFIXES.navigation);
  },

  /** `productCountCache` moved: trees, category detail, landings and CMS category blocks. */
  async invalidateCategoryCounts(): Promise<void> {
    await drop(CATALOG_CACHE_PREFIXES.categoryTree, CATALOG_CACHE_PREFIXES.category);
    await dropStorefront();
  },

  /**
   * Every product write; the write announces the product (`catalogOutbox.product`), so its search
   * document is rebuilt. Brand writes drop the caches too: nothing about a brand moves a price.
   */
  async invalidateProduct(): Promise<void> {
    await dropProductCaches();
  },

  /**
   * Many products written at once outside their services (CSV import): the product caches drop
   * once; the import announces exactly these products to be re-priced and re-indexed.
   */
  async invalidateProducts(productIds: string[]): Promise<void> {
    if (productIds.length === 0) return;
    await dropProductCaches();
  },

  /**
   * Called by every pricing write: adjustments, tiers, price lists, coupons, zones, settings. The
   * writes that can move a catalog price announce it (`catalogOutbox.pricing`): exactly the
   * products they reach, or the whole index once (the leased listingReconciler).
   */
  async invalidatePricing(): Promise<void> {
    await drop(
      CATALOG_CACHE_PREFIXES.pricingSettings,
      CATALOG_CACHE_PREFIXES.pricingQuote,
      CATALOG_CACHE_PREFIXES.pricingShipping,
      CATALOG_CACHE_PREFIXES.addressPincode,
      CATALOG_CACHE_PREFIXES.product,
    );
    await dropStorefront();
  },

  /** A price window opened or closed: every cached payload that shows a price is suspect. */
  async invalidatePrices(): Promise<void> {
    await drop(
      CATALOG_CACHE_PREFIXES.pricingQuote,
      CATALOG_CACHE_PREFIXES.product,
      CATALOG_CACHE_PREFIXES.cmsPage,
    );
    await dropStorefront();
  },

  /**
   * The clock moved the catalog (listingReconciler): a scheduled product went live, a featured,
   * new-arrival or collection window ended, or category counts were recomputed. Caches only -
   * the reconciler has already re-indexed what needed it, so nothing is announced.
   */
  async invalidateSchedule(): Promise<void> {
    await drop(
      CATALOG_CACHE_PREFIXES.product,
      CATALOG_CACHE_PREFIXES.categoryTree,
      CATALOG_CACHE_PREFIXES.category,
      CATALOG_CACHE_PREFIXES.collection,
      CATALOG_CACHE_PREFIXES.navigation,
      CATALOG_CACHE_PREFIXES.cmsPage,
      CATALOG_CACHE_PREFIXES.cmsSitemap,
    );
    await dropStorefront();
  },

  async invalidateCollection(): Promise<void> {
    await drop(CATALOG_CACHE_PREFIXES.collection, CATALOG_CACHE_PREFIXES.navigation);
    await dropStorefront();
  },

  /** A product left the catalog; the write announces it (`catalogOutbox.productRemoved`). */
  async invalidateProductRemoved(): Promise<void> {
    await dropProductCaches();
  },

  /** Prompt 7: settings that change page size or the popularity formula. */
  async invalidateStorefrontSettings(): Promise<void> {
    await drop(CATALOG_CACHE_PREFIXES.storefrontSettings);
    await dropStorefront();
  },

  async invalidateStorefront(): Promise<void> {
    await dropStorefront();
  },

  /** A product's gallery changed: its own product pages and the payloads that show its image. */
  async invalidateProductMedia(productSlug: string): Promise<void> {
    await drop(...mediaBearingPrefixes([productSlug]));
  },

  /**
   * An asset's bytes, alt text or visibility changed. `productSlugs` are the products showing it;
   * `referencedBy` says which id-only references resolve it (§51), whose payloads embed its URLs.
   */
  async invalidateMedia(
    productSlugs: string[],
    referencedBy: { category?: boolean; navigation?: boolean; swatch?: boolean } = {},
  ): Promise<void> {
    const prefixes =
      productSlugs.length > 0
        ? mediaBearingPrefixes(productSlugs)
        : [CATALOG_CACHE_PREFIXES.cmsPage];
    if (referencedBy.category) {
      // Trees and details carry icons and banners; landings live under the listing prefix.
      prefixes.push(
        CATALOG_CACHE_PREFIXES.categoryTree,
        CATALOG_CACHE_PREFIXES.category,
        CATALOG_CACHE_PREFIXES.storefrontListing,
      );
    }
    if (referencedBy.navigation) prefixes.push(CATALOG_CACHE_PREFIXES.navigation);
    if (referencedBy.swatch) {
      prefixes.push(
        CATALOG_CACHE_PREFIXES.attributeSwatches,
        CATALOG_CACHE_PREFIXES.storefrontListing,
        CATALOG_CACHE_PREFIXES.storefrontFacets,
        CATALOG_CACHE_PREFIXES.storefrontPdp,
      );
    }
    // CMS pages and banners can show any asset directly.
    await drop(
      ...new Set([...prefixes, CATALOG_CACHE_PREFIXES.cmsPage, CATALOG_CACHE_PREFIXES.cmsBanner]),
    );
  },

  /**
   * Prompt 10A. A page renders products, categories and collections, so a catalog change can make
   * a rendered page wrong — but not the reverse, which is why this is one-way. The write announces
   * itself (`catalogOutbox.content`) so its search document follows. The menus go too: a PAGE
   * link is shown only while its page opens (class 1 of the Part G sweep).
   */
  async invalidateCmsPages(): Promise<void> {
    await drop(
      CATALOG_CACHE_PREFIXES.cmsPage,
      CATALOG_CACHE_PREFIXES.cmsSitemap,
      CATALOG_CACHE_PREFIXES.navigation,
    );
  },

  async invalidateCmsBanners(): Promise<void> {
    await drop(CATALOG_CACHE_PREFIXES.cmsBanner, CATALOG_CACHE_PREFIXES.cmsPage);
  },

  async invalidateCmsFaqs(): Promise<void> {
    await drop(CATALOG_CACHE_PREFIXES.cmsFaq, CATALOG_CACHE_PREFIXES.cmsPage);
  },

  async invalidateCmsHelp(): Promise<void> {
    await drop(CATALOG_CACHE_PREFIXES.cmsHelp, CATALOG_CACHE_PREFIXES.cmsSitemap);
  },

  async invalidateCmsSettings(): Promise<void> {
    await drop(
      CATALOG_CACHE_PREFIXES.cmsSettings,
      CATALOG_CACHE_PREFIXES.cmsPage,
      CATALOG_CACHE_PREFIXES.cmsSitemap,
    );
  },

  async invalidateAll(): Promise<void> {
    await drop(...Object.values(CATALOG_CACHE_PREFIXES));
  },
};
