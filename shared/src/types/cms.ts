import type {
  BannerPlacement,
  BlockType,
  ContentStatus,
  DeviceVisibility,
  FaqVisibility,
  NavigationItemType,
  PageAction,
  PagePublicationState,
  PageStatus,
  PageType,
} from '../enums';
import type { JsonValue } from './api';
import type { PublicImageDto } from './storefront';

/**
 * BC-39, A-151 - what the CMS, content and settings routes answer, as explicit DTOs: the API maps
 * every row to one of these, so a column's name or a new column never reaches a client. Each has a
 * strict Zod twin in `schemas/cms.ts` (`…DtoSchema`), which the OpenAPI document is built from.
 *
 * Instants are ISO 8601 strings in UTC. A field marked deprecated is still sent, unchanged, for the
 * clients that read it; its replacement is named beside it, and it goes in Phase 8 once both
 * clients have moved (A-151's remainder).
 */

/* ------------------------------------------------------------------- pages */

/** A block of a page's draft, as `GET /admin/cms/pages/{id}` and every page write answer it. */
export interface AdminPageBlockDto {
  id: string;
  type: BlockType;
  position: number;
  isActive: boolean;
  deviceVisibility: DeviceVisibility;
  /** The block's config after sanitising (what is stored and rendered). */
  config: Record<string, unknown>;
  /** What the editor sent, before sanitising; null when nothing was changed by it. */
  rawConfig: Record<string, unknown> | null;
  startsAt: string | null;
  endsAt: string | null;
  anchorId: string | null;
  cssClass: string | null;
  /** A-074: sent back with an edit, it makes the edit a compare-and-set. */
  version: number;
}

/**
 * A page as staff edit it (D3): its DRAFT fields and blocks, and how they stand against what
 * customers see - `liveSlug`, `state`, `liveFrom`, `liveUntil`, `hasUnpublishedChanges` and the
 * `allowedActions` the publication transition table gives.
 */
export interface AdminPageDto {
  id: string;
  /** The DRAFT slug; the URL customers see is `liveSlug`. */
  slug: string;
  title: string;
  type: PageType;
  status: PageStatus;
  template: string | null;
  excerpt: string | null;
  heroMediaId: string | null;
  ogMediaId: string | null;
  seoTitle: string | null;
  seoDescription: string | null;
  seoKeywords: string | null;
  canonicalUrl: string | null;
  noIndex: boolean;
  isSystem: boolean;
  publishedAt: string | null;
  scheduledAt: string | null;
  expiresAt: string | null;
  viewCount: number;
  version: number;
  updatedAt: string;
  /** The slug of the revision customers see now; null when nothing is live. */
  liveSlug: string | null;
  /** BC-53: what customers see of the page right now. */
  state: PagePublicationState;
  liveFrom: string | null;
  liveUntil: string | null;
  /** The draft differs from the revision it was last published or scheduled as. */
  hasUnpublishedChanges: boolean;
  allowedActions: PageAction[];
  blocks: AdminPageBlockDto[];
}

/** `GET /admin/cms/pages/{id}/revisions`: newest first; restore one by its `version`. */
export interface PageRevisionDto {
  id: string;
  version: number;
  editedById: string | null;
  editedByName: string | null;
  note: string | null;
  createdAt: string;
  /** The revision customers see now. */
  isPublished: boolean;
  /** The revision waiting to go live. */
  isScheduled: boolean;
}

/** A rendition of an image a rendered page carries. */
export interface CmsMediaSourceDto {
  label: string;
  path: string;
  url: string;
  width: number | null;
  height: number | null;
  format: string;
  deviceTarget: string;
}

/** An image a rendered page carries (its hero, its Open Graph image), with every rendition. */
export interface CmsMediaDto {
  id: string;
  url: string;
  width: number | null;
  height: number | null;
  altText: string | null;
  blurhash: string | null;
  lqip: string | null;
  dominantColorHex: string | null;
  mimeType: string;
  sources: CmsMediaSourceDto[];
}

export interface RenderedBlockDto {
  id: string;
  type: BlockType;
  position: number;
  /** BC-8: which devices show this block, so one `device=ALL` page can serve every device. */
  deviceVisibility: DeviceVisibility;
  anchorId: string | null;
  cssClass: string | null;
  config: Record<string, unknown>;
  /** Hydrated, render-ready data for this block type (products, images, FAQs, forms...). */
  data: Record<string, unknown>;
}

