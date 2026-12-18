import { mediaIdsIn } from '@shared/cms/blockRegistry';
import {
  isBlockType,
  type BlockType,
  type ContentDevice,
  type DeviceVisibility,
} from '@shared/enums';
import type { CmsMediaDto, RenderedBlockDto, RenderedPageDto } from '@shared/types/cms';

import { logger } from '../../config/logger';
import { storage } from '../../container';
import { cmsHydrationRepository, type CmsMediaRow } from '../../repositories/cms.repository';
import { pageRepository } from '../../repositories/page.repository';
import {
  storefrontRepository,
  type ProductCardRow,
} from '../../repositories/storefront.repository';
import { categoryService } from '../../services/category.service';
import { jsonColumn } from '../../utils/jsonColumn';
import { AppError } from '../../utils/AppError';
import { clock } from '../../utils/clock';
import { publicImageService } from '../media/publicImage.service';
import { toProductCard } from '../storefront/card.mapper';
import { merchandisingAt } from '../storefront/merchandising';
import { productQueryService } from '../storefront/productQuery.service';
import { settingsService } from '../storefront/storefrontSettings.service';

import { bannerService } from './banner.service';
import { cmsCacheService } from './cmsCache.service';
import { storeService } from './content.service';
import { pageLive } from './pageLive';
import type { RenderablePage } from './pageSnapshot';

const blockConfig = jsonColumn<Record<string, unknown>>(undefined, 'PageBlock.configJson');

/**
 * THE public read path.
 *
 * The rule that shapes this entire file: hydration costs a FIXED number of queries regardless of
 * how many blocks the page has. A naive renderer loops the blocks and fetches what each one needs,
 * and the homepage — which is the single most requested URL on the site — then costs forty
 * queries. So this works in phases: collect what every block wants, fetch it all in batches, then
 * map. `cms-hydration.test.ts` counts the queries and fails if the budget regresses.
 *
 * Unknown block types are FILTERED, never thrown. A page saved by a newer deployment must not take
 * the storefront down after a rollback.
 */

export interface RenderOptions {
  /** `ALL` (BC-8): every block, whatever its device; each says which devices show it. */
  device?: ContentDevice;
  customerId?: string | null;
  customerGroupId?: string | null;
  /** Admin preview: render drafts and ignore scheduling. */
  preview?: boolean;
}

/** BC-39: the rendered page is the shared `RenderedPageDto`, each block a `RenderedBlockDto`. */
export type RenderedBlock = RenderedBlockDto;

export type RenderedPage = RenderedPageDto;

function mediaDto(row: CmsMediaRow | undefined): CmsMediaDto | null {
  if (!row) return null;

  // Resolved by the driver, never read from the column written at upload time: a base-URL or CDN
  // change must reach every page at once.
  return {
    id: row.id,
    url: storage.url(row.path),
    width: row.width,
    height: row.height,
    altText: row.altText,
    blurhash: row.blurhash,
    lqip: row.lqipDataUri,
    dominantColorHex: row.dominantColorHex,
    mimeType: row.mimeType,
    sources: row.variants.map((variant) => ({
      label: variant.label,
      path: variant.path,
      url: storage.url(variant.path),
      width: variant.width,
      height: variant.height,
      format: variant.format,
      deviceTarget: variant.deviceTarget,
    })),
  };
}

function inWindow(startsAt: Date | null, endsAt: Date | null, now: Date): boolean {
  if (startsAt && startsAt > now) return false;
  if (endsAt && endsAt <= now) return false;
  return true;
}

/**
 * Class 2 (the Part G sweep, S9) - a COUNTDOWN_DEAL counts down to its own `endsAt`: once that has
 * passed (or it has none to count to) there is no deal to show, so it leaves the render as an
 * ended block window does, rather than every client hiding it by its own clock.
 */
function dealOver(type: string, config: Record<string, unknown>, now: Date): boolean {
  if (type !== 'COUNTDOWN_DEAL') return false;
  const endsAt = typeof config.endsAt === 'string' ? Date.parse(config.endsAt) : Number.NaN;
  return Number.isNaN(endsAt) || endsAt <= now.getTime();
}

