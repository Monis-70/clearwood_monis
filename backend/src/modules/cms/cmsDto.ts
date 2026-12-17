import type {
  AnnouncementBar,
  Banner,
  ContentView,
  Faq,
  FaqCategory,
  HelpArticle,
  HelpCategory,
  StoreLocation,
  Testimonial,
} from '@prisma/client';
import { z } from 'zod';

import type {
  BannerPlacement,
  ContentStatus,
  DeviceVisibility,
  FaqVisibility,
  NavigationItemType,
} from '@shared/enums';
import type {
  AdminAnnouncementDto,
  AdminBannerDto,
  AdminFaqDto,
  AdminHelpArticleDto,
  AdminNavigationItemDto,
  AdminNavigationMenuDetailDto,
  AdminNavigationMenuDto,
  BannerStatsDto,
  ContentViewDayDto,
  FaqCategoryDto,
  FaqDto,
  HelpArticleSummaryDto,
  HelpCategoryDto,
  HelpCategoryNodeDto,
  OpeningHoursDto,
  PublicStoreDto,
  PublicTestimonialDto,
  StoreDto,
  TestimonialDto,
} from '@shared/types/cms';
import type { PublicImageDto } from '@shared/types/storefront';

import { jsonColumn } from '../../utils/jsonColumn';

/**
 * BC-39, A-151 - every CMS and content row leaves the API through one of these, as its shared DTO
 * (`@shared/types/cms`): the DTO's fields by name, never the row, so a column renamed or added
 * never reaches a client. A JSON column is answered parsed beside its text, which stays for the
 * clients that read it until Phase 8 (deprecated in OpenAPI).
 */

const iso = (value: Date): string => value.toISOString();
const isoOrNull = (value: Date | null): string | null => (value ? value.toISOString() : null);

const idListColumn = jsonColumn(z.array(z.string()), 'CMS id list');

/** A stored id list; none, or one that does not parse, is an empty list. */
function idsOf(raw: string | null): string[] {
  return idListColumn.parse(raw, []);
}

const hoursColumn = jsonColumn<unknown>(undefined, 'StoreLocation.openingHoursJson');

/** Older rows may lack `closed`: it was optional before the input schema defaulted it. */
const storedHoursSchema = z.array(
  z.object({
    day: z.enum(['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN']),
    opens: z.string(),
    closes: z.string(),
    closed: z.boolean().default(false),
  }),
);

/** A store's opening hours, parsed; null when none are set or they do not read as hours. */
function openingHoursOf(raw: string | null): OpeningHoursDto[] | null {
  const parsed = storedHoursSchema.safeParse(hoursColumn.parseOrNull(raw));
  return parsed.success ? parsed.data : null;
}

/* ----------------------------------------------------------------- banners */

export function toAdminBannerDto(row: Banner): AdminBannerDto {
  return {
    id: row.id,
    name: row.name,
    placement: row.placement as BannerPlacement,
    mediaId: row.mediaId,
    mobileMediaId: row.mobileMediaId,
    altText: row.altText,
    headline: row.headline,
    subheadline: row.subheadline,
    ctaLabel: row.ctaLabel,
    ctaUrl: row.ctaUrl,
    ctaStyle: row.ctaStyle,
    backgroundHex: row.backgroundHex,
    textHex: row.textHex,
    position: row.position,
    isActive: row.isActive,
    deviceVisibility: row.deviceVisibility as DeviceVisibility,
    startsAt: isoOrNull(row.startsAt),
    endsAt: isoOrNull(row.endsAt),
    targetCategoryIds: idsOf(row.targetCategoryIdsJson),
    targetCollectionIds: idsOf(row.targetCollectionIdsJson),
    targetCategoryIdsJson: row.targetCategoryIdsJson,
    targetCollectionIdsJson: row.targetCollectionIdsJson,
    impressionCount: row.impressionCount,
    clickCount: row.clickCount,
    version: row.version,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    deletedAt: isoOrNull(row.deletedAt),
  };
}