/** `GET /content/home`, `GET /content/pages/{slug}` and the admin preview. */
export interface RenderedPageDto {
  id: string;
  slug: string;
  title: string;
  type: string;
  status: string;
  excerpt: string | null;
  seo: {
    title: string;
    description: string | null;
    keywords: string | null;
    canonicalUrl: string | null;
    noIndex: boolean;
    ogMedia: CmsMediaDto | null;
  };
  heroMedia: CmsMediaDto | null;
  publishedAt: string | null;
  updatedAt: string;
  /** `DEFAULT_GROUP`, or `CUSTOMER_GROUP:{code}`. */
  pricingBasis: string;
  blocks: RenderedBlockDto[];
}

/* ----------------------------------------------------------------- banners */

/** `GET /content/banners`: a live banner for its placement. */
export interface BannerDto {
  id: string;
  name: string;
  placement: BannerPlacement;
  mediaId: string | null;
  mobileMediaId: string | null;
  media: PublicImageDto | null;
  mobileMedia: PublicImageDto | null;
  altText: string | null;
  headline: string | null;
  subheadline: string | null;
  ctaLabel: string | null;
  ctaUrl: string | null;
  ctaStyle: string | null;
  backgroundHex: string | null;
  textHex: string | null;
  position: number;
  deviceVisibility: DeviceVisibility;
}

/** A banner as staff manage it: `GET /admin/cms/banners`, its create and its update. */
export interface AdminBannerDto {
  id: string;
  name: string;
  placement: BannerPlacement;
  mediaId: string | null;
  mobileMediaId: string | null;
  altText: string | null;
  headline: string | null;
  subheadline: string | null;
  ctaLabel: string | null;
  ctaUrl: string | null;
  ctaStyle: string | null;
  backgroundHex: string | null;
  textHex: string | null;
  position: number;
  isActive: boolean;
  deviceVisibility: DeviceVisibility;
  startsAt: string | null;
  endsAt: string | null;
  /** The categories it shows for; empty: everywhere in its placement. */
  targetCategoryIds: string[];
  /** The collections it shows for; empty: everywhere in its placement. */
  targetCollectionIds: string[];
  /** @deprecated JSON text of `targetCategoryIds`; read that (A-151). */
  targetCategoryIdsJson: string | null;
  /** @deprecated JSON text of `targetCollectionIds`; read that (A-151). */
  targetCollectionIdsJson: string | null;
  impressionCount: number;
  clickCount: number;
  version: number;
  createdAt: string;
  updatedAt: string;
  /** @deprecated Always null here: a deleted banner is never answered (A-151). */
  deletedAt: string | null;
}

/** One IST day of a banner's impressions or clicks. */
export interface ContentViewDayDto {
  id: string;
  /** `BANNER_IMPRESSION` or `BANNER_CLICK`. */
  entityType: string;
  entityId: string;
  /** The IST calendar day, `YYYY-MM-DD`. */
  dayKey: string;
  viewCount: number;
}

/** `GET /admin/cms/banners/{id}/stats`. */
export interface BannerStatsDto {
  id: string;
  name: string;
  impressionCount: number;
  clickCount: number;
  clickThroughBp: number;
  /** The latest 60 days with a count, newest first. */
  daily: ContentViewDayDto[];
}

/* -------------------------------------------------------- announcement bar */

/** `GET /content/announcement`: the bar showing now, or null. */
export interface AnnouncementDto {
  id: string;
  message: string;
  linkUrl: string | null;
  linkLabel: string | null;
  backgroundHex: string | null;
  textHex: string | null;
  isDismissible: boolean;
}

/** An announcement bar as staff manage it. */
export interface AdminAnnouncementDto extends AnnouncementDto {
  startsAt: string | null;
  endsAt: string | null;
  isActive: boolean;
  position: number;
  deviceVisibility: DeviceVisibility;
  version: number;
  createdAt: string;
  updatedAt: string;
  /** @deprecated Always null here: a deleted bar is never answered (A-151). */
  deletedAt: string | null;
}

/* ------------------------------------------------------------ testimonials */

/** A testimonial as staff manage it (`/admin/cms/testimonials`). */
export interface TestimonialDto {
  id: string;
  authorName: string;
  authorLocation: string | null;
  authorRole: string | null;
  avatarMediaId: string | null;
  quote: string;
  /** Basis points: 50000 = 5 stars. */
  ratingBp: number | null;
  productId: string | null;
  /** Its photos, in order. */
  mediaIds: string[];
  /** @deprecated JSON text of `mediaIds`; read that (A-151). */
  mediaIdsJson: string | null;
  isFeatured: boolean;
  position: number;
  isActive: boolean;
  capturedAt: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  /** @deprecated Always null here: a deleted testimonial is never answered (A-151). */
  deletedAt: string | null;
}