function matchesDevice(visibility: string, device: ContentDevice): boolean {
  if (visibility === 'ALL' || device === 'ALL') return true;
  return visibility === (device === 'MOBILE' ? 'MOBILE_ONLY' : 'DESKTOP_ONLY');
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asStrings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export const pageRendererService = {
  /** The live home page (D3, A-101): its live revision, inside its window. */
  async renderHome(options: RenderOptions = {}): Promise<RenderedPage> {
    const row = await pageRepository.findLiveHome(clock.now());
    const page = row ? await pageLive.pageOf(row) : null;
    if (!page) throw AppError.notFound('No published home page');

    return this.hydrate(page, options);
  },

  async renderBySlug(slug: string, options: RenderOptions = {}): Promise<RenderedPage> {
    if (options.preview) return this.renderPage(slug, options);

    // Card prices are quoted for the caller, so the entry belongs to their pricing audience.
    const audience = await productQueryService.pricingAudience(options.customerId ?? null);
    const cacheKey = cmsCacheService.pageKey(slug, audience.key, options.device ?? 'DESKTOP');
    return cmsCacheService.wrap(cacheKey, () => this.renderPage(slug, options));
  },

  /**
   * D3 (A-052): the public render is the page's LIVE revision, found by its live slug, never the
   * draft an editor is changing. The admin preview (`preview`) renders the draft by its slug.
   */
  async renderPage(slug: string, options: RenderOptions): Promise<RenderedPage> {
    if (options.preview) {
      const draft = await pageRepository.findBySlug(slug);
      if (!draft) throw AppError.notFound('Page not found', { slug });
      return this.hydrate(draft, options);
    }

    // A scheduled page must be invisible before its time, and indistinguishable from absent.
    const row = await pageRepository.findLiveBySlug(slug, clock.now());
    const page = row ? await pageLive.pageOf(row) : null;
    if (!page) throw AppError.notFound('Page not found', { slug });

    return this.hydrate(page, options);
  },

  /* ------------------------------------------------------------ hydrate */

  async hydrate(page: RenderablePage, options: RenderOptions = {}): Promise<RenderedPage> {
    const now = clock.now();
    const device = options.device ?? 'DESKTOP';
    // The catalog's storefront settings, cached (R8): the cards' badges and new-arrival window,
    // what a product block drawing from a category lists (A-349), and the out-of-stock policy
    // every product block follows as the listings do (A-350).
    const settings = await settingsService.read();
    const merchandising = merchandisingAt(settings, now);
    const hideOutOfStock = !settings.showOutOfStock;

    /* Phase 0 — decide which blocks are in play at all. */
    const live = page.blocks.filter((block) => {
      if (!options.preview && !block.isActive) return false;
      if (!options.preview && !inWindow(block.startsAt, block.endsAt, now)) return false;
      if (!matchesDevice(block.deviceVisibility, device)) return false;

      return true;
    });

    const parsed = live
      .map((block) => ({ block, config: blockConfig.parse(block.configJson, {}) }))
      .filter((entry) => {
        // Filtered, not thrown: a block type this deployment does not know is not an outage.
        if (isBlockType(entry.block.type)) {
          return options.preview || !dealOver(entry.block.type, entry.config, now);
        }
        logger.warn({ type: entry.block.type }, 'cms: unknown block type filtered out');
        return false;
      });

    /* Phase 1 — collect what every block wants, before fetching anything. */
    const want = {
      media: new Set<string>(),
      /** The categories CATEGORY_CIRCLES shows, as rows. */
      categories: new Set<string>(),
      /** The categories product blocks draw products from (A-328: only these read members). */
      memberCategories: new Set<string>(),
      collections: new Set<string>(),
      products: new Set<string>(),
      faqs: new Set<string>(),
      faqVisibilities: new Set<string>(),
      brands: new Set<string>(),
      bannerPlacements: new Set<string>(),
      /** Testimonials blocks name, and how many the others show from the featured-first order. */
      testimonialIds: new Set<string>(),
      testimonialLimit: 0,
      needsStores: false,
      perCollection: 8,
      perCategory: 8,
      faqLimit: 6,
    };

    if (page.heroMediaId) want.media.add(page.heroMediaId);
    if (page.ogMediaId) want.media.add(page.ogMediaId);

    for (const { block, config } of parsed) {
      const type = block.type as BlockType;

      for (const id of mediaIdsIn(type, config)) want.media.add(id);

      switch (type) {
        case 'CATEGORY_CIRCLES':
          for (const id of asStrings(config.categoryIds)) want.categories.add(id);
          break;

        case 'FEATURED_COLLECTION':
        case 'COUNTDOWN_DEAL': {
          const id = asString(config.collectionId);
          if (id) want.collections.add(id);
          want.perCollection = Math.max(want.perCollection, asNumber(config.limit, 8));
          break;
        }

        case 'PRODUCT_GRID':
        case 'PRODUCT_CAROUSEL': {
          for (const id of asStrings(config.productIds)) want.products.add(id);

          const collectionId = asString(config.collectionId);
          if (collectionId) want.collections.add(collectionId);

          const categoryId = asString(config.categoryId);
          if (categoryId) want.memberCategories.add(categoryId);

          want.perCollection = Math.max(want.perCollection, asNumber(config.limit, 8));
          want.perCategory = Math.max(want.perCategory, asNumber(config.limit, 8));
          break;
        }

        case 'FAQ_ACCORDION': {
          for (const id of asStrings(config.faqIds)) want.faqs.add(id);

          const visibility = asString(config.visibility);
          if (visibility) want.faqVisibilities.add(visibility);

          want.faqLimit = Math.max(want.faqLimit, asNumber(config.limit, 6));
          break;
        }

        case 'TESTIMONIALS': {
          const named = asStrings(config.testimonialIds);
          for (const id of named) want.testimonialIds.add(id);
          if (named.length === 0) {
            want.testimonialLimit = Math.max(want.testimonialLimit, asNumber(config.limit, 6));
          }
          break;
        }

        case 'STORE_LOCATOR':
          want.needsStores = true;
          break;

        case 'BRAND_STRIP':
          for (const id of asStrings(config.brandIds)) want.brands.add(id);
          break;

        case 'HERO_SLIDER':
          want.bannerPlacements.add('HOME_HERO');
          break;

        default:
          break;
      }
    }

    /*
     * Phase 2 — membership lookups (product ids before cards), and the rows blocks show directly,
     * whose own media ids (icons, banners, avatars, logos, store photos) must reach the one media
     * query below.
     *
     * A category under a deactivated parent is not live even though its own row is active; and a
     * product block drawing from a category shows the first products that category's own page
     * lists (A-349: its live subtree, a rule category's fact, the page's order), worked out from
     * the same one read of the tree, in one statement for every such category.
     */
    const categoryReads = async () => {
      if (want.categories.size === 0 && want.memberCategories.size === 0) {
        return { liveCategories: new Set<string>(), byCategory: new Map<string, string[]>() };
      }
      const tree = await categoryService.liveTree();
      const byCategory = await productQueryService.firstOfCategoryPages(
        [...want.memberCategories],
        want.perCategory,
        { tree, settings, now },
      );
      return { liveCategories: tree.live, byCategory };
    };

    const [
      collectionMembers,
      { liveCategories, byCategory },
      categoryRows,
      collections,
      firstTestimonials,
      namedTestimonials,
      stores,
      brands,
      banners,
    ] = await Promise.all([
      cmsHydrationRepository.collectionMembers(
        [...want.collections],
        want.perCollection,
        now,
        hideOutOfStock,
      ),
      categoryReads(),
      cmsHydrationRepository.categoriesByIds([...want.categories]),
      cmsHydrationRepository.collectionsByIds([...want.collections], now),
      cmsHydrationRepository.testimonials(want.testimonialLimit),
      cmsHydrationRepository.testimonialsByIds([...want.testimonialIds]),
      want.needsStores ? cmsHydrationRepository.stores() : Promise.resolve([]),
      cmsHydrationRepository.brandsByIds([...want.brands]),
      want.bannerPlacements.size > 0
        ? bannerService.forPlacements([...want.bannerPlacements], device, now)
        : Promise.resolve([]),
    ]);
    const testimonials = [...firstTestimonials, ...namedTestimonials];

    for (const id of [
      ...categoryRows.map((row) => row.iconMediaId),
      ...collections.map((row) => row.bannerMediaId),
      ...testimonials.map((row) => row.avatarMediaId),
      ...brands.map((row) => row.logoMediaId),
      ...stores.flatMap((row) => storeService.mediaIdsOf(row)),
      ...bannerService.mediaIdsOf(banners),
    ]) {
      if (id) want.media.add(id);
    }

    /*
     * A-315 class: a block shows the products of a collection or a category only while shoppers
     * can open it, by the predicates of its own page (which answers 404 otherwise): a collection
     * deleted, switched off or outside its window shows none (and a category hidden or under a
     * hidden parent lists none above).
     */
    const liveCollections = new Set(collections.map((row) => row.id));

    const byCollection = new Map<string, string[]>();
    for (const row of collectionMembers) {
      if (!liveCollections.has(row.collectionId)) continue;
      const list = byCollection.get(row.collectionId) ?? [];
      if (list.length < want.perCollection) list.push(row.productId);
      byCollection.set(row.collectionId, list);
    }

    for (const ids of [...byCollection.values(), ...byCategory.values()]) {
      for (const id of ids) want.products.add(id);
    }

    /* Phase 3 — every remaining entity the page needs, in parallel batches. */
    const productIds = [...want.products];

    const [cards, media, faqsById, faqsByVisibility] = await Promise.all([
      productIds.length > 0 ? storefrontRepository.findCards(productIds) : Promise.resolve([]),
      cmsHydrationRepository.mediaByIds([...want.media]),
      cmsHydrationRepository.faqsByIds([...want.faqs]),
      cmsHydrationRepository.faqsByVisibility([...want.faqVisibilities], want.faqLimit),
    ]);

    /* Phase 4 — one batched quote for every product on the page (P6 is the only price path). */
    const identity = { customerId: options.customerId ?? null };

    const categories = categoryRows.filter((row) => liveCategories.has(row.id));

    const [displayPrices, pricingBasis, swatchImages] = await Promise.all([
      productQueryService.resolveDisplayPrices(cards as ProductCardRow[], identity),
      productQueryService.pricingBasis(identity.customerId),
      publicImageService.swatchesForCards(cards as ProductCardRow[]),
    ]);

    const cardById = new Map(
      (cards as ProductCardRow[]).map((row) => [
        row.id,
        toProductCard(
          row,
          {
            pricePaise: displayPrices.get(row.id) ?? row.basePricePaise,
            indexed: { minPricePaise: null, maxPricePaise: null },
          },
          merchandising,
          swatchImages,
        ),
      ]),
    );

    const mediaById = new Map(media.map((row) => [row.id, row]));
    // Banners and store photos use the public image shape, from the same rows (§51).
    const images = publicImageService.fromCmsRows(media);
    const categoryById = new Map(categories.map((row) => [row.id, row]));
    const collectionById = new Map(collections.map((row) => [row.id, row]));
    const faqById = new Map(faqsById.map((row) => [row.id, row]));
    const brandById = new Map(brands.map((row) => [row.id, row]));
    const testimonialById = new Map(testimonials.map((row) => [row.id, row]));
    const storeById = new Map(stores.map((row) => [row.id, row]));

    /*
     * A-350 - with `catalog.show_out_of_stock` off, no product block shows what the listings leave
     * out: a collection's and a category's are left out in their reads, before the cut, and the
     * products picked by hand here, by the card's availability (`isVariantAvailable`, the twin of
     * the listing's `IN_STOCK`), before the block's limit.
     */
    const cardsFor = (ids: string[], limit: number) =>
      ids
        .map((id) => cardById.get(id))
        .filter((card): card is NonNullable<typeof card> => card !== undefined)
        .filter((card) => !hideOutOfStock || card.inStock)
        .slice(0, limit);

    /* Phase 5 — map. No queries beyond this point. */
    const blocks: RenderedBlock[] = parsed.map(({ block, config }) => {
      const type = block.type as BlockType;
      let data: Record<string, unknown> = {};

      switch (type) {
        case 'HERO_SLIDER':
          data = {
            slides: (Array.isArray(config.slides) ? config.slides : []).map((slide) => {
              const entry = slide as Record<string, unknown>;
              return {
                ...entry,
                media: mediaDto(mediaById.get(String(entry.mediaId))),
                mobileMedia: mediaDto(mediaById.get(String(entry.mobileMediaId))),
              };
            }),
            banners: banners.map((banner) => bannerService.toDto(banner, images)),
          };
          break;

        case 'CATEGORY_CIRCLES':
          data = {
            categories: asStrings(config.categoryIds)
              .map((id) => categoryById.get(id))
              .filter((row): row is NonNullable<typeof row> => row !== undefined)
              .map((row) => ({
                id: row.id,
                slug: row.slug,
                name: row.name,
                path: row.path,
                productCount: row.productCountCache,
                // A-349 class (BC-12): what the category's own page lists, sub-categories' too.
                listingCount: row.listingCountCache ?? row.productCountCache,
                icon: mediaDto(mediaById.get(String(row.iconMediaId))),
              })),
          };
          break;

        case 'FEATURED_COLLECTION':
        case 'COUNTDOWN_DEAL': {
          const collectionId = asString(config.collectionId) ?? '';
          const collection = collectionById.get(collectionId);
          const limit = asNumber(config.limit, 8);

          data = {
            collection: collection
              ? {
                  id: collection.id,
                  slug: collection.slug,
                  name: collection.name,
                  description: collection.description,
                  banner: mediaDto(mediaById.get(String(collection.bannerMediaId))),
                }
              : null,
            products: cardsFor(byCollection.get(collectionId) ?? [], limit),
          };
          break;
        }

        case 'PRODUCT_GRID':
        case 'PRODUCT_CAROUSEL': {
          const limit = asNumber(config.limit, 8);
          const explicit = asStrings(config.productIds);

          const ids =
            explicit.length > 0
              ? explicit
              : (byCollection.get(asString(config.collectionId) ?? '') ??
                byCategory.get(asString(config.categoryId) ?? '') ??
                []);

          data = { products: cardsFor(ids, limit) };
          break;
        }

        case 'FAQ_ACCORDION': {
          const explicit = asStrings(config.faqIds);
          const limit = asNumber(config.limit, 6);

          const items =
            explicit.length > 0
              ? explicit.map((id) => faqById.get(id)).filter(Boolean)
              : faqsByVisibility.filter((faq) => faq.visibility === asString(config.visibility));

          data = { faqs: items.slice(0, limit) };
          break;
        }

        case 'TESTIMONIALS': {
          const explicit = asStrings(config.testimonialIds);
          const chosen =
            explicit.length > 0
              ? explicit
                  .map((id) => testimonialById.get(id))
                  .filter((row): row is NonNullable<typeof row> => row !== undefined)
              : firstTestimonials.filter((row) => config.featuredOnly === false || row.isFeatured);

          data = {
            testimonials: chosen.slice(0, asNumber(config.limit, 6)).map((row) => ({
              id: row.id,
              authorName: row.authorName,
              authorLocation: row.authorLocation,
              authorRole: row.authorRole,
              quote: row.quote,
              ratingBp: row.ratingBp,
              isFeatured: row.isFeatured,
              avatar: mediaDto(mediaById.get(String(row.avatarMediaId))),
            })),
          };
          break;
        }

        case 'STORE_LOCATOR': {
          const explicit = asStrings(config.storeIds);
          const chosen =
            explicit.length > 0
              ? explicit
                  .map((id) => storeById.get(id))
                  .filter((row): row is NonNullable<typeof row> => row !== undefined)
              : stores;
          data = { stores: chosen.map((store) => storeService.withImages(store, images)) };
          break;
        }

        case 'BRAND_STRIP':
          data = {
            brands: asStrings(config.brandIds)
              .map((id) => brandById.get(id))
              .filter(Boolean)
              .map((row) => ({ ...row, logo: mediaDto(mediaById.get(String(row!.logoMediaId))) })),
          };
          break;

        case 'BANNER_FULL':
        case 'IMAGE_WITH_TEXT':
        case 'LEAD_FORM_CTA':
        case 'VIDEO_EMBED':
          data = {
            media: mediaDto(mediaById.get(String(config.mediaId ?? config.posterMediaId))),
            mobileMedia: mediaDto(mediaById.get(String(config.mobileMediaId))),
          };
          break;

        case 'BANNER_SPLIT':
          data = {
            panels: (Array.isArray(config.panels) ? config.panels : []).map((panel) => {
              const entry = panel as Record<string, unknown>;
              return { ...entry, media: mediaDto(mediaById.get(String(entry.mediaId))) };
            }),
          };
          break;

        case 'USP_STRIP':
        case 'TRUST_BADGES':
        case 'INSTAGRAM_GRID':
          data = {
            items: (Array.isArray(config.items) ? config.items : []).map((item) => {
              const entry = item as Record<string, unknown>;
              return {
                ...entry,
                media: mediaDto(mediaById.get(String(entry.mediaId ?? entry.iconMediaId))),
              };
            }),
          };
          break;

        default:
          data = {};
          break;
      }

      return {
        id: block.id,
        type,
        position: block.position,
        deviceVisibility: block.deviceVisibility as DeviceVisibility,
        anchorId: block.anchorId,
        cssClass: block.cssClass,
        config,
        data,
      };
    });

    return {
      id: page.id,
      slug: page.slug,
      title: page.title,
      type: page.type,
      status: page.status,
      excerpt: page.excerpt,
      seo: {
        title: page.seoTitle ?? page.title,
        description: page.seoDescription,
        keywords: page.seoKeywords,
        canonicalUrl: page.canonicalUrl,
        noIndex: page.noIndex,
        ogMedia: mediaDto(mediaById.get(String(page.ogMediaId))),
      },
      heroMedia: mediaDto(mediaById.get(String(page.heroMediaId))),
      publishedAt: page.publishedAt?.toISOString() ?? null,
      updatedAt: page.updatedAt.toISOString(),
      pricingBasis,
      blocks,
    };
  },
};
