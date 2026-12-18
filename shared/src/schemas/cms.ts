import { z } from 'zod';

import { NAVIGATION_MENU_COLUMN_MAX } from '../constants';
import {
  BANNER_PLACEMENTS,
  BLOCK_TYPES,
  CONTENT_DEVICES,
  CONTENT_STATUSES,
  DEVICE_KINDS,
  DEVICE_VISIBILITIES,
  FAQ_VISIBILITIES,
  NAVIGATION_ITEM_TYPES,
  PAGE_ACTIONS,
  PAGE_PUBLICATION_STATES,
  PAGE_STATUSES,
  PAGE_TYPES,
} from '../enums';
import { istInstantSchema, istWindowEndSchema } from '../time';
import type { JsonValue } from '../types/api';
import type {
  AdminAnnouncementDto,
  AdminBannerDto,
  AdminFaqDto,
  AdminHelpArticleDto,
  AdminNavigationItemDto,
  AdminNavigationMenuDetailDto,
  AdminNavigationMenuDto,
  AdminPageBlockDto,
  AdminPageDto,
  AnnouncementDto,
  BannerDto,
  BannerStatsDto,
  CmsMediaDto,
  ContentSettingsDto,
  ContentViewDayDto,
  FaqCategoryDto,
  FaqDto,
  HelpArticleDto,
  HelpArticleSummaryDto,
  HelpCategoryDto,
  HelpCategoryNodeDto,
  HelpCategoryPageDto,
  HelpOverviewDto,
  OpeningHoursDto,
  PageRevisionDto,
  PublicSettingsDto,
  PublicStoreDto,
  PublicTestimonialDto,
  RenderedBlockDto,
  RenderedPageDto,
  SeoMetaDto,
  SitemapRebuildDto,
  StoreDto,
  TestimonialDto,
} from '../types/cms';
import { publicImageDtoSchema } from './catalog';
import {
  booleanQuerySchema,
  fitsTextColumn,
  gstinSchema,
  idSchema,
  indianMobileSchema,
  largePageListQuerySchema,
  listQuerySchema,
  phoneNumberSchema,
  sortQuerySchema,
} from './common';
import { leadFormKeySchema, versionSchema } from './catalogAdmin';

/* ------------------------------------------------------------------ pages */

const slug = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(140)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'lowercase words separated by single hyphens');

const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'a #rrggbb colour');

/**
 * Relative, or absolute https. Never `javascript:`, `data:` or any other scheme. At most 255
 * characters, as every column keeping one (`Page.canonicalUrl`, `StoreLocation.mapsUrl`).
 *
 * `//evil.example.com` is the one that catches people out: it starts with a slash, so a naive
 * "starts with /" check passes it, and the browser then resolves it to `https://evil.example.com`.
 * That is an open redirect in the main navigation, so a second slash is refused explicitly.
 */
export const contentUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .refine(
    (value) =>
      (value.startsWith('/') && !value.startsWith('//')) || /^https:\/\/[^\s/]+/i.test(value),
    'must be a relative path or an https:// URL',
  );

