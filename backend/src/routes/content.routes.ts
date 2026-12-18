import { Router } from 'express';

import { API_PREFIX } from '@shared/constants';
import { idParamSchema, largePageListQuerySchema } from '@shared/schemas/common';
import {
  cmsReorderSchema,
  contentSettingsSchema,
  navigationItemCreateSchema,
  navigationItemUpdateSchema,
  navigationReorderSchema,
  storeCreateSchema,
  storeUpdateSchema,
  testimonialCreateSchema,
  testimonialPublicQuerySchema,
  testimonialUpdateSchema,
} from '@shared/schemas/cms';

import {
  adminContentSettingsController,
  adminNavigationController,
  adminSeoController,
  adminStoreController,
  adminTestimonialController,
  publicContentController,
} from '../controllers/content.controller';
import {
  adminNavigationItemComponent,
  adminNavigationMenuComponent,
  adminNavigationMenuDetailComponent,
  contentSettingsComponent,
  publicStoreComponent,
  publicTestimonialComponent,
  seoMetaComponent,
  sitemapRebuildComponent,
  storeComponent,
  testimonialComponent,
} from '../docs/contentComponents';
import {
  commonErrorResponses,
  jsonContent,
  nullDataResponse,
  PAGED_LIST,
  pagedBodySchema,
  registry,
  successBodySchema,
  z,
} from '../docs/registry';
import { asyncHandler, authenticate, requirePermission, validate } from '../middleware';
import { csrfProtection } from '../modules/auth/csrf.service';

/** Prompt 10A — testimonials, stores, navigation administration, site settings and SEO. */

const ADMIN_PREFIX = `${API_PREFIX}/admin`;
const adminGuard = [authenticate('ADMIN'), csrfProtection('ADMIN')];

export const publicContentRouter: Router = Router();
export const adminContentRouter: Router = Router();

const anyObject = z.record(z.unknown());
const menuKeyParamSchema = z.object({ key: z.string().trim().min(2).max(40) });

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/content/testimonials`,
  tags: ['Content'],
  summary: 'Customer testimonials, paged',
  description:
    'Each with `avatar`: a PublicImage (THUMB, SMALL) or null (PROJECT_CONTEXT \u00a751). ' +
    '`featured=true` keeps the featured ones. The featured first, then by position, unless ' +
    '`sort` (`position`, `ratingBp`, `capturedAt`, `createdAt`, `updatedAt`) says otherwise. ' +
    PAGED_LIST +
    ' The default `limit` is 100, so a caller that sends none keeps the list while it fits ' +
    '(A-115).',
  request: { query: testimonialPublicQuerySchema },
  responses: {
    ...commonErrorResponses,
    200: jsonContent(pagedBodySchema(publicTestimonialComponent), 'Testimonials (paged)'),
  },
});

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/content/stores`,
  tags: ['Content'],
  summary: 'Showroom locations and opening hours, paged',
  description:
    'Each with `images`: PublicImages (MEDIUM, LARGE) in `mediaIdsJson` order; a deleted or ' +
    'unprocessed photo is left out (PROJECT_CONTEXT \u00a751). The flagship first, then by ' +
    'position, unless `sort` (`name`, `city`, `position`, `createdAt`, `updatedAt`) says ' +
    'otherwise. ' +
    PAGED_LIST +
    ' The default `limit` is 100 (A-115).',
  request: { query: largePageListQuerySchema },
  responses: {
    ...commonErrorResponses,
    200: jsonContent(pagedBodySchema(publicStoreComponent), 'Stores (paged)'),
  },
});

