import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { BLOCK_REGISTRY } from '@shared/cms/blockRegistry';
import {
  adminAnnouncementDtoSchema,
  adminBannerDtoSchema,
  adminFaqDtoSchema,
  adminHelpArticleDtoSchema,
  adminNavigationItemDtoSchema,
  adminNavigationMenuDetailDtoSchema,
  adminNavigationMenuDtoSchema,
  adminPageDtoSchema,
  announcementDtoSchema,
  bannerDtoSchema,
  bannerStatsDtoSchema,
  contentSettingsDtoSchema,
  faqCategoryDtoSchema,
  faqDtoSchema,
  helpArticleDtoSchema,
  helpCategoryDtoSchema,
  helpCategoryNodeDtoSchema,
  helpCategoryPageDtoSchema,
  helpOverviewDtoSchema,
  pageRevisionDtoSchema,
  publicSettingsDtoSchema,
  publicStoreDtoSchema,
  publicTestimonialDtoSchema,
  renderedPageDtoSchema,
  seoMetaDtoSchema,
  sitemapRebuildDtoSchema,
  storeDtoSchema,
  testimonialDtoSchema,
} from '@shared/schemas/cms';
import {
  searchDocumentInspectionDtoSchema,
  searchIndexJobDtoSchema,
  searchReindexResultDtoSchema,
  synonymDtoSchema,
} from '@shared/schemas/storefront';

import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { adminJobsJob } from '../src/jobs/definitions';
import { runJob } from '../src/jobs/jobRunner';
import { bannerService } from '../src/modules/cms/banner.service';

import { expectOk, superAdminClient, type AdminClient } from './helpers/adminClient';

/**
 * BC-39, A-151 - what the CMS, content, settings and search routes answer is their shared DTO
 * (`@shared/types/cms`, `@shared/types/storefront`), checked with the strict Zod twins both
 * clients can vendor: a field a route sends that its DTO does not name fails here, and so does one
 * the DTO promises and the route forgot. A JSON column is answered parsed beside its text, and
 * no column an answer carried as a raw row is gone (additive only).
 */

const app = createApp();
const API = '/api/v1';
const tag = Date.now().toString(36);

let admin: AdminClient;

const created = {
  pages: [] as string[],
  banners: [] as string[],
  announcements: [] as string[],
  testimonials: [] as string[],
  stores: [] as string[],
  navigationItems: [] as string[],
  faqs: [] as string[],
  faqCategories: [] as string[],
  helpArticles: [] as string[],
  helpCategories: [] as string[],
};

beforeAll(async () => {
  admin = await superAdminClient(`dto.contract.${tag}@clearwood.local`);
});

afterAll(async () => {
  await prisma.page.deleteMany({ where: { id: { in: created.pages } } });
  await prisma.banner.deleteMany({ where: { id: { in: created.banners } } });
  await prisma.announcementBar.deleteMany({ where: { id: { in: created.announcements } } });
  await prisma.testimonial.deleteMany({ where: { id: { in: created.testimonials } } });
  await prisma.storeLocation.deleteMany({ where: { id: { in: created.stores } } });
  await prisma.navigationItem.deleteMany({ where: { id: { in: created.navigationItems } } });
  // By category too: an answer that failed its parse was never recorded by id.
  await prisma.faq.deleteMany({
    where: { OR: [{ id: { in: created.faqs } }, { faqCategoryId: { in: created.faqCategories } }] },
  });
  await prisma.faqCategory.deleteMany({ where: { id: { in: created.faqCategories } } });
  await prisma.helpArticle.deleteMany({
    where: {
      OR: [
        { id: { in: created.helpArticles } },
        { helpCategoryId: { in: created.helpCategories } },
      ],
    },
  });
  // Children first: a parent is still referenced until they go.
  for (const id of [...created.helpCategories].reverse()) {
    await prisma.helpCategory.deleteMany({ where: { id } });
  }
});