const TEL_LINK = /^tel:\+?[0-9][0-9-]{5,19}$/;
// No `?`, so a link cannot smuggle extra recipients or headers (`?bcc=`, `?subject=`).
const MAILTO_LINK = /^mailto:[^\s@?<>"'/\\]+@[^\s@?<>"'/\\]+\.[a-z]{2,}$/i;

/**
 * Something a shopper clicks: a content URL, or a phone or email link the device opens itself.
 * At most 255 characters, as every column keeping one (`Banner.ctaUrl`, `NavigationItem.url`).
 */
export const linkUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .refine(
    (value) =>
      contentUrlSchema.safeParse(value).success || TEL_LINK.test(value) || MAILTO_LINK.test(value),
    'must be a relative path, an https:// URL, tel:+91… or mailto:name@example.com',
  );

export const pageCreateSchema = z
  .object({
    slug,
    title: z.string().trim().min(1).max(200),
    type: z.enum(PAGE_TYPES).default('STANDARD'),
    template: z.string().trim().max(60).nullish(),
    excerpt: z.string().trim().max(500).nullish(),
    heroMediaId: z.string().trim().max(40).nullish(),
    ogMediaId: z.string().trim().max(40).nullish(),
    seoTitle: z.string().trim().max(200).nullish(),
    seoDescription: z.string().trim().max(400).nullish(),
    seoKeywords: z.string().trim().max(400).nullish(),
    canonicalUrl: contentUrlSchema.nullish(),
    noIndex: z.boolean().default(false),
  })
  .strict();
export type PageCreateInput = z.infer<typeof pageCreateSchema>;

export const pageUpdateSchema = pageCreateSchema
  .partial()
  .extend({ version: z.number().int().min(0) })
  .strict();
export type PageUpdateInput = z.infer<typeof pageUpdateSchema>;

export const pageListQuerySchema = listQuerySchema.extend({
  status: z.enum(PAGE_STATUSES).optional(),
  type: z.enum(PAGE_TYPES).optional(),
  q: z.string().trim().max(120).optional(),
});
export type PageListQuery = z.infer<typeof pageListQuerySchema>;

/**
 * Live from `scheduledAt` while `expiresAt > now`. A date-time without a zone is IST; a date-only
 * `scheduledAt` is 00:00 IST, a date-only `expiresAt` keeps all of that IST day.
 */
export const pageScheduleSchema = z
  .object({
    scheduledAt: istInstantSchema,
    expiresAt: istWindowEndSchema.nullish(),
  })
  .strict()
  .refine((input) => !input.expiresAt || input.expiresAt > input.scheduledAt, {
    message: 'expiresAt must be after scheduledAt',
    path: ['expiresAt'],
  });
export type PageScheduleInput = z.infer<typeof pageScheduleSchema>;

/**
 * BC-53 (UX-34): Publish means live now. `expiresAt` moves the end of the page's window (as for
 * a schedule) or, `null`, clears it; absent, the page keeps its end - and one whose end has
 * passed is refused (422 PUBLISH_WINDOW_ENDED) until the request clears or moves it. No body is
 * the same as `{}`.
 */
export const pagePublishSchema = z
  .object({ expiresAt: istWindowEndSchema.nullable().optional() })
  .strict()
  .default({});
export type PagePublishInput = z.infer<typeof pagePublishSchema>;

export const pageDuplicateSchema = z
  .object({ slug, title: z.string().trim().min(1).max(200) })
  .strict();
export type PageDuplicateInput = z.infer<typeof pageDuplicateSchema>;

/* ----------------------------------------------------------------- blocks */

export const blockCreateSchema = z
  .object({
    type: z.enum(BLOCK_TYPES),
    position: z.number().int().min(0).max(199).optional(),
    isActive: z.boolean().default(true),
    deviceVisibility: z.enum(DEVICE_VISIBILITIES).default('ALL'),
    config: z.record(z.unknown()).default({}),
    /** Shown while `startsAt <= now < endsAt`, as every CMS window below. */
    startsAt: istInstantSchema.nullish(),
    endsAt: istWindowEndSchema.nullish(),
    anchorId: z
      .string()
      .trim()
      .max(60)
      .regex(/^[a-zA-Z0-9_-]*$/, 'letters, digits, hyphen and underscore only')
      .nullish(),
    cssClass: z
      .string()
      .trim()
      .max(120)
      .regex(/^[a-zA-Z0-9 _-]*$/, 'letters, digits, spaces, hyphen and underscore only')
      .nullish(),
  })
  .strict();
export type BlockCreateInput = z.infer<typeof blockCreateSchema>;

/**
 * A-074: `version` (optional, additive) is the block's version as it was read: an edit from an
 * older one is 409 STALE_RESOURCE instead of overwriting a colleague's edit.
 */
export const blockUpdateSchema = blockCreateSchema
  .partial()
  .extend({ version: z.number().int().min(0).optional() })
  .strict();
export type BlockUpdateInput = z.infer<typeof blockUpdateSchema>;

export const blockReorderSchema = z
  .object({
    order: z
      .array(
        z.object({ id: z.string().min(1).max(40), position: z.number().int().min(0).max(199) }),
      )
      .min(1)
      .max(200),
  })
  .strict();
export type BlockReorderInput = z.infer<typeof blockReorderSchema>;

/* ---------------------------------------------------------------- banners */

export const bannerCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(160),
    placement: z.enum(BANNER_PLACEMENTS),
    mediaId: z.string().trim().max(40).nullish(),
    mobileMediaId: z.string().trim().max(40).nullish(),
    altText: z.string().trim().max(200).nullish(),
    headline: z.string().trim().max(200).nullish(),
    subheadline: z.string().trim().max(500).nullish(),
    ctaLabel: z.string().trim().max(60).nullish(),
    ctaUrl: linkUrlSchema.nullish(),
    ctaStyle: z.enum(['PRIMARY', 'SECONDARY', 'LINK']).nullish(),
    backgroundHex: hex.nullish(),
    textHex: hex.nullish(),
    position: z.number().int().min(0).max(999).default(0),
    isActive: z.boolean().default(true),
    deviceVisibility: z.enum(DEVICE_VISIBILITIES).default('ALL'),
    startsAt: istInstantSchema.nullish(),
    endsAt: istWindowEndSchema.nullish(),
    targetCategoryIds: z.array(z.string().max(40)).max(50).nullish(),
    targetCollectionIds: z.array(z.string().max(40)).max(50).nullish(),
  })
  .strict();
export type BannerCreateInput = z.infer<typeof bannerCreateSchema>;

export const bannerUpdateSchema = bannerCreateSchema
  .partial()
  .extend({ version: z.number().int().min(0) })
  .strict();
export type BannerUpdateInput = z.infer<typeof bannerUpdateSchema>;

export const bannerListQuerySchema = listQuerySchema.extend({
  placement: z.enum(BANNER_PLACEMENTS).optional(),
  isActive: booleanQuerySchema.optional(),
});
export type BannerListQuery = z.infer<typeof bannerListQuerySchema>;

export const bannerPublicQuerySchema = z
  .object({
    placement: z.enum(BANNER_PLACEMENTS),
    device: z.enum(DEVICE_KINDS).optional(),
    categoryId: z.string().max(40).optional(),
    collectionId: z.string().max(40).optional(),
  })
  .strict();
export type BannerPublicQuery = z.infer<typeof bannerPublicQuerySchema>;

export const cmsReorderSchema = z
  .object({
    order: z
      .array(
        z.object({ id: z.string().min(1).max(40), position: z.number().int().min(0).max(999) }),
      )
      .min(1)
      .max(500),
  })
  .strict();
export type CmsReorderInput = z.infer<typeof cmsReorderSchema>;

/* -------------------------------------------------------- announcement bar */

export const announcementCreateSchema = z
  .object({
    message: z.string().trim().min(1).max(300),
    linkUrl: linkUrlSchema.nullish(),
    linkLabel: z.string().trim().max(60).nullish(),
    backgroundHex: hex.nullish(),
    textHex: hex.nullish(),
    isDismissible: z.boolean().default(true),
    startsAt: istInstantSchema.nullish(),
    endsAt: istWindowEndSchema.nullish(),
    isActive: z.boolean().default(true),
    position: z.number().int().min(0).max(999).default(0),
    deviceVisibility: z.enum(DEVICE_VISIBILITIES).default('ALL'),
  })
  .strict();