for (const entry of [
  {
    method: 'get' as const,
    path: '/cms/testimonials',
    summary: 'Admin: list testimonials, paged (inactive ones too; 100 a page by default)',
    paged: true,
    item: testimonialComponent,
  },
  {
    method: 'post' as const,
    path: '/cms/testimonials',
    summary: 'Admin: create a testimonial',
    body: testimonialCreateSchema,
    created: true,
    item: testimonialComponent,
  },
  {
    method: 'get' as const,
    path: '/cms/stores',
    summary: 'Admin: list stores, paged (inactive ones too; 100 a page by default)',
    paged: true,
    item: storeComponent,
  },
  {
    method: 'post' as const,
    path: '/cms/stores',
    summary: 'Admin: create a store',
    body: storeCreateSchema,
    created: true,
    item: storeComponent,
  },
  {
    method: 'get' as const,
    path: '/navigation',
    summary: 'Admin: list navigation menus',
    list: true,
    item: adminNavigationMenuComponent,
  },
  {
    method: 'get' as const,
    path: '/content/settings',
    summary: 'Admin: read the content settings',
    item: contentSettingsComponent,
  },
  {
    method: 'put' as const,
    path: '/content/settings',
    summary: 'Admin: write the content settings',
    description:
      'Whitelisted keys only (anything else is 422). Two keys are optional and absent until set ' +
      '(BC-35, BC-38): `checkout.assisted_enquiry_form` (a lead form key, lowercase words joined ' +
      'by dashes; while set, enquiries under that key are accepted) and ' +
      '`shipping.typical_eta_days` (`{min, max}` whole days, 1-365, min <= max). `null` removes ' +
      'either, so GET /settings/public no longer carries it. UX-62 (BC-59): ' +
      '`site.gstin_display` is a well-formed GSTIN (15 characters: a GST state code, a PAN, the ' +
      'entity number, `Z` and the check character, in capitals), or empty or `null` to show none; ' +
      'anything else is 422 on `site.gstin_display`. The Part H sweep (its class): ' +
      '`site.contact_phone` is a phone number a shopper can dial (8 to 15 digits; spaces, dashes, ' +
      'dots, brackets and a leading + between them) and `site.whatsapp_number` an Indian mobile ' +
      'number with its country code (`+91` and ten digits starting 6-9), each as typed, or empty ' +
      'or `null` for none; anything else is 422 on its key, in words a form shows. A value stored ' +
      'before a rule is answered as stored until it is edited. Every write invalidates the ' +
      'settings cache at once.',
    body: contentSettingsSchema,
    item: contentSettingsComponent,
  },
  {
    method: 'post' as const,
    path: '/seo/sitemap/rebuild',
    summary: 'Admin: rebuild the sitemap cache',
    item: sitemapRebuildComponent,
  },
]) {
  registry.registerPath({
    method: entry.method,
    path: `${ADMIN_PREFIX}${entry.path}`,
    tags: ['Admin CMS'],
    summary: entry.summary,
    ...('description' in entry && entry.description ? { description: entry.description } : {}),
    security: [{ adminBearer: [] }],
    request: {
      ...('body' in entry && entry.body ? { body: jsonContent(entry.body, 'Payload') } : {}),
      ...('paged' in entry && entry.paged ? { query: largePageListQuerySchema } : {}),
    },
    responses: {
      ...commonErrorResponses,
      ...('created' in entry && entry.created
        ? { 201: jsonContent(successBodySchema(entry.item), 'Created') }
        : 'paged' in entry && entry.paged
          ? { 200: jsonContent(pagedBodySchema(entry.item), 'Items (paged, R5)') }
          : 'list' in entry && entry.list
            ? { 200: jsonContent(successBodySchema(z.array(entry.item)), 'Items') }
            : { 200: jsonContent(successBodySchema(entry.item), 'Result') }),
    },
  });
}

for (const entry of [
  {
    method: 'patch' as const,
    path: '/cms/testimonials/{id}',
    summary: 'Admin: update a testimonial',
    body: testimonialUpdateSchema,
    item: testimonialComponent,
  },
  {
    method: 'delete' as const,
    path: '/cms/testimonials/{id}',
    summary: 'Admin: delete a testimonial',
  },
  {
    method: 'patch' as const,
    path: '/cms/stores/{id}',
    summary: 'Admin: update a store',
    body: storeUpdateSchema,
    item: storeComponent,
  },
  { method: 'delete' as const, path: '/cms/stores/{id}', summary: 'Admin: delete a store' },
  {
    method: 'patch' as const,
    path: '/navigation/items/{id}',
    summary: 'Admin: update a navigation item',
    description:
      'F4 (A-170): send the menu `version` you read (GET /admin/navigation/{key}); a change to the ' +
      'menu or any of its items made since answers 409 STALE_RESOURCE and writes nothing. Every ' +
      'item write moves the menu version; the answer carries it as `menuVersion`. Optional until ' +
      'the admin final pass (Phase 8). A `parentId` that is not an item of the same menu is 422 ' +
      'on parentId; the item itself or one inside it, 409 NAVIGATION_CYCLE.',
    body: navigationItemUpdateSchema,
    item: adminNavigationItemComponent,
  },
  {
    method: 'delete' as const,
    path: '/navigation/items/{id}',
    summary: 'Admin: delete a navigation item',
  },
]) {
  registry.registerPath({
    method: entry.method,
    path: `${ADMIN_PREFIX}${entry.path}`,
    tags: ['Admin CMS'],
    summary: entry.summary,
    ...('description' in entry && entry.description ? { description: entry.description } : {}),
    security: [{ adminBearer: [] }],
    request: {
      params: idParamSchema,
      ...('body' in entry && entry.body ? { body: jsonContent(entry.body, 'Payload') } : {}),
    },
    responses: {
      ...commonErrorResponses,
      200:
        entry.method === 'delete'
          ? nullDataResponse
          : jsonContent(successBodySchema(('item' in entry && entry.item) || anyObject), 'Item'),
    },
  });
}