/** Parsed with the DTO's strict twin; the issues are the failure message. */
function asDto<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
  const parsed = schema.safeParse(value);
  expect(parsed.success ? [] : parsed.error.issues, label).toEqual([]);
  return value as T;
}

/** Every column of the row is still in the answer: mapping it to its DTO dropped none. */
function expectEveryColumn(answer: object, row: object, label: string): void {
  expect(
    Object.keys(row).filter((column) => !(column in answer)),
    label,
  ).toEqual([]);
}

const publicGet = (url: string) => request(app).get(`${API}${url}`);

describe('the CMS answers are their shared DTOs (BC-39)', () => {
  it('answers a page, its blocks and revisions, and the rendered page, as their DTOs', async () => {
    const slug = `dto-page-${tag}`;
    const page = asDto(
      adminPageDtoSchema,
      expectOk(await admin.post('/cms/pages', { slug, title: 'DTO page' }), 201),
      'create',
    );
    created.pages.push(page.id);

    asDto(
      adminPageDtoSchema,
      expectOk(
        await admin.post(`/cms/pages/${page.id}/blocks`, {
          type: 'RICH_TEXT',
          config: BLOCK_REGISTRY.RICH_TEXT.defaultConfig,
        }),
        201,
      ),
      'block',
    );
    const published = asDto(
      adminPageDtoSchema,
      expectOk(await admin.post(`/cms/pages/${page.id}/publish`)),
      'publish',
    );
    expect(published).toMatchObject({ state: 'LIVE', liveSlug: slug });

    asDto(z.array(adminPageDtoSchema), expectOk(await admin.get(`/cms/pages?q=${slug}`)), 'list');
    const revisions = asDto(
      z.array(pageRevisionDtoSchema),
      expectOk(await admin.get(`/cms/pages/${page.id}/revisions`)),
      'revisions',
    );
    expect(revisions.some((revision) => revision.isPublished)).toBe(true);

    asDto(
      renderedPageDtoSchema,
      expectOk(await admin.post(`/cms/pages/${page.id}/preview`)),
      'preview',
    );
    asDto(renderedPageDtoSchema, expectOk(await publicGet(`/content/pages/${slug}`)), 'public');
    asDto(renderedPageDtoSchema, expectOk(await publicGet('/content/home')), 'home');
  });

  it('answers banners with their targets parsed, and the announcement bar', async () => {
    const [category, collection] = await Promise.all([
      prisma.category.findFirstOrThrow({ where: { deletedAt: null, isActive: true } }),
      prisma.collection.findFirstOrThrow({ where: { deletedAt: null } }),
    ]);
    const banner = asDto(
      adminBannerDtoSchema,
      expectOk(
        await admin.post('/cms/banners', {
          name: `DTO banner ${tag}`,
          placement: 'CATEGORY_TOP',
          targetCategoryIds: [category.id],
          targetCollectionIds: [collection.id],
        }),
        201,
      ),
      'create',
    );
    created.banners.push(banner.id);
    expect(banner.targetCategoryIds).toEqual([category.id]);
    expect(banner.targetCollectionIds).toEqual([collection.id]);
    // Deprecated, still sent: the text the parsed list came from.
    expect(JSON.parse(banner.targetCategoryIdsJson ?? 'null')).toEqual([category.id]);

    const edited = asDto(
      adminBannerDtoSchema,
      expectOk(
        await admin.patch(`/cms/banners/${banner.id}`, {
          headline: 'Made in our workshop',
          version: banner.version,
        }),
      ),
      'update',
    );
    const listed = asDto(
      z.array(adminBannerDtoSchema),
      expectOk(await admin.get('/cms/banners?placement=CATEGORY_TOP')),
      'list',
    );
    expect(listed.find((row) => row.id === banner.id)?.headline).toBe(edited.headline);
    expectEveryColumn(
      edited,
      await prisma.banner.findUniqueOrThrow({ where: { id: banner.id } }),
      'banner',
    );

    await bannerService.recordImpression(banner.id);
    const stats = asDto(
      bannerStatsDtoSchema,
      expectOk(await admin.get(`/cms/banners/${banner.id}/stats`)),
      'stats',
    );
    expect(stats.daily.length).toBeGreaterThan(0);

    const shown = asDto(
      z.array(bannerDtoSchema),
      expectOk(
        await publicGet(
          `/content/banners?placement=CATEGORY_TOP&device=DESKTOP&categoryId=${category.id}` +
            `&collectionId=${collection.id}`,
        ),
      ),
      'public',
    );
    expect(shown.map((row) => row.id)).toContain(banner.id);

    const announcement = asDto(
      adminAnnouncementDtoSchema,
      expectOk(await admin.post('/cms/announcements', { message: `DTO bar ${tag}` }), 201),
      'announcement',
    );
    created.announcements.push(announcement.id);
    asDto(
      z.array(adminAnnouncementDtoSchema),
      expectOk(await admin.get('/cms/announcements')),
      'announcements',
    );
    expectEveryColumn(
      announcement,
      await prisma.announcementBar.findUniqueOrThrow({ where: { id: announcement.id } }),
      'announcement',
    );
    expect(
      asDto(
        announcementDtoSchema.nullable(),
        expectOk(await publicGet('/content/announcement?device=DESKTOP')),
        'public announcement',
      ),
    ).not.toBeNull();
  });
});