export type AnnouncementCreateInput = z.infer<typeof announcementCreateSchema>;

export const announcementUpdateSchema = announcementCreateSchema
  .partial()
  .extend({ version: z.number().int().min(0) })
  .strict();
export type AnnouncementUpdateInput = z.infer<typeof announcementUpdateSchema>;

/* -------------------------------------------------------------------- FAQ */

export const faqCategoryCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    slug,
    description: z.string().trim().max(600).nullish(),
    iconMediaId: z.string().trim().max(40).nullish(),
    position: z.number().int().min(0).max(999).default(0),
    isActive: z.boolean().default(true),
  })
  .strict();
export type FaqCategoryCreateInput = z.infer<typeof faqCategoryCreateSchema>;

export const faqCategoryUpdateSchema = faqCategoryCreateSchema
  .partial()
  .extend({ version: z.number().int().min(0) })
  .strict();
export type FaqCategoryUpdateInput = z.infer<typeof faqCategoryUpdateSchema>;

export const faqCreateSchema = z
  .object({
    faqCategoryId: z.string().max(40).nullish(),
    question: z.string().trim().min(1).max(300),
    answer: z.string().trim().min(1).max(8_000),
    visibility: z.enum(FAQ_VISIBILITIES).default('GLOBAL'),
    position: z.number().int().min(0).max(999).default(0),
    isActive: z.boolean().default(true),
    targetProductIds: z.array(z.string().max(40)).max(100).nullish(),
    targetCategoryIds: z.array(z.string().max(40)).max(100).nullish(),
  })
  .strict();
export type FaqCreateInput = z.infer<typeof faqCreateSchema>;

export const faqUpdateSchema = faqCreateSchema
  .partial()
  .extend({ version: z.number().int().min(0) })
  .strict();
export type FaqUpdateInput = z.infer<typeof faqUpdateSchema>;

/**
 * A-115: the public FAQs, paged (R5): `page` and `limit` (default 50) reach every FAQ, where only
 * the first 100 could be read before. In their position order unless `sort` says otherwise.
 */
export const faqPublicQuerySchema = z
  .object({
    visibility: z.enum(FAQ_VISIBILITIES).optional(),
    productSlug: z.string().trim().max(140).optional(),
    categorySlug: z.string().trim().max(140).optional(),
    q: z.string().trim().max(120).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    sort: sortQuerySchema.shape.sort,
    order: sortQuerySchema.shape.order,
  })
  .strict();
export type FaqPublicQuery = z.infer<typeof faqPublicQuerySchema>;

/**
 * `GET /admin/cms/faqs`: every FAQ, inactive ones too, narrowed by these (A-073), paged (R5,
 * A-115; 100 a page by default, so a caller that sends no `limit` keeps the list while it fits).
 */
export const faqListQuerySchema = largePageListQuerySchema.extend({
  visibility: z.enum(FAQ_VISIBILITIES).optional(),
  categoryId: idSchema.optional(),
});
export type FaqListQuery = z.infer<typeof faqListQuerySchema>;

export const helpfulVoteSchema = z.object({ helpful: z.boolean() }).strict();
export type HelpfulVoteInput = z.infer<typeof helpfulVoteSchema>;

/* ------------------------------------------------------------ help centre */

export const helpCategoryCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    slug,
    description: z.string().trim().max(600).nullish(),
    iconMediaId: z.string().trim().max(40).nullish(),
    parentId: z.string().max(40).nullish(),
    position: z.number().int().min(0).max(999).default(0),
    isActive: z.boolean().default(true),
  })
  .strict();
export type HelpCategoryCreateInput = z.infer<typeof helpCategoryCreateSchema>;

export const helpCategoryUpdateSchema = helpCategoryCreateSchema
  .partial()
  .extend({ version: z.number().int().min(0) })
  .strict();
export type HelpCategoryUpdateInput = z.infer<typeof helpCategoryUpdateSchema>;

export const helpArticleCreateSchema = z
  .object({
    helpCategoryId: z.string().min(1).max(40),
    slug,
    title: z.string().trim().min(1).max(200),
    excerpt: z.string().trim().max(500).nullish(),
    // A TEXT column: 60,000 characters of English, fewer of Hindi (65,535 bytes).
    bodyMarkdown: z.string().min(1).max(60_000).superRefine(fitsTextColumn),
    status: z.enum(CONTENT_STATUSES).default('DRAFT'),
    position: z.number().int().min(0).max(999).default(0),
    relatedArticleIds: z.array(z.string().max(40)).max(20).nullish(),
    seoTitle: z.string().trim().max(200).nullish(),
    seoDescription: z.string().trim().max(400).nullish(),
  })
  .strict();
export type HelpArticleCreateInput = z.infer<typeof helpArticleCreateSchema>;

export const helpArticleUpdateSchema = helpArticleCreateSchema
  .partial()
  .extend({ version: z.number().int().min(0) })
  .strict();
export type HelpArticleUpdateInput = z.infer<typeof helpArticleUpdateSchema>;

/**
 * `GET /admin/cms/help/articles`: every article, drafts too, narrowed by these (A-073 class),
 * paged (R5, A-115; 100 a page by default).
 */
export const helpArticleListQuerySchema = largePageListQuerySchema.extend({
  categoryId: idSchema.optional(),
  status: z.enum(CONTENT_STATUSES).optional(),
});
export type HelpArticleListQuery = z.infer<typeof helpArticleListQuerySchema>;