for (const path of ['/cms/testimonials/reorder', '/cms/stores/reorder']) {
  registry.registerPath({
    method: 'post',
    path: `${ADMIN_PREFIX}${path}`,
    tags: ['Admin CMS'],
    summary: `Admin: reorder ${path.includes('stores') ? 'stores' : 'testimonials'}`,
    security: [{ adminBearer: [] }],
    request: { body: jsonContent(cmsReorderSchema, 'Order') },
    responses: { ...commonErrorResponses, 200: nullDataResponse },
  });
}

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/navigation/{key}`,
  tags: ['Admin CMS'],
  summary: 'Admin: one navigation menu with its items',
  description:
    'F4 (A-170): the menu carries its `version`, which every write to it or its items moves; send ' +
    'it with an item change or a reorder.',
  security: [{ adminBearer: [] }],
  request: { params: menuKeyParamSchema },
  responses: {
    ...commonErrorResponses,
    200: jsonContent(successBodySchema(adminNavigationMenuDetailComponent), 'Menu'),
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/navigation/{key}/items`,
  tags: ['Admin CMS'],
  summary: 'Admin: add a navigation item',
  description:
    'The target is verified: CATEGORY needs a live category, COLLECTION a live collection, PAGE a ' +
    'published page, URL a relative or https link. Depth is capped at 3. F4 (A-170): moves the ' +
    "menu's version; the answer carries it as `menuVersion`. A `parentId` that is not an item of " +
    'this menu is 422 on parentId.',
  security: [{ adminBearer: [] }],
  request: { params: menuKeyParamSchema, body: jsonContent(navigationItemCreateSchema, 'Item') },
  responses: {
    ...commonErrorResponses,
    201: jsonContent(successBodySchema(adminNavigationItemComponent), 'Created'),
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/navigation/{key}/reorder`,
  tags: ['Admin CMS'],
  summary: 'Admin: reorder a navigation menu',
  description:
    'F4 (A-170): send the menu `version` you read; a reorder from a list that changed since ' +
    'answers 409 STALE_RESOURCE and moves nothing. Optional until the admin final pass (Phase 8).',
  security: [{ adminBearer: [] }],
  request: { params: menuKeyParamSchema, body: jsonContent(navigationReorderSchema, 'Order') },
  responses: { ...commonErrorResponses, 200: nullDataResponse },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/seo/preview/{type}/{id}`,
  tags: ['Admin CMS'],
  summary: 'Admin: the meta tags an entity will render with',
  security: [{ adminBearer: [] }],
  request: { params: z.object({ type: z.string(), id: z.string() }) },
  responses: {
    ...commonErrorResponses,
    200: jsonContent(successBodySchema(seoMetaComponent), 'Meta'),
  },
});

/*
 * Root-mounted, outside API_PREFIX and outside the API rate limiter: crawlers look for these at
 * the root and nowhere else, and throttling Googlebot is a way to get deindexed.
 */
const xmlResponse = {
  description: 'XML',
  content: { 'application/xml': { schema: z.string() } },
};

registry.registerPath({
  method: 'get',
  path: '/sitemap.xml',
  tags: ['SEO'],
  summary: 'Sitemap index',
  description: 'Lists one child sitemap per section per SITEMAP_PAGE_SIZE page.',
  responses: { 200: xmlResponse },
});

registry.registerPath({
  method: 'get',
  path: '/sitemap-{section}.xml',
  tags: ['SEO'],
  summary: 'One sitemap section',
  description:
    'Sections: products, categories, collections, pages, help. A page number may be appended ' +
    '(`sitemap-products-2.xml`). Only indexable, published, non-noIndex, non-deleted entries.',
  request: { params: z.object({ section: z.string().openapi({ example: 'products' }) }) },
  responses: { 200: xmlResponse, 404: xmlResponse },
});

registry.registerPath({
  method: 'get',
  path: '/robots.txt',
  tags: ['SEO'],
  summary: 'robots.txt, rendered from settings',
  responses: {
    200: { description: 'Plain text', content: { 'text/plain': { schema: z.string() } } },
  },
});

/* --------------------------------------------------------------- routes */

publicContentRouter.get(
  '/content/testimonials',
  validate({ query: testimonialPublicQuerySchema }),
  asyncHandler(publicContentController.testimonials),
);
publicContentRouter.get(
  '/content/stores',
  validate({ query: largePageListQuerySchema }),
  asyncHandler(publicContentController.stores),
);