describe('the content answers are their shared DTOs (BC-39)', () => {
  it('answers testimonials and stores with their photos and opening hours parsed', async () => {
    const media = await prisma.media.findFirstOrThrow({
      where: { status: 'READY', deletedAt: null },
    });

    const testimonial = asDto(
      testimonialDtoSchema,
      expectOk(
        await admin.post('/cms/testimonials', {
          authorName: 'Meera',
          quote: `Sturdy and beautiful ${tag}`,
          mediaIds: [media.id],
          isFeatured: true,
        }),
        201,
      ),
      'testimonial',
    );
    created.testimonials.push(testimonial.id);
    expect(testimonial.mediaIds).toEqual([media.id]);
    asDto(
      z.array(testimonialDtoSchema),
      expectOk(await admin.get('/cms/testimonials')),
      'testimonials',
    );
    const shownTestimonials = asDto(
      z.array(publicTestimonialDtoSchema),
      expectOk(await publicGet('/content/testimonials')),
      'public testimonials',
    );
    const shownTestimonial = shownTestimonials.find((row) => row.id === testimonial.id);
    expect(shownTestimonial?.mediaIds).toEqual([media.id]);
    expectEveryColumn(
      shownTestimonial ?? {},
      await prisma.testimonial.findUniqueOrThrow({ where: { id: testimonial.id } }),
      'testimonial',
    );

    const store = asDto(
      storeDtoSchema,
      expectOk(
        await admin.post('/cms/stores', {
          name: `DTO store ${tag}`,
          slug: `dto-store-${tag}`,
          addressLine1: '12 Workshop Lane',
          city: 'Jodhpur',
          state: 'Rajasthan',
          stateCode: 'RJ',
          pincode: '342001',
          openingHours: [
            { day: 'MON', opens: '10:00', closes: '19:00' },
            { day: 'SUN', opens: '00:00', closes: '00:00', closed: true },
          ],
          mediaIds: [media.id],
        }),
        201,
      ),
      'store',
    );
    created.stores.push(store.id);
    expect(store.openingHours).toEqual([
      { day: 'MON', opens: '10:00', closes: '19:00', closed: false },
      { day: 'SUN', opens: '00:00', closes: '00:00', closed: true },
    ]);
    expect(store.mediaIds).toEqual([media.id]);
    asDto(z.array(storeDtoSchema), expectOk(await admin.get('/cms/stores')), 'stores');

    const shownStores = asDto(
      z.array(publicStoreDtoSchema),
      expectOk(await publicGet('/content/stores')),
      'public stores',
    );
    const shownStore = shownStores.find((row) => row.id === store.id);
    expect(shownStore?.openingHours).toEqual(store.openingHours);
    // Deprecated, still sent: the storefront parses this text today.
    expect(JSON.parse(shownStore?.openingHoursJson ?? 'null')).toHaveLength(2);
    expectEveryColumn(
      shownStore ?? {},
      await prisma.storeLocation.findUniqueOrThrow({ where: { id: store.id } }),
      'store',
    );
  });

  it('answers the navigation editor with its menus and items', async () => {
    const menus = asDto(
      z.array(adminNavigationMenuDtoSchema),
      expectOk(await admin.get('/navigation')),
      'menus',
    );
    const key = menus[0]?.key ?? 'MAIN';

    const item = asDto(
      adminNavigationItemDtoSchema,
      expectOk(
        await admin.post(`/navigation/${key}/items`, {
          label: `DTO ${tag}`,
          type: 'URL',
          url: '/faq',
        }),
        201,
      ),
      'item',
    );
    created.navigationItems.push(item.id);
    const edited = asDto(
      adminNavigationItemDtoSchema,
      expectOk(await admin.patch(`/navigation/items/${item.id}`, { label: `DTO edited ${tag}` })),
      'update',
    );
    expectEveryColumn(
      edited,
      await prisma.navigationItem.findUniqueOrThrow({ where: { id: item.id } }),
      'item',
    );

    const menu = asDto(
      adminNavigationMenuDetailDtoSchema,
      expectOk(await admin.get(`/navigation/${key}`)),
      'menu',
    );
    expect(menu.items.map((row) => row.label)).toContain(`DTO edited ${tag}`);
    expectEveryColumn(
      menu,
      await prisma.navigationMenu.findUniqueOrThrow({ where: { key } }),
      'menu',
    );
  });

  it('answers the content settings, the public settings and the SEO tools as their DTOs', async () => {
    asDto(contentSettingsDtoSchema, expectOk(await admin.get('/content/settings')), 'settings');
    asDto(
      contentSettingsDtoSchema,
      expectOk(
        await admin.put('/content/settings', { 'shipping.typical_eta_days': { min: 3, max: 6 } }),
      ),
      'settings write',
    );

    const settings = asDto(
      publicSettingsDtoSchema,
      expectOk(await publicGet('/settings/public')),
      'public settings',
    );
    expect(settings['shipping.typical_eta_days']).toEqual({ min: 3, max: 6 });

    asDto(sitemapRebuildDtoSchema, expectOk(await admin.post('/seo/sitemap/rebuild')), 'sitemap');
    const page = await prisma.page.findFirstOrThrow({ where: { deletedAt: null } });
    expect(
      asDto(
        seoMetaDtoSchema,
        expectOk(await admin.get(`/seo/preview/page/${page.id}`)),
        'seo preview',
      ),
    ).toMatchObject({ found: true, entityType: 'PAGE' });
    expect(
      asDto(
        seoMetaDtoSchema,
        expectOk(await admin.get('/seo/preview/page/no-such-page')),
        'seo preview of nothing',
      ),
    ).toEqual({ found: false });
  });
});