/** `GET /content/testimonials`: the testimonial with its avatar resolved. */
export interface PublicTestimonialDto extends TestimonialDto {
  avatar: PublicImageDto | null;
}

/* ------------------------------------------------------------------ stores */

export interface OpeningHoursDto {
  day: 'MON' | 'TUE' | 'WED' | 'THU' | 'FRI' | 'SAT' | 'SUN';
  /** `HH:mm`, IST. */
  opens: string;
  closes: string;
  closed: boolean;
}

/** A store as staff manage it (`/admin/cms/stores`). */
export interface StoreDto {
  id: string;
  name: string;
  slug: string;
  addressLine1: string;
  addressLine2: string | null;
  city: string;
  state: string;
  stateCode: string;
  pincode: string;
  phone: string | null;
  email: string | null;
  mapsUrl: string | null;
  latitude: number | null;
  longitude: number | null;
  /** Its opening hours by day; null when none are set. */
  openingHours: OpeningHoursDto[] | null;
  /** @deprecated JSON text of `openingHours`; read that (A-151). */
  openingHoursJson: string | null;
  /** Its photos, in order. */
  mediaIds: string[];
  /** @deprecated JSON text of `mediaIds`; read that (A-151). */
  mediaIdsJson: string | null;
  isActive: boolean;
  position: number;
  isFlagship: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
  /** @deprecated Always null here: a deleted store is never answered (A-151). */
  deletedAt: string | null;
}

/** `GET /content/stores`: the store with its photos resolved (one deleted or not READY is left out). */
export interface PublicStoreDto extends StoreDto {
  images: PublicImageDto[];
}

/* -------------------------------------------------------------- navigation */

/** `GET /admin/navigation`: a menu, without its items. */
export interface AdminNavigationMenuDto {
  id: string;
  key: string;
  name: string;
  isActive: boolean;
  /** F4 (A-170): the menu's version, which every write to it or its items moves. */
  version?: number;
  createdAt: string;
  updatedAt: string;
}

/** A navigation item as staff manage it. */
export interface AdminNavigationItemDto {
  id: string;
  menuId: string;
  parentId: string | null;
  label: string;
  type: NavigationItemType;
  position: number;
  isActive: boolean;
  isHighlighted: boolean;
  badgeText: string | null;
  badgeColor: string | null;
  url: string | null;
  categoryId: string | null;
  collectionId: string | null;
  leadFormKey: string | null;
  iconMediaId: string | null;
  menuColumn: number | null;
  openInNewTab: boolean;
  createdAt: string;
  updatedAt: string;
  /** F4 (A-170): on an item write's answer, the menu's version after the write. */
  menuVersion?: number;
}

/** `GET /admin/navigation/{key}`: the menu with every item, flat, parents first. */
export interface AdminNavigationMenuDetailDto extends AdminNavigationMenuDto {
  items: AdminNavigationItemDto[];
}

/* --------------------------------------------------------------------- FAQ */

/** `GET /content/faqs`: a live FAQ. */
export interface FaqDto {
  id: string;
  faqCategoryId: string | null;
  question: string;
  answer: string;
  visibility: FaqVisibility;
  position: number;
  helpfulYes: number;
  helpfulNo: number;
}

/** A FAQ as staff manage it (`/admin/cms/faqs`). */
export interface AdminFaqDto extends FaqDto {
  isActive: boolean;
  /** The products it is shown for; empty with no categories either: everywhere. */
  targetProductIds: string[];
  /** The categories it is shown for. */
  targetCategoryIds: string[];
  /** @deprecated JSON text of `targetProductIds`; read that (A-151). */
  targetProductIdsJson: string | null;
  /** @deprecated JSON text of `targetCategoryIds`; read that (A-151). */
  targetCategoryIdsJson: string | null;
  viewCount: number;
  version: number;
  createdAt: string;
  updatedAt: string;
  /** @deprecated Always null here: a deleted FAQ is never answered (A-151). */
  deletedAt: string | null;
}

/** A FAQ category: `GET /content/faq-categories` (live ones) and `/admin/cms/faq-categories`. */
export interface FaqCategoryDto {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  iconMediaId: string | null;
  position: number;
  isActive: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
  /** @deprecated Always null here: a deleted category is never answered (A-151). */
  deletedAt: string | null;
}