adminContentRouter.get(
  '/cms/testimonials',
  authenticate('ADMIN'),
  requirePermission('cms.page.read'),
  validate({ query: largePageListQuerySchema }),
  asyncHandler(adminTestimonialController.list),
);

adminContentRouter.post(
  '/cms/testimonials/reorder',
  ...adminGuard,
  requirePermission('cms.page.update'),
  validate({ body: cmsReorderSchema }),
  asyncHandler(adminTestimonialController.reorder),
);

adminContentRouter.post(
  '/cms/testimonials',
  ...adminGuard,
  requirePermission('cms.page.create'),
  validate({ body: testimonialCreateSchema }),
  asyncHandler(adminTestimonialController.create),
);

adminContentRouter.patch(
  '/cms/testimonials/:id',
  ...adminGuard,
  requirePermission('cms.page.update'),
  validate({ params: idParamSchema, body: testimonialUpdateSchema }),
  asyncHandler(adminTestimonialController.update),
);

adminContentRouter.delete(
  '/cms/testimonials/:id',
  ...adminGuard,
  requirePermission('cms.page.delete'),
  validate({ params: idParamSchema }),
  asyncHandler(adminTestimonialController.remove),
);

adminContentRouter.get(
  '/cms/stores',
  authenticate('ADMIN'),
  requirePermission('cms.page.read'),
  validate({ query: largePageListQuerySchema }),
  asyncHandler(adminStoreController.list),
);

adminContentRouter.post(
  '/cms/stores/reorder',
  ...adminGuard,
  requirePermission('cms.page.update'),
  validate({ body: cmsReorderSchema }),
  asyncHandler(adminStoreController.reorder),
);

adminContentRouter.post(
  '/cms/stores',
  ...adminGuard,
  requirePermission('cms.page.create'),
  validate({ body: storeCreateSchema }),
  asyncHandler(adminStoreController.create),
);

adminContentRouter.patch(
  '/cms/stores/:id',
  ...adminGuard,
  requirePermission('cms.page.update'),
  validate({ params: idParamSchema, body: storeUpdateSchema }),
  asyncHandler(adminStoreController.update),
);

adminContentRouter.delete(
  '/cms/stores/:id',
  ...adminGuard,
  requirePermission('cms.page.delete'),
  validate({ params: idParamSchema }),
  asyncHandler(adminStoreController.remove),
);

adminContentRouter.get(
  '/navigation',
  authenticate('ADMIN'),
  requirePermission('cms.navigation.read'),
  asyncHandler(adminNavigationController.listMenus),
);

// Before '/navigation/:key', or 'items' is read as a menu key.
adminContentRouter.patch(
  '/navigation/items/:id',
  ...adminGuard,
  requirePermission('cms.navigation.update'),
  validate({ params: idParamSchema, body: navigationItemUpdateSchema }),
  asyncHandler(adminNavigationController.updateItem),
);

adminContentRouter.delete(
  '/navigation/items/:id',
  ...adminGuard,
  requirePermission('cms.navigation.update'),
  validate({ params: idParamSchema }),
  asyncHandler(adminNavigationController.removeItem),
);

adminContentRouter.get(
  '/navigation/:key',
  authenticate('ADMIN'),
  requirePermission('cms.navigation.read'),
  validate({ params: menuKeyParamSchema }),
  asyncHandler(adminNavigationController.menu),
);

adminContentRouter.post(
  '/navigation/:key/items',
  ...adminGuard,
  requirePermission('cms.navigation.update'),
  validate({ params: menuKeyParamSchema, body: navigationItemCreateSchema }),
  asyncHandler(adminNavigationController.createItem),
);

adminContentRouter.post(
  '/navigation/:key/reorder',
  ...adminGuard,
  requirePermission('cms.navigation.update'),
  validate({ params: menuKeyParamSchema, body: navigationReorderSchema }),
  asyncHandler(adminNavigationController.reorder),
);

adminContentRouter.get(
  '/content/settings',
  authenticate('ADMIN'),
  requirePermission('system.setting.read'),
  asyncHandler(adminContentSettingsController.get),
);

adminContentRouter.put(
  '/content/settings',
  ...adminGuard,
  requirePermission('system.setting.update'),
  validate({ body: contentSettingsSchema }),
  asyncHandler(adminContentSettingsController.put),
);

adminContentRouter.post(
  '/seo/sitemap/rebuild',
  ...adminGuard,
  requirePermission('cms.page.update'),
  asyncHandler(adminSeoController.rebuild),
);

adminContentRouter.get(
  '/seo/preview/:type/:id',
  authenticate('ADMIN'),
  requirePermission('cms.page.read'),
  asyncHandler(adminSeoController.preview),
);