export function toContentViewDayDto(row: ContentView): ContentViewDayDto {
  return {
    id: row.id,
    entityType: row.entityType,
    entityId: row.entityId,
    dayKey: row.dayKey,
    viewCount: row.viewCount,
  };
}

export function toBannerStatsDto(
  banner: Banner,
  daily: ContentView[],
  clickThroughBp: number,
): BannerStatsDto {
  return {
    id: banner.id,
    name: banner.name,
    impressionCount: banner.impressionCount,
    clickCount: banner.clickCount,
    clickThroughBp,
    daily: daily.map(toContentViewDayDto),
  };
}

export function toAdminAnnouncementDto(row: AnnouncementBar): AdminAnnouncementDto {
  return {
    id: row.id,
    message: row.message,
    linkUrl: row.linkUrl,
    linkLabel: row.linkLabel,
    backgroundHex: row.backgroundHex,
    textHex: row.textHex,
    isDismissible: row.isDismissible,
    startsAt: isoOrNull(row.startsAt),
    endsAt: isoOrNull(row.endsAt),
    isActive: row.isActive,
    position: row.position,
    deviceVisibility: row.deviceVisibility as DeviceVisibility,
    version: row.version,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    deletedAt: isoOrNull(row.deletedAt),
  };
}

/* ------------------------------------------------- testimonials and stores */

export function toTestimonialDto(row: Testimonial): TestimonialDto {
  return {
    id: row.id,
    authorName: row.authorName,
    authorLocation: row.authorLocation,
    authorRole: row.authorRole,
    avatarMediaId: row.avatarMediaId,
    quote: row.quote,
    ratingBp: row.ratingBp,
    productId: row.productId,
    mediaIds: idsOf(row.mediaIdsJson),
    mediaIdsJson: row.mediaIdsJson,
    isFeatured: row.isFeatured,
    position: row.position,
    isActive: row.isActive,
    capturedAt: isoOrNull(row.capturedAt),
    version: row.version,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    deletedAt: isoOrNull(row.deletedAt),
  };
}

export function toPublicTestimonialDto(
  row: Testimonial,
  avatar: PublicImageDto | null,
): PublicTestimonialDto {
  return { ...toTestimonialDto(row), avatar };
}

export function toStoreDto(row: StoreLocation): StoreDto {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    addressLine1: row.addressLine1,
    addressLine2: row.addressLine2,
    city: row.city,
    state: row.state,
    stateCode: row.stateCode,
    pincode: row.pincode,
    phone: row.phone,
    email: row.email,
    mapsUrl: row.mapsUrl,
    latitude: row.latitude,
    longitude: row.longitude,
    openingHours: openingHoursOf(row.openingHoursJson),
    openingHoursJson: row.openingHoursJson,
    mediaIds: idsOf(row.mediaIdsJson),
    mediaIdsJson: row.mediaIdsJson,
    isActive: row.isActive,
    position: row.position,
    isFlagship: row.isFlagship,
    version: row.version,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    deletedAt: isoOrNull(row.deletedAt),
  };
}

export function toPublicStoreDto(row: StoreLocation, images: PublicImageDto[]): PublicStoreDto {
  return { ...toStoreDto(row), images };
}

/* -------------------------------------------------------------- navigation */

/**
 * The menu's columns this DTO answers. `version` is optional: F4 (A-170) gives menus one, and an
 * answer carries it whenever the row has it.
 */
interface NavigationMenuRow {
  id: string;
  key: string;
  name: string;
  isActive: boolean;
  version?: number;
  createdAt: Date;
  updatedAt: Date;
}

/** An item row, and on an item write's answer the menu's version after it (F4, A-170). */
interface NavigationItemRow {
  id: string;
  menuId: string;
  parentId: string | null;
  label: string;
  type: string;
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
  createdAt: Date;
  updatedAt: Date;
  menuVersion?: number;
}