describe('the FAQ and help centre answers are their shared DTOs (BC-39)', () => {
  it('answers FAQ categories and FAQs with their targets parsed', async () => {
    const [product, category] = await Promise.all([
      prisma.product.findFirstOrThrow({ where: { deletedAt: null, status: 'ACTIVE' } }),
      prisma.category.findFirstOrThrow({ where: { deletedAt: null, isActive: true } }),
    ]);

    const faqCategory = asDto(
      faqCategoryDtoSchema,
      expectOk(
        await admin.post('/cms/faq-categories', { name: 'DTO care', slug: `dto-care-${tag}` }),
        201,
      ),
      'category',
    );
    created.faqCategories.push(faqCategory.id);
    asDto(
      faqCategoryDtoSchema,
      expectOk(
        await admin.patch(`/cms/faq-categories/${faqCategory.id}`, {
          description: 'Looking after solid wood',
          version: faqCategory.version,
        }),
      ),
      'category update',
    );

    const faq = asDto(
      adminFaqDtoSchema,
      expectOk(
        await admin.post('/cms/faqs', {
          faqCategoryId: faqCategory.id,
          question: `How do I oil sheesham ${tag}?`,
          answer: 'Twice a year, with a soft cloth.',
          targetProductIds: [product.id],
          targetCategoryIds: [category.id],
        }),
        201,
      ),
      'faq',
    );
    created.faqs.push(faq.id);
    expect(faq.targetProductIds).toEqual([product.id]);
    expect(faq.targetCategoryIds).toEqual([category.id]);

    const edited = asDto(
      adminFaqDtoSchema,
      expectOk(await admin.patch(`/cms/faqs/${faq.id}`, { position: 3, version: faq.version })),
      'faq update',
    );
    expectEveryColumn(edited, await prisma.faq.findUniqueOrThrow({ where: { id: faq.id } }), 'faq');
    asDto(z.array(adminFaqDtoSchema), expectOk(await admin.get('/cms/faqs')), 'faqs');
    const categories = asDto(
      z.array(faqCategoryDtoSchema),
      expectOk(await admin.get('/cms/faq-categories')),
      'categories',
    );
    expectEveryColumn(
      categories.find((row) => row.id === faqCategory.id) ?? {},
      await prisma.faqCategory.findUniqueOrThrow({ where: { id: faqCategory.id } }),
      'faq category',
    );

    const shown = asDto(
      z.array(faqDtoSchema),
      expectOk(await publicGet(`/content/faqs?q=${encodeURIComponent(tag)}`)),
      'public faqs',
    );
    expect(shown.map((row) => row.id)).toContain(faq.id);
    asDto(
      z.array(faqCategoryDtoSchema),
      expectOk(await publicGet('/content/faq-categories')),
      'public categories',
    );
  });

  it('answers help categories and articles, the tree and the public help centre', async () => {
    const parent = asDto(
      helpCategoryDtoSchema,
      expectOk(
        await admin.post('/cms/help/categories', { name: 'DTO help', slug: `dto-help-${tag}` }),
        201,
      ),
      'category',
    );
    created.helpCategories.push(parent.id);
    const child = asDto(
      helpCategoryDtoSchema,
      expectOk(
        await admin.post('/cms/help/categories', {
          name: 'DTO help child',
          slug: `dto-help-child-${tag}`,
          parentId: parent.id,
        }),
        201,
      ),
      'child category',
    );
    created.helpCategories.push(child.id);
    asDto(
      helpCategoryDtoSchema,
      expectOk(
        await admin.patch(`/cms/help/categories/${child.id}`, {
          description: 'Delivery and assembly',
          version: child.version,
        }),
      ),
      'category update',
    );

    const first = asDto(
      adminHelpArticleDtoSchema,
      expectOk(
        await admin.post('/cms/help/articles', {
          helpCategoryId: parent.id,
          slug: `dto-assembly-${tag}`,
          title: 'Assembly',
          bodyMarkdown: 'Every piece arrives assembled by our own carpenters.',
          status: 'PUBLISHED',
        }),
        201,
      ),
      'article',
    );
    created.helpArticles.push(first.id);
    const second = asDto(
      adminHelpArticleDtoSchema,
      expectOk(
        await admin.post('/cms/help/articles', {
          helpCategoryId: parent.id,
          slug: `dto-delivery-${tag}`,
          title: 'Delivery',
          bodyMarkdown: 'We deliver to your door and place the piece where you want it.',
          status: 'PUBLISHED',
          relatedArticleIds: [first.id],
        }),
        201,
      ),
      'related article',
    );
    created.helpArticles.push(second.id);
    expect(second.relatedArticleIds).toEqual([first.id]);

    const edited = asDto(
      adminHelpArticleDtoSchema,
      expectOk(
        await admin.patch(`/cms/help/articles/${second.id}`, {
          excerpt: 'Door to room',
          version: second.version,
        }),
      ),
      'article update',
    );
    expectEveryColumn(
      edited,
      await prisma.helpArticle.findUniqueOrThrow({ where: { id: second.id } }),
      'article',
    );
    asDto(
      z.array(adminHelpArticleDtoSchema),
      expectOk(await admin.get(`/cms/help/articles?categoryId=${parent.id}`)),
      'articles',
    );

    const tree = asDto(
      z.array(helpCategoryNodeDtoSchema),
      expectOk(await admin.get('/cms/help/categories')),
      'tree',
    );
    const node = tree.find((row) => row.id === parent.id);
    expect(node?.children.map((row) => row.id)).toEqual([child.id]);
    expectEveryColumn(
      node ?? {},
      await prisma.helpCategory.findUniqueOrThrow({ where: { id: parent.id } }),
      'tree node',
    );

    asDto(helpOverviewDtoSchema, expectOk(await publicGet('/content/help')), 'overview');
    const categoryPage = asDto(
      helpCategoryPageDtoSchema,
      expectOk(await publicGet(`/content/help/${parent.slug}`)),
      'category page',
    );
    expect(categoryPage.children.map((row) => row.id)).toEqual([child.id]);
    expectEveryColumn(
      categoryPage.children[0] ?? {},
      await prisma.helpCategory.findUniqueOrThrow({ where: { id: child.id } }),
      'category page child',
    );
    const article = asDto(
      helpArticleDtoSchema,
      expectOk(await publicGet(`/content/help/articles/${second.slug}`)),
      'public article',
    );
    expect(article.related.map((row) => row.id)).toEqual([first.id]);
  });
});

