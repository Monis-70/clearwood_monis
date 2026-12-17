import {
  adminAnnouncementDtoSchema,
  adminBannerDtoSchema,
  adminFaqDtoSchema,
  adminHelpArticleDtoSchema,
  adminNavigationItemDtoSchema,
  adminNavigationMenuDtoSchema,
  adminPageDtoSchema,
  announcementDtoSchema,
  bannerDtoSchema,
  bannerStatsDtoSchema,
  faqCategoryDtoSchema,
  faqDtoSchema,
  helpArticleDtoSchema,
  helpArticleSummaryDtoSchema,
  helpCategoryDtoSchema,
  helpCategoryPageDtoSchema,
  pageRevisionDtoSchema,
  publicStoreDtoSchema,
  publicTestimonialDtoSchema,
  renderedBlockDtoSchema,
  renderedPageDtoSchema,
  seoMetaDtoSchema,
  sitemapRebuildDtoSchema,
  storeDtoSchema,
  testimonialDtoSchema,
} from '@shared/schemas/cms';
import { publicImageDtoSchema } from '@shared/schemas/catalog';
import { DEVICE_VISIBILITIES, PAGE_ACTIONS, PAGE_PUBLICATION_STATES } from '@shared/enums';
import {
  searchDocumentInspectionDtoSchema,
  searchIndexJobDtoSchema,
  synonymDtoSchema,
} from '@shared/schemas/storefront';

import { registry, z } from './registry';

/**
 * BC-39, A-151 - the OpenAPI components of the CMS, content and search answers, built from their
 * shared Zod twins (`@shared/schemas/cms`, `@shared/schemas/storefront`), so the document says what
 * the routes answer, field for field. Registered once, here, for every routes file to use.
 *
 * A `…Json` text beside its parsed field, and an always-null `deletedAt`, are still sent for the
 * clients that read them, marked deprecated; they go in Phase 8 (A-151's remainder).
 */

const jsonText = (replacement: string) =>
  z
    .string()
    .nullable()
    .openapi({
      deprecated: true,
      description: `The JSON text of \`${replacement}\`; read that instead (A-151, removed in Phase 8).`,
    });

const deletedAt = z.string().datetime().nullable().openapi({
  deprecated: true,
  description: 'Always null: a deleted record is never answered (A-151, removed in Phase 8).',
});

// `children` is recursive; OpenAPI cannot follow a `z.lazy` reference (catalog.routes does the
// same for the category tree). Parsing still uses the recursive schema in shared/.
const nestedNodes = (label: string) =>
  z.array(z.record(z.any())).openapi({ description: `Nested ${label}[] - same shape, recursive` });

export const renderedPageComponent = registry.register(
  'RenderedPage',
  renderedPageDtoSchema.extend({
    pricingBasis: z.string().describe('DEFAULT_GROUP, or CUSTOMER_GROUP:{code}'),
    blocks: z.array(
      renderedBlockDtoSchema.extend({
        type: renderedBlockDtoSchema.shape.type.openapi({ example: 'HERO_SLIDER' }),
        deviceVisibility: z
          .enum(DEVICE_VISIBILITIES)
          .describe('Which devices show the block (BC-8); `device=ALL` returns every block'),
        data: z.record(z.unknown()).describe('Hydrated, render-ready payload for this block type'),
      }),
    ),
  }),
);

export const adminPageComponent = registry.register(
  'AdminPage',
  adminPageDtoSchema.extend({
    slug: z.string().describe('The DRAFT slug (D3); the URL customers see is `liveSlug`'),
    liveSlug: z
      .string()
      .nullable()
      .describe('The slug of the revision customers see now; null when nothing is live (D3)'),
    hasUnpublishedChanges: z
      .boolean()
      .describe(
        'The draft differs from the revision the page was last published or scheduled as (D3)',
      ),
    allowedActions: z
      .array(z.enum(PAGE_ACTIONS))
      .describe('What the publication transition table allows from here (D3, D10)'),
    state: z
      .enum(PAGE_PUBLICATION_STATES)
      .describe('What customers see of the page right now (BC-53)'),
    liveFrom: z
      .string()
      .datetime()
      .nullable()
      .describe('When what customers see started (LIVE, ENDED) or starts (SCHEDULED)'),
    liveUntil: z.string().datetime().nullable().describe('When it stops or stopped; null: no end'),
  }),
);

export const pageRevisionComponent = registry.register('PageRevision', pageRevisionDtoSchema);

export const bannerComponent = registry.register(
  'Banner',
  bannerDtoSchema.extend({
    placement: bannerDtoSchema.shape.placement.openapi({ example: 'HOME_HERO' }),
    media: publicImageDtoSchema
      .nullable()
      .describe('DESKTOP, MOBILE, LARGE and XLARGE renditions (PROJECT_CONTEXT \u00a751)'),
  }),
);