/* --------------------------------------------------------- testimonials */

export const testimonialCreateSchema = z
  .object({
    authorName: z.string().trim().min(1).max(120),
    authorLocation: z.string().trim().max(120).nullish(),
    authorRole: z.string().trim().max(64).nullish(),
    avatarMediaId: z.string().trim().max(40).nullish(),
    quote: z.string().trim().min(1).max(2_000),
    /** Basis points, like every other rate: 50000 = 5 stars. */
    ratingBp: z.number().int().min(0).max(50_000).nullish(),
    productId: z.string().max(40).nullish(),
    mediaIds: z.array(z.string().max(40)).max(10).nullish(),
    isFeatured: z.boolean().default(false),
    position: z.number().int().min(0).max(999).default(0),
    isActive: z.boolean().default(true),
    capturedAt: istInstantSchema.nullish(),
  })
  .strict();
export type TestimonialCreateInput = z.infer<typeof testimonialCreateSchema>;

export const testimonialUpdateSchema = testimonialCreateSchema
  .partial()
  .extend({ version: z.number().int().min(0) })
  .strict();
export type TestimonialUpdateInput = z.infer<typeof testimonialUpdateSchema>;

/**
 * A-115: the public testimonials, paged (R5); `featured=true` keeps the featured ones. The default
 * page is the largest, so a caller that sends no `limit` keeps the list it had while it fits.
 */
export const testimonialPublicQuerySchema = largePageListQuerySchema.extend({
  featured: booleanQuerySchema.optional(),
});
export type TestimonialPublicQuery = z.infer<typeof testimonialPublicQuerySchema>;

/* -------------------------------------------------------------- stores */

const openingHoursSchema = z
  .array(
    z.object({
      day: z.enum(['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN']),
      opens: z.string().regex(/^\d{2}:\d{2}$/),
      closes: z.string().regex(/^\d{2}:\d{2}$/),
      closed: z.boolean().default(false),
    }),
  )
  .max(7);

export const storeCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(160),
    slug,
    addressLine1: z.string().trim().min(1).max(200),
    addressLine2: z.string().trim().max(200).nullish(),
    city: z.string().trim().min(1).max(80),
    state: z.string().trim().min(1).max(64),
    stateCode: z.string().trim().length(2),
    pincode: z
      .string()
      .trim()
      .regex(/^\d{6}$/, 'a six-digit Indian pincode'),
    phone: z.string().trim().max(30).nullish(),
    email: z.string().trim().max(160).nullish(),
    mapsUrl: contentUrlSchema.nullish(),
    latitude: z.number().min(-90).max(90).nullish(),
    longitude: z.number().min(-180).max(180).nullish(),
    openingHours: openingHoursSchema.nullish(),
    mediaIds: z.array(z.string().max(40)).max(12).nullish(),
    isActive: z.boolean().default(true),
    position: z.number().int().min(0).max(999).default(0),
    isFlagship: z.boolean().default(false),
  })
  .strict();
export type StoreCreateInput = z.infer<typeof storeCreateSchema>;

export const storeUpdateSchema = storeCreateSchema
  .partial()
  .extend({ version: z.number().int().min(0) })
  .strict();
export type StoreUpdateInput = z.infer<typeof storeUpdateSchema>;

/* ------------------------------------------------------- public rendering */

export const contentPageQuerySchema = z
  .object({ device: z.enum(CONTENT_DEVICES).optional(), preview: z.coerce.boolean().optional() })
  .strict();
export type ContentPageQuery = z.infer<typeof contentPageQuerySchema>;

/**
 * BC-8: the announcement bar for one device; absent, read from the User-Agent. Not strict: this
 * route never validated its query, so anything else a client sends is still ignored.
 */
export const contentAnnouncementQuerySchema = z.object({
  device: z.enum(DEVICE_KINDS).optional(),
});
export type ContentAnnouncementQuery = z.infer<typeof contentAnnouncementQuerySchema>;

export const cmsSlugParamSchema = z.object({ slug });
export const categorySlugParamSchema = z.object({ categorySlug: slug });

/* -------------------------------------------------------------- navigation */

export const navigationItemCreateSchema = z
  .object({
    parentId: z.string().max(40).nullish(),
    label: z.string().trim().min(1).max(120),
    type: z.enum(['CATEGORY', 'COLLECTION', 'URL', 'LEAD_FORM', 'PAGE']),
    position: z.number().int().min(0).max(999).default(0),
    isActive: z.boolean().default(true),
    isHighlighted: z.boolean().default(false),
    badgeText: z.string().trim().max(40).nullish(),
    badgeColor: z.string().trim().max(16).nullish(),
    url: linkUrlSchema.nullish(),
    categoryId: z.string().max(40).nullish(),
    collectionId: z.string().max(40).nullish(),
    leadFormKey: z.string().trim().max(60).nullish(),
    pageSlug: slug.nullish(),
    iconMediaId: z.string().max(40).nullish(),
    menuColumn: z.number().int().min(0).max(NAVIGATION_MENU_COLUMN_MAX).nullish(),
    openInNewTab: z.boolean().default(false),
  })
  .strict();
export type NavigationItemCreateInput = z.infer<typeof navigationItemCreateSchema>;

export const navigationItemUpdateSchema = navigationItemCreateSchema
  .partial()
  .extend({
    /**
     * F4 (A-170) - the item's menu's `version` as last read (GET /admin/navigation/{key}): a change
     * to the menu or any of its items made since answers 409 STALE_RESOURCE, and nothing is
     * written. Optional until the admin's final pass (Phase 8); every write moves it either way.
     */
    version: versionSchema.optional(),
  })
  .strict();