describe('the search admin answers are their shared DTOs (BC-39)', () => {
  it('answers synonyms, a reindex job with its counts, and what was indexed for a product', async () => {
    const term = `dtoterm${tag}`;
    asDto(
      synonymDtoSchema,
      expectOk(await admin.post('/search/synonyms', { term, synonyms: ['dtosynonym'] }), 201),
      'synonym',
    );
    asDto(
      synonymDtoSchema,
      expectOk(await admin.patch(`/search/synonyms/${term}`, { note: 'contract test' })),
      'synonym update',
    );
    asDto(
      z.array(synonymDtoSchema),
      expectOk(await admin.get('/search/synonyms?limit=100')),
      'synonyms',
    );
    expect(expectOk(await admin.delete(`/search/synonyms/${term}`))).toEqual({ deleted: true });

    const queued = asDto(
      searchIndexJobDtoSchema,
      expectOk(await admin.post('/search/reindex?entityType=BRAND'), 202),
      'queued',
    );
    await runJob(adminJobsJob, { owner: `dto-contract-${tag}` });
    const job = asDto(
      searchIndexJobDtoSchema,
      expectOk(await admin.get(`/search/jobs/${queued.id}`)),
      'job',
    );
    expect(job.status).toBe('COMPLETED');
    const result = asDto(searchReindexResultDtoSchema, job.result, 'job result');
    expect(result.entities.BRAND?.total).toBe(result.total);
    asDto(z.array(searchIndexJobDtoSchema), expectOk(await admin.get('/search/jobs')), 'jobs');

    const product = await prisma.product.findFirstOrThrow({ where: { slug: 'goli-pouffe' } });
    const inspection = asDto(
      searchDocumentInspectionDtoSchema,
      expectOk(await admin.get(`/catalog/products/${product.id}/search-document`)),
      'search document',
    );
    expect(inspection.stored?.entityId).toBe(product.id);
    expect(inspection.rebuilt?.checksum).toBe(inspection.stored?.checksum);
    expectEveryColumn(
      inspection.stored ?? {},
      await prisma.searchDocument.findFirstOrThrow({
        where: { entityType: 'PRODUCT', entityId: product.id, locale: 'en' },
      }),
      'stored document',
    );
  });
});