export function toAdminNavigationMenuDto(row: NavigationMenuRow): AdminNavigationMenuDto {
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    isActive: row.isActive,
    ...(row.version === undefined ? {} : { version: row.version }),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

export function toAdminNavigationItemDto(row: NavigationItemRow): AdminNavigationItemDto {
  return {
    id: row.id,
    menuId: row.menuId,
    parentId: row.parentId,
    label: row.label,
    type: row.type as NavigationItemType,
    position: row.position,
    isActive: row.isActive,
    isHighlighted: row.isHighlighted,
    badgeText: row.badgeText,
    badgeColor: row.badgeColor,
    url: row.url,
    categoryId: row.categoryId,
    collectionId: row.collectionId,
    leadFormKey: row.leadFormKey,
    iconMediaId: row.iconMediaId,
    menuColumn: row.menuColumn,
    openInNewTab: row.openInNewTab,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    ...(row.menuVersion === undefined ? {} : { menuVersion: row.menuVersion }),
  };
}

export function toAdminNavigationMenuDetailDto(
  menu: NavigationMenuRow & { items: NavigationItemRow[] },
): AdminNavigationMenuDetailDto {
  return { ...toAdminNavigationMenuDto(menu), items: menu.items.map(toAdminNavigationItemDto) };
}

/* --------------------------------------------------------------------- FAQ */

export function toFaqDto(row: Faq): FaqDto {
  return {
    id: row.id,
    faqCategoryId: row.faqCategoryId,
    question: row.question,
    answer: row.answer,
    visibility: row.visibility as FaqVisibility,
    position: row.position,
    helpfulYes: row.helpfulYes,
    helpfulNo: row.helpfulNo,
  };
}

export function toAdminFaqDto(row: Faq): AdminFaqDto {
  return {
    ...toFaqDto(row),
    isActive: row.isActive,
    targetProductIds: idsOf(row.targetProductIdsJson),
    targetCategoryIds: idsOf(row.targetCategoryIdsJson),
    targetProductIdsJson: row.targetProductIdsJson,
    targetCategoryIdsJson: row.targetCategoryIdsJson,
    viewCount: row.viewCount,
    version: row.version,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    deletedAt: isoOrNull(row.deletedAt),
  };
}

export function toFaqCategoryDto(row: FaqCategory): FaqCategoryDto {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    iconMediaId: row.iconMediaId,
    position: row.position,
    isActive: row.isActive,
    version: row.version,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    deletedAt: isoOrNull(row.deletedAt),
  };
}

/* ------------------------------------------------------------- help centre */

export function toHelpCategoryDto(row: HelpCategory): HelpCategoryDto {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    iconMediaId: row.iconMediaId,
    parentId: row.parentId,
    path: row.path,
    depth: row.depth,
    position: row.position,
    isActive: row.isActive,
    version: row.version,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    deletedAt: isoOrNull(row.deletedAt),
  };
}

/** A node of the help tree (`helpService.tree`) and everything below it. */
export function toHelpCategoryNodeDto(
  node: HelpCategory & { children: unknown[] },
): HelpCategoryNodeDto {
  return {
    ...toHelpCategoryDto(node),
    children: (node.children as (HelpCategory & { children: unknown[] })[]).map(
      toHelpCategoryNodeDto,
    ),
  };
}

export function toHelpArticleSummaryDto(row: {
  id: string;
  slug: string;
  title: string;
  excerpt: string | null;
}): HelpArticleSummaryDto {
  return { id: row.id, slug: row.slug, title: row.title, excerpt: row.excerpt };
}

export function toAdminHelpArticleDto(row: HelpArticle): AdminHelpArticleDto {
  return {
    id: row.id,
    helpCategoryId: row.helpCategoryId,
    slug: row.slug,
    title: row.title,
    excerpt: row.excerpt,
    bodyMarkdown: row.bodyMarkdown,
    bodyHtml: row.bodyHtml,
    status: row.status as ContentStatus,
    position: row.position,
    viewCount: row.viewCount,
    helpfulYes: row.helpfulYes,
    helpfulNo: row.helpfulNo,
    relatedArticleIds: idsOf(row.relatedArticleIdsJson),
    relatedArticleIdsJson: row.relatedArticleIdsJson,
    seoTitle: row.seoTitle,
    seoDescription: row.seoDescription,
    publishedAt: isoOrNull(row.publishedAt),
    version: row.version,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    deletedAt: isoOrNull(row.deletedAt),
  };
}