export type NavigationItemUpdateInput = z.infer<typeof navigationItemUpdateSchema>;

/** F4 (A-170) - a menu's items reordered, with the menu's `version` as above. */
export const navigationReorderSchema = cmsReorderSchema.extend({
  version: versionSchema.optional(),
});
export type NavigationReorderInput = z.infer<typeof navigationReorderSchema>;

/* ----------------------------------------------------------- site settings */

/**
 * BC-35: the lead form the checkout's assisted-order panel offers (a lead form key). Absent from
 * `GET /settings/public` until an admin sets it; while set, enquiries under that key are accepted.
 */
export const ASSISTED_ENQUIRY_FORM_SETTING = 'checkout.assisted_enquiry_form';

/** BC-38: the shop-wide delivery estimate, shown until a pincode gives the exact one. */
export const TYPICAL_ETA_DAYS_SETTING = 'shipping.typical_eta_days';

/** BC-38: whole days, `min <= max` ("Usually delivered in 3–6 days"). */
export const typicalEtaDaysSchema = z
  .object({
    min: z.number().int().min(1).max(365),
    max: z.number().int().min(1).max(365),
  })
  .strict()
  .refine((value) => value.min <= value.max, {
    message: 'max must be at least min',
    path: ['max'],
  });
export type TypicalEtaDays = z.infer<typeof typicalEtaDaysSchema>;

/** Keys with a value shape of their own; `null` removes the setting, so it is absent again. */
const SETTING_VALUE_RULES: Readonly<Record<string, z.ZodTypeAny>> = {
  [ASSISTED_ENQUIRY_FORM_SETTING]: leadFormKeySchema.nullable(),
  [TYPICAL_ETA_DAYS_SETTING]: typicalEtaDaysSchema.nullable(),
  /** UX-62 (BC-59): a well-formed GSTIN, or empty (or null) to show none. */
  'site.gstin_display': z.union([z.literal(''), gstinSchema]).nullable(),
  /** The Part H sweep (UX-62's class): a number shoppers can dial, or empty (or null) for none. */
  'site.contact_phone': z.union([z.literal(''), phoneNumberSchema]).nullable(),
  /** The Part H sweep: WhatsApp's chat link needs the country code; empty (or null) for none. */
  'site.whatsapp_number': z.union([z.literal(''), indianMobileSchema]).nullable(),
};

/**
 * A value may be a scalar or a list of short lines (`site.usp_lines`). Only
 * `shipping.typical_eta_days` takes an object, and the keys in `SETTING_VALUE_RULES` must match
 * their own shape.
 */
export const contentSettingsSchema = z
  .record(
    z.union([
      z.string(),
      z.number(),
      z.boolean(),
      z.null(),
      z.array(z.string().trim().min(1).max(200)).max(20),
      z.object({ min: z.number(), max: z.number() }).strict(),
    ]),
  )
  .superRefine((input, ctx) => {
    for (const [key, value] of Object.entries(input)) {
      const rule = SETTING_VALUE_RULES[key];
      if (rule) {
        const parsed = rule.safeParse(value);
        if (!parsed.success) {
          for (const issue of parsed.error.issues) {
            ctx.addIssue({ ...issue, path: [key, ...issue.path] });
          }
        }
      } else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `Only ${TYPICAL_ETA_DAYS_SETTING} takes an object`,
        });
      }
    }
  });
export type ContentSettingsInput = z.infer<typeof contentSettingsSchema>;

/* ------------------------------------------------------ response DTOs (BC-39) */

/*
 * BC-39, A-151 - the Zod twins of the CMS, content and settings DTOs (`types/cms.ts`): what each
 * route answers, field for field. Strict, so a field the API starts sending without its DTO
 * changing fails the contract tests; the OpenAPI components are built from these.
 */

const instantDto = z.string().datetime();
const idDto = z.string().min(1);
const countDto = z.number().int().min(0);
const idListDto = z.array(z.string());
const deletedAtDto = instantDto
  .nullable()
  .describe('Deprecated (A-151): always null here, a deleted record is never answered');
const jsonTextDto = (replacement: string) =>
  z
    .string()
    .nullable()
    .describe(`Deprecated (A-151): the JSON text of \`${replacement}\`; read that instead`);

export const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(jsonValueSchema),
  ]),
);

export const adminPageBlockDtoSchema = z
  .object({
    id: idDto,
    type: z.enum(BLOCK_TYPES),
    position: z.number().int(),
    isActive: z.boolean(),
    deviceVisibility: z.enum(DEVICE_VISIBILITIES),
    config: z.record(z.unknown()),
    rawConfig: z.record(z.unknown()).nullable(),
    startsAt: instantDto.nullable(),
    endsAt: instantDto.nullable(),
    anchorId: z.string().nullable(),
    cssClass: z.string().nullable(),
    version: countDto,
  })
  .strict() satisfies z.ZodType<AdminPageBlockDto>;

export const adminPageDtoSchema = z
  .object({
    id: idDto,
    slug: z.string(),
    title: z.string(),
    type: z.enum(PAGE_TYPES),
    status: z.enum(PAGE_STATUSES),
    template: z.string().nullable(),
    excerpt: z.string().nullable(),
    heroMediaId: z.string().nullable(),
    ogMediaId: z.string().nullable(),
    seoTitle: z.string().nullable(),
    seoDescription: z.string().nullable(),
    seoKeywords: z.string().nullable(),
    canonicalUrl: z.string().nullable(),
    noIndex: z.boolean(),
    isSystem: z.boolean(),
    publishedAt: instantDto.nullable(),
    scheduledAt: instantDto.nullable(),
    expiresAt: instantDto.nullable(),
    viewCount: countDto,
    version: countDto,
    updatedAt: instantDto,
    liveSlug: z.string().nullable(),
    state: z.enum(PAGE_PUBLICATION_STATES),
    liveFrom: instantDto.nullable(),
    liveUntil: instantDto.nullable(),
    hasUnpublishedChanges: z.boolean(),
    allowedActions: z.array(z.enum(PAGE_ACTIONS)),
    blocks: z.array(adminPageBlockDtoSchema),
  })
  .strict() satisfies z.ZodType<AdminPageDto>;