/* ------------------------------------------------------------- help centre */

/** A help category, as the admin tree and the public pages carry it. */
export interface HelpCategoryDto {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  iconMediaId: string | null;
  parentId: string | null;
  /** The slugs from the root, `/`-separated. */
  path: string;
  depth: number;
  position: number;
  isActive: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
  /** @deprecated Always null here: a deleted category is never answered (A-151). */
  deletedAt: string | null;
}

/** A category of the tree, with its sub-categories. */
export interface HelpCategoryNodeDto extends HelpCategoryDto {
  children: HelpCategoryNodeDto[];
}

/** A published article, as a list or a link names it. */
export interface HelpArticleSummaryDto {
  id: string;
  slug: string;
  title: string;
  excerpt: string | null;
}

/** `GET /content/help`: the live tree and up to eight articles to start from. */
export interface HelpOverviewDto {
  categories: HelpCategoryNodeDto[];
  featured: (HelpArticleSummaryDto & { helpCategoryId: string })[];
}

/** `GET /content/help/{categorySlug}`: a live category, its live sub-categories, its articles. */
export interface HelpCategoryPageDto {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  children: HelpCategoryDto[];
  articles: HelpArticleSummaryDto[];
}

/** `GET /content/help/articles/{slug}`: a published article, ready to show. */
export interface HelpArticleDto {
  id: string;
  slug: string;
  title: string;
  excerpt: string | null;
  /** Sanitised HTML rendered from the article's markdown. */
  bodyHtml: string;
  helpCategoryId: string;
  helpfulYes: number;
  helpfulNo: number;
  seoTitle: string | null;
  seoDescription: string | null;
  publishedAt: string | null;
  related: HelpArticleSummaryDto[];
}

/** A help article as staff manage it (`/admin/cms/help/articles`). */
export interface AdminHelpArticleDto {
  id: string;
  helpCategoryId: string;
  slug: string;
  title: string;
  excerpt: string | null;
  bodyMarkdown: string;
  bodyHtml: string;
  status: ContentStatus;
  position: number;
  viewCount: number;
  helpfulYes: number;
  helpfulNo: number;
  /** The articles shown with it, in order. */
  relatedArticleIds: string[];
  /** @deprecated JSON text of `relatedArticleIds`; read that (A-151). */
  relatedArticleIdsJson: string | null;
  seoTitle: string | null;
  seoDescription: string | null;
  publishedAt: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  /** @deprecated Always null here: a deleted article is never answered (A-151). */
  deletedAt: string | null;
}

/* ---------------------------------------------------------------- settings */

/**
 * `GET /admin/content/settings` and its PUT: every setting of the content, SEO and CMS groups, and
 * the optional public ones the content screen sets (BC-35, BC-38), by key, as stored.
 */
export type ContentSettingsDto = Record<string, JsonValue>;

/**
 * `GET /settings/public` (R8, R9): every public setting by key, values as their type decodes them
 * (numbers and booleans are not strings). The keys a client relies on are named; the map carries
 * the others too, and `?group=` narrows it.
 */
export interface PublicSettingsDto {
  [key: string]: JsonValue | undefined;
  /** BC-75: the whole hours after placing in which a shopper may still cancel online. */
  'order.cancellation_window_hours'?: number;
  /** The whole days after delivery a return may still be raised in. */
  'fulfilment.return_window_days'?: number;
  /** BC-35: present only while set. */
  'checkout.assisted_enquiry_form'?: string;
  /** BC-38: present only while set. */
  'shipping.typical_eta_days'?: { min: number; max: number };
}

/* --------------------------------------------------------------------- SEO */

/** `GET /admin/seo/preview/{type}/{id}`: the meta a page, product, category... is served with. */
export type SeoMetaDto =
  | { found: false }
  | {
      found: true;
      entityType: 'PAGE' | 'PRODUCT' | 'CATEGORY' | 'COLLECTION' | 'HELP_ARTICLE';
      title: string;
      description: string | null;
      canonical: string;
      noIndex: boolean;
      robots: string;
      openGraph: {
        title: string;
        description: string | null;
        url: string;
        type: string;
        mediaId: string | null;
      };
      twitter: { card: string; title: string; description: string | null };
      jsonLd: Record<string, unknown>;
    };

/** `POST /admin/seo/sitemap/rebuild`: how many URLs each sitemap section now lists. */
export interface SitemapRebuildDto {
  sections: Record<string, number>;
}