export const adminBannerComponent = registry.register(
  'AdminBanner',
  adminBannerDtoSchema.extend({
    targetCategoryIdsJson: jsonText('targetCategoryIds'),
    targetCollectionIdsJson: jsonText('targetCollectionIds'),
    deletedAt,
  }),
);

export const bannerStatsComponent = registry.register('BannerStats', bannerStatsDtoSchema);

export const announcementComponent = registry.register('Announcement', announcementDtoSchema);

export const adminAnnouncementComponent = registry.register(
  'AdminAnnouncement',
  adminAnnouncementDtoSchema.extend({ deletedAt }),
);

export const testimonialComponent = registry.register(
  'Testimonial',
  testimonialDtoSchema.extend({ mediaIdsJson: jsonText('mediaIds'), deletedAt }),
);

export const publicTestimonialComponent = registry.register(
  'PublicTestimonial',
  publicTestimonialDtoSchema.extend({ mediaIdsJson: jsonText('mediaIds'), deletedAt }),
);

export const storeComponent = registry.register(
  'Store',
  storeDtoSchema.extend({
    openingHoursJson: jsonText('openingHours'),
    mediaIdsJson: jsonText('mediaIds'),
    deletedAt,
  }),
);

export const publicStoreComponent = registry.register(
  'PublicStore',
  publicStoreDtoSchema.extend({
    openingHoursJson: jsonText('openingHours'),
    mediaIdsJson: jsonText('mediaIds'),
    deletedAt,
  }),
);

export const adminNavigationMenuComponent = registry.register(
  'AdminNavigationMenu',
  adminNavigationMenuDtoSchema,
);

export const adminNavigationItemComponent = registry.register(
  'AdminNavigationItem',
  adminNavigationItemDtoSchema,
);

export const adminNavigationMenuDetailComponent = registry.register(
  'AdminNavigationMenuDetail',
  adminNavigationMenuDtoSchema.extend({ items: z.array(adminNavigationItemComponent) }),
);

export const faqComponent = registry.register(
  'Faq',
  faqDtoSchema.extend({
    visibility: faqDtoSchema.shape.visibility.openapi({ example: 'SHIPPING' }),
  }),
);

export const adminFaqComponent = registry.register(
  'AdminFaq',
  adminFaqDtoSchema.extend({
    targetProductIdsJson: jsonText('targetProductIds'),
    targetCategoryIdsJson: jsonText('targetCategoryIds'),
    deletedAt,
  }),
);

export const faqCategoryComponent = registry.register(
  'FaqCategory',
  faqCategoryDtoSchema.extend({ deletedAt }),
);

export const helpCategoryComponent = registry.register(
  'HelpCategory',
  helpCategoryDtoSchema.extend({ deletedAt }),
);

export const helpCategoryNodeComponent = registry.register(
  'HelpCategoryNode',
  helpCategoryDtoSchema.extend({ deletedAt, children: nestedNodes('HelpCategoryNode') }),
);

export const helpOverviewComponent = registry.register(
  'HelpOverview',
  z
    .object({
      categories: z.array(helpCategoryNodeComponent),
      featured: z.array(helpArticleSummaryDtoSchema.extend({ helpCategoryId: z.string() })),
    })
    .strict(),
);

export const helpCategoryPageComponent = registry.register(
  'HelpCategoryPage',
  helpCategoryPageDtoSchema.extend({ children: z.array(helpCategoryComponent) }),
);

export const helpArticleComponent = registry.register(
  'HelpArticle',
  helpArticleDtoSchema.extend({
    bodyHtml: z.string().describe('Sanitised at write time against the shared allowlist'),
  }),
);

export const adminHelpArticleComponent = registry.register(
  'AdminHelpArticle',
  adminHelpArticleDtoSchema.extend({
    relatedArticleIdsJson: jsonText('relatedArticleIds'),
    deletedAt,
  }),
);

export const contentSettingsComponent = registry.register(
  'ContentSettings',
  z.record(z.any()).openapi({
    description:
      'Every setting of the content, SEO and CMS groups, and the optional public ones the content ' +
      'screen sets (BC-35, BC-38), by key, as stored: a string, number, boolean, null, a list of ' +
      'lines (`site.usp_lines`) or `{min, max}` (`shipping.typical_eta_days`).',
  }),
);

export const seoMetaComponent = registry.register('SeoMeta', seoMetaDtoSchema);

export const sitemapRebuildComponent = registry.register('SitemapRebuild', sitemapRebuildDtoSchema);

export const synonymComponent = registry.register('Synonym', synonymDtoSchema);

export const searchIndexJobComponent = registry.register(
  'SearchIndexJob',
  searchIndexJobDtoSchema.extend({
    result: z.any().openapi({
      description:
        'Null until the rebuild ends (and on a row from before the job form); then ' +
        '`{ total, processed, written, failed, errors, deleted, entities }` (A-054, BC-71).',
    }),
  }),
);

export const searchDocumentInspectionComponent = registry.register(
  'SearchDocumentInspection',
  searchDocumentInspectionDtoSchema,
);