export const pageRevisionDtoSchema = z
  .object({
    id: idDto,
    version: z.number().int().min(1),
    editedById: z.string().nullable(),
    editedByName: z.string().nullable(),
    note: z.string().nullable(),
    createdAt: instantDto,
    isPublished: z.boolean(),
    isScheduled: z.boolean(),
  })
  .strict() satisfies z.ZodType<PageRevisionDto>;

export const cmsMediaDtoSchema = z
  .object({
    id: idDto,
    url: z.string(),
    width: z.number().int().nullable(),
    height: z.number().int().nullable(),
    altText: z.string().nullable(),
    blurhash: z.string().nullable(),
    lqip: z.string().nullable(),
    dominantColorHex: z.string().nullable(),
    mimeType: z.string(),
    sources: z.array(
      z
        .object({
          label: z.string(),
          path: z.string(),
          url: z.string(),
          width: z.number().int().nullable(),
          height: z.number().int().nullable(),
          format: z.string(),
          deviceTarget: z.string(),
        })
        .strict(),
    ),
  })
  .strict() satisfies z.ZodType<CmsMediaDto>;

export const renderedBlockDtoSchema = z
  .object({
    id: idDto,
    type: z.enum(BLOCK_TYPES),
    position: z.number().int(),
    deviceVisibility: z.enum(DEVICE_VISIBILITIES),
    anchorId: z.string().nullable(),
    cssClass: z.string().nullable(),
    config: z.record(z.unknown()),
    data: z.record(z.unknown()),
  })
  .strict() satisfies z.ZodType<RenderedBlockDto>;

export const renderedPageDtoSchema = z
  .object({
    id: idDto,
    slug: z.string(),
    title: z.string(),
    type: z.string(),
    status: z.string(),
    excerpt: z.string().nullable(),
    seo: z
      .object({
        title: z.string(),
        description: z.string().nullable(),
        keywords: z.string().nullable(),
        canonicalUrl: z.string().nullable(),
        noIndex: z.boolean(),
        ogMedia: cmsMediaDtoSchema.nullable(),
      })
      .strict(),
    heroMedia: cmsMediaDtoSchema.nullable(),
    publishedAt: instantDto.nullable(),
    updatedAt: instantDto,
    pricingBasis: z.string(),
    blocks: z.array(renderedBlockDtoSchema),
  })
  .strict() satisfies z.ZodType<RenderedPageDto>;

export const bannerDtoSchema = z
  .object({
    id: idDto,
    name: z.string(),
    placement: z.enum(BANNER_PLACEMENTS),
    mediaId: z.string().nullable(),
    mobileMediaId: z.string().nullable(),
    media: publicImageDtoSchema.nullable(),
    mobileMedia: publicImageDtoSchema.nullable(),
    altText: z.string().nullable(),
    headline: z.string().nullable(),
    subheadline: z.string().nullable(),
    ctaLabel: z.string().nullable(),
    ctaUrl: z.string().nullable(),
    ctaStyle: z.string().nullable(),
    backgroundHex: z.string().nullable(),
    textHex: z.string().nullable(),
    position: z.number().int(),
    deviceVisibility: z.enum(DEVICE_VISIBILITIES),
  })
  .strict() satisfies z.ZodType<BannerDto>;

export const adminBannerDtoSchema = z
  .object({
    id: idDto,
    name: z.string(),
    placement: z.enum(BANNER_PLACEMENTS),
    mediaId: z.string().nullable(),
    mobileMediaId: z.string().nullable(),
    altText: z.string().nullable(),
    headline: z.string().nullable(),
    subheadline: z.string().nullable(),
    ctaLabel: z.string().nullable(),
    ctaUrl: z.string().nullable(),
    ctaStyle: z.string().nullable(),
    backgroundHex: z.string().nullable(),
    textHex: z.string().nullable(),
    position: z.number().int(),
    isActive: z.boolean(),
    deviceVisibility: z.enum(DEVICE_VISIBILITIES),
    startsAt: instantDto.nullable(),
    endsAt: instantDto.nullable(),
    targetCategoryIds: idListDto,
    targetCollectionIds: idListDto,
    targetCategoryIdsJson: jsonTextDto('targetCategoryIds'),
    targetCollectionIdsJson: jsonTextDto('targetCollectionIds'),
    impressionCount: countDto,
    clickCount: countDto,
    version: countDto,
    createdAt: instantDto,
    updatedAt: instantDto,
    deletedAt: deletedAtDto,
  })
  .strict() satisfies z.ZodType<AdminBannerDto>;

export const contentViewDayDtoSchema = z
  .object({
    id: idDto,
    entityType: z.string(),
    entityId: z.string(),
    dayKey: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    viewCount: countDto,
  })
  .strict() satisfies z.ZodType<ContentViewDayDto>;

export const bannerStatsDtoSchema = z
  .object({
    id: idDto,
    name: z.string(),
    impressionCount: countDto,
    clickCount: countDto,
    clickThroughBp: countDto,
    daily: z.array(contentViewDayDtoSchema),
  })
  .strict() satisfies z.ZodType<BannerStatsDto>;

const announcementFields = {
  id: idDto,
  message: z.string(),
  linkUrl: z.string().nullable(),
  linkLabel: z.string().nullable(),
  backgroundHex: z.string().nullable(),
  textHex: z.string().nullable(),
  isDismissible: z.boolean(),
};

export const announcementDtoSchema = z
  .object(announcementFields)
  .strict() satisfies z.ZodType<AnnouncementDto>;

export const adminAnnouncementDtoSchema = z
  .object({
    ...announcementFields,
    startsAt: instantDto.nullable(),
    endsAt: instantDto.nullable(),
    isActive: z.boolean(),
    position: z.number().int(),
    deviceVisibility: z.enum(DEVICE_VISIBILITIES),
    version: countDto,
    createdAt: instantDto,
    updatedAt: instantDto,
    deletedAt: deletedAtDto,
  })
  .strict() satisfies z.ZodType<AdminAnnouncementDto>;

const testimonialFields = {
  id: idDto,
  authorName: z.string(),
  authorLocation: z.string().nullable(),
  authorRole: z.string().nullable(),
  avatarMediaId: z.string().nullable(),
  quote: z.string(),
  ratingBp: z.number().int().nullable(),
  productId: z.string().nullable(),
  mediaIds: idListDto,
  mediaIdsJson: jsonTextDto('mediaIds'),
  isFeatured: z.boolean(),
  position: z.number().int(),
  isActive: z.boolean(),
  capturedAt: instantDto.nullable(),
  version: countDto,
  createdAt: instantDto,
  updatedAt: instantDto,
  deletedAt: deletedAtDto,
};

export const testimonialDtoSchema = z
  .object(testimonialFields)
  .strict() satisfies z.ZodType<TestimonialDto>;

export const publicTestimonialDtoSchema = z
  .object({ ...testimonialFields, avatar: publicImageDtoSchema.nullable() })
  .strict() satisfies z.ZodType<PublicTestimonialDto>;

export const openingHoursDtoSchema = z
  .object({
    day: z.enum(['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN']),
    opens: z.string(),
    closes: z.string(),
    closed: z.boolean(),
  })
  .strict() satisfies z.ZodType<OpeningHoursDto>;

const storeFields = {
  id: idDto,
  name: z.string(),
  slug: z.string(),
  addressLine1: z.string(),
  addressLine2: z.string().nullable(),
  city: z.string(),
  state: z.string(),
  stateCode: z.string(),
  pincode: z.string(),
  phone: z.string().nullable(),
  email: z.string().nullable(),
  mapsUrl: z.string().nullable(),
  latitude: z.number().nullable(),
  longitude: z.number().nullable(),
  openingHours: z.array(openingHoursDtoSchema).nullable(),
  openingHoursJson: jsonTextDto('openingHours'),
  mediaIds: idListDto,
  mediaIdsJson: jsonTextDto('mediaIds'),
  isActive: z.boolean(),
  position: z.number().int(),
  isFlagship: z.boolean(),
  version: countDto,
  createdAt: instantDto,
  updatedAt: instantDto,
  deletedAt: deletedAtDto,
};

export const storeDtoSchema = z.object(storeFields).strict() satisfies z.ZodType<StoreDto>;

export const publicStoreDtoSchema = z
  .object({ ...storeFields, images: z.array(publicImageDtoSchema) })
  .strict() satisfies z.ZodType<PublicStoreDto>;

const navigationMenuFields = {
  id: idDto,
  key: z.string(),
  name: z.string(),
  isActive: z.boolean(),
  version: countDto.optional(),
  createdAt: instantDto,
  updatedAt: instantDto,
};

export const adminNavigationMenuDtoSchema = z
  .object(navigationMenuFields)
  .strict() satisfies z.ZodType<AdminNavigationMenuDto>;

export const adminNavigationItemDtoSchema = z
  .object({
    id: idDto,
    menuId: idDto,
    parentId: z.string().nullable(),
    label: z.string(),
    type: z.enum(NAVIGATION_ITEM_TYPES),
    position: z.number().int(),
    isActive: z.boolean(),
    isHighlighted: z.boolean(),
    badgeText: z.string().nullable(),
    badgeColor: z.string().nullable(),
    url: z.string().nullable(),
    categoryId: z.string().nullable(),
    collectionId: z.string().nullable(),
    leadFormKey: z.string().nullable(),
    iconMediaId: z.string().nullable(),
    menuColumn: z.number().int().nullable(),
    openInNewTab: z.boolean(),
    createdAt: instantDto,
    updatedAt: instantDto,
    menuVersion: countDto.optional(),
  })
  .strict() satisfies z.ZodType<AdminNavigationItemDto>;

export const adminNavigationMenuDetailDtoSchema = z
  .object({ ...navigationMenuFields, items: z.array(adminNavigationItemDtoSchema) })
  .strict() satisfies z.ZodType<AdminNavigationMenuDetailDto>;

const faqFields = {
  id: idDto,
  faqCategoryId: z.string().nullable(),
  question: z.string(),
  answer: z.string(),
  visibility: z.enum(FAQ_VISIBILITIES),
  position: z.number().int(),
  helpfulYes: countDto,
  helpfulNo: countDto,
};

export const faqDtoSchema = z.object(faqFields).strict() satisfies z.ZodType<FaqDto>;

export const adminFaqDtoSchema = z
  .object({
    ...faqFields,
    isActive: z.boolean(),
    targetProductIds: idListDto,
    targetCategoryIds: idListDto,
    targetProductIdsJson: jsonTextDto('targetProductIds'),
    targetCategoryIdsJson: jsonTextDto('targetCategoryIds'),
    viewCount: countDto,
    version: countDto,
    createdAt: instantDto,
    updatedAt: instantDto,
    deletedAt: deletedAtDto,
  })
  .strict() satisfies z.ZodType<AdminFaqDto>;

export const faqCategoryDtoSchema = z
  .object({
    id: idDto,
    name: z.string(),
    slug: z.string(),
    description: z.string().nullable(),
    iconMediaId: z.string().nullable(),
    position: z.number().int(),
    isActive: z.boolean(),
    version: countDto,
    createdAt: instantDto,
    updatedAt: instantDto,
    deletedAt: deletedAtDto,
  })
  .strict() satisfies z.ZodType<FaqCategoryDto>;

const helpCategoryFields = {
  id: idDto,
  name: z.string(),
  slug: z.string(),
  description: z.string().nullable(),
  iconMediaId: z.string().nullable(),
  parentId: z.string().nullable(),
  path: z.string(),
  depth: z.number().int().min(0),
  position: z.number().int(),
  isActive: z.boolean(),
  version: countDto,
  createdAt: instantDto,
  updatedAt: instantDto,
  deletedAt: deletedAtDto,
};

export const helpCategoryDtoSchema = z
  .object(helpCategoryFields)
  .strict() satisfies z.ZodType<HelpCategoryDto>;

export const helpCategoryNodeDtoSchema: z.ZodType<HelpCategoryNodeDto> = z
  .object({
    ...helpCategoryFields,
    children: z.lazy(() => z.array(helpCategoryNodeDtoSchema)),
  })
  .strict();

export const helpArticleSummaryDtoSchema = z
  .object({
    id: idDto,
    slug: z.string(),
    title: z.string(),
    excerpt: z.string().nullable(),
  })
  .strict() satisfies z.ZodType<HelpArticleSummaryDto>;

export const helpOverviewDtoSchema = z
  .object({
    categories: z.array(helpCategoryNodeDtoSchema),
    featured: z.array(helpArticleSummaryDtoSchema.extend({ helpCategoryId: idDto }).strict()),
  })
  .strict() satisfies z.ZodType<HelpOverviewDto>;

export const helpCategoryPageDtoSchema = z
  .object({
    id: idDto,
    slug: z.string(),
    name: z.string(),
    description: z.string().nullable(),
    children: z.array(helpCategoryDtoSchema),
    articles: z.array(helpArticleSummaryDtoSchema),
  })
  .strict() satisfies z.ZodType<HelpCategoryPageDto>;

export const helpArticleDtoSchema = z
  .object({
    id: idDto,
    slug: z.string(),
    title: z.string(),
    excerpt: z.string().nullable(),
    bodyHtml: z.string(),
    helpCategoryId: idDto,
    helpfulYes: countDto,
    helpfulNo: countDto,
    seoTitle: z.string().nullable(),
    seoDescription: z.string().nullable(),
    publishedAt: instantDto.nullable(),
    related: z.array(helpArticleSummaryDtoSchema),
  })
  .strict() satisfies z.ZodType<HelpArticleDto>;

export const adminHelpArticleDtoSchema = z
  .object({
    id: idDto,
    helpCategoryId: idDto,
    slug: z.string(),
    title: z.string(),
    excerpt: z.string().nullable(),
    bodyMarkdown: z.string(),
    bodyHtml: z.string(),
    status: z.enum(CONTENT_STATUSES),
    position: z.number().int(),
    viewCount: countDto,
    helpfulYes: countDto,
    helpfulNo: countDto,
    relatedArticleIds: idListDto,
    relatedArticleIdsJson: jsonTextDto('relatedArticleIds'),
    seoTitle: z.string().nullable(),
    seoDescription: z.string().nullable(),
    publishedAt: instantDto.nullable(),
    version: countDto,
    createdAt: instantDto,
    updatedAt: instantDto,
    deletedAt: deletedAtDto,
  })
  .strict() satisfies z.ZodType<AdminHelpArticleDto>;

export const contentSettingsDtoSchema = z.record(
  jsonValueSchema,
) satisfies z.ZodType<ContentSettingsDto>;

export const publicSettingsDtoSchema = z
  .object({
    'order.cancellation_window_hours': z.number().int().min(0).optional(),
    'fulfilment.return_window_days': z.number().int().min(0).optional(),
    'checkout.assisted_enquiry_form': z.string().optional(),
    'shipping.typical_eta_days': z
      .object({ min: z.number().int(), max: z.number().int() })
      .strict()
      .optional(),
  })
  .catchall(jsonValueSchema) satisfies z.ZodType<PublicSettingsDto>;

export const seoMetaDtoSchema = z.union([
  z.object({ found: z.literal(false) }).strict(),
  z
    .object({
      found: z.literal(true),
      entityType: z.enum(['PAGE', 'PRODUCT', 'CATEGORY', 'COLLECTION', 'HELP_ARTICLE']),
      title: z.string(),
      description: z.string().nullable(),
      canonical: z.string(),
      noIndex: z.boolean(),
      robots: z.string(),
      openGraph: z
        .object({
          title: z.string(),
          description: z.string().nullable(),
          url: z.string(),
          type: z.string(),
          mediaId: z.string().nullable(),
        })
        .strict(),
      twitter: z
        .object({ card: z.string(), title: z.string(), description: z.string().nullable() })
        .strict(),
      jsonLd: z.record(z.unknown()),
    })
    .strict(),
]) satisfies z.ZodType<SeoMetaDto>;

export const sitemapRebuildDtoSchema = z
  .object({ sections: z.record(countDto) })
  .strict() satisfies z.ZodType<SitemapRebuildDto>;
