import { Router } from 'express';

import { API_PREFIX } from '@shared/constants';
import { idParamSchema, listQuerySchema, slugParamSchema } from '@shared/schemas/common';
import {
  analyticsQuerySchema,
  collectionListQuerySchema,
  collectionRulePreviewSchema,
  optionsQuerySchema,
  pdpQuerySchema,
  productBatchSchema,
  reindexQuerySchema,
  relatedQuerySchema,
  resolvePathSchema,
  searchClickSchema,
  searchQuerySchema,
  storefrontListQuerySchema,
  suggestQuerySchema,
  synonymCreateSchema,
  synonymTermParamSchema,
  synonymUpdateSchema,
  viewBeaconSchema,
} from '@shared/schemas/storefront';

import {
  adminCollectionRulesController,
  adminSearchController,
  storefrontController,
} from '../controllers/storefront.controller';
import {
  searchDocumentInspectionComponent,
  searchIndexJobComponent,
  synonymComponent,
} from '../docs/contentComponents';
import {
  PAGED_LIST,
  commonErrorResponses,
  errorBodySchema,
  jsonContent,
  pagedBodySchema,
  registry,
  successBodySchema,
  z,
} from '../docs/registry';
import {
  asyncHandler,
  authRateLimit,
  authenticate,
  optionalAuth,
  requirePermission,
  validate,
} from '../middleware';
import { csrfProtection } from '../modules/auth/csrf.service';

/**
 * Prompt 7 — the storefront read surface.
 *
 * Every public route uses `optionalAuth('CUSTOMER')` so a signed-in customer's group pricing is
 * applied automatically while anonymous browsing still works.
 */

const ADMIN_PREFIX = `${API_PREFIX}/admin`;
const guard = [authenticate('ADMIN'), csrfProtection('ADMIN')];

const unauthorised = { 401: jsonContent(errorBodySchema, 'Not authenticated') };
const forbidden = { 403: jsonContent(errorBodySchema, 'Missing permission or CSRF token') };
const notFoundResponse = { 404: jsonContent(errorBodySchema, 'No such record') };

export const storefrontRouter: Router = Router();
export const adminStorefrontRouter: Router = Router();

/* ----------------------------------------------------------- OpenAPI docs */

const anyObject = z.record(z.any());

const productCardSchema = registry.register(
  'ProductCard',
  z.object({
    id: z.string(),
    slug: z.string(),
    sku: z.string(),
    name: z.string(),
    pricePaise: z.number().int(),
    indexedMinPricePaise: z.number().int().nullable(),
    compareAtPricePaise: z.number().int().nullable(),
    savingsPaise: z.number().int(),
    inStock: z.boolean(),
    stockStatus: z.string(),
    ratingAvgBp: z.number().int(),
    swatches: z
      .array(anyObject)
      .describe('Each swatch: swatchMediaId and swatchImage (a PublicImage with THUMB, or null)'),
    image: anyObject.nullable(),
    hoverImage: anyObject
      .nullable()
      .describe('First generic HOVER image (no variant or colour scope), same renditions as image'),
  }),
);

const facetSchema = registry.register(
  'Facet',
  z.object({
    key: z.string(),
    kind: z.enum(['ATTRIBUTE', 'BRAND', 'PRICE', 'AVAILABILITY', 'RATING', 'FLAG']),
    label: z.string(),
    attributeId: z.string().nullable(),
    values: z
      .array(anyObject)
      .describe('Attribute values carry swatchMediaId and swatchImage (PublicImage | null)'),
    minPaise: z.number().int().optional(),
    maxPaise: z.number().int().optional(),
    buckets: z.array(anyObject).optional(),
  }),
);

const productListSchema = registry.register(
  'ProductList',
  z.object({
    items: z.array(productCardSchema),
    facets: z.array(facetSchema),
    appliedFilters: z.array(anyObject),
    availableSorts: z.array(anyObject),
    sort: z.string(),
    /** `DEFAULT_GROUP` or `CUSTOMER_GROUP:<code>` — filtering always uses the default group. */
    pricingBasis: z.string(),
    priceBounds: z.object({ minPaise: z.number().int(), maxPaise: z.number().int() }),
    nextCursor: z.string().nullable(),
    query: z.string().nullable(),
    totalCount: z.number().int(),
  }),
);

const productDetailSchema = registry.register(
  'StorefrontProductDetail',
  z
    .object({
      id: z.string(),
      slug: z.string(),
      name: z.string(),
      price: anyObject.describe('The Prompt 6 PriceBreakdown, verbatim'),
      pricingBasis: z.string(),
      options: anyObject,
      gallery: z.array(anyObject),
      specs: z.array(anyObject),
      related: z.array(productCardSchema),
      frequentlyBoughtTogether: z.array(productCardSchema),
      relationGroups: z
        .array(z.object({ type: z.string(), items: z.array(productCardSchema) }))
        .describe('Curated relations grouped by type; only products a shopper can open'),
      jsonLd: z.array(anyObject),
    })
    .passthrough(),
);

const searchResponseSchema = registry.register(
  'SearchResponse',
  z.object({
    query: z.string(),
    normalizedQuery: z.string(),
    expandedTerms: z.array(z.string()),
    queryLogId: z.string().nullable(),
    products: productListSchema,
    categories: z.array(anyObject),
    collections: z.array(anyObject),
    brands: z.array(anyObject),
    tookMs: z.number().int(),
  }),
);

const suggestionSchema = registry.register(
  'Suggestion',
  z.object({
    type: z.string(),
    label: z.string(),
    slug: z.string().nullable(),
    entityId: z.string().nullable(),
    imageUrl: z.string().nullable(),
    highlight: z.object({ start: z.number().int(), length: z.number().int() }).nullable(),
  }),
);

const resolveSchema = registry.register(
  'ResolveResult',
  z.object({
    type: z.enum(['PRODUCT', 'CATEGORY', 'COLLECTION', 'REDIRECT', 'NOT_FOUND']),
    path: z.string(),
    entity: anyObject.nullable(),
    redirectTo: z.string().nullable(),
    statusCode: z.number().int().nullable(),
  }),
);

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/catalog/products`,
  tags: ['Storefront'],
  summary: 'Product listing with facets',
  description:
    'Filters, sorts and facets in one call. Filtering and sorting always run against the DEFAULT ' +
    "customer group's indexed price; the price each card shows is resolved for the caller's own " +
    'group. `pricingBasis` says which was used. Supports offset and opaque-cursor pagination. ' +
    "A listing's `sort` names its direction (`PRICE_ASC`, `PRICE_DESC`, `NAME_ASC` ...), so it " +
    'takes no `order`; any other `sort` is 422 VALIDATION_ERROR with ' +
    '`details { field: "sort", allowed }`. `meta` is R5\'s, `totalPages` 0 for an empty listing.',
  request: { query: storefrontListQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(productListSchema), 'Products, facets and pagination meta'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/catalog/products/{slug}`,
  tags: ['Storefront'],
  summary: 'Full product detail page payload',
  description:
    'Product core, breadcrumbs, gallery, variants, the option-availability matrix, the resolved ' +
    'Prompt 6 price, specs, delivery estimate, related products and ready-to-inject JSON-LD.',
  request: { params: slugParamSchema, query: pdpQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(productDetailSchema), 'Product detail'),
    ...notFoundResponse,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/catalog/products/{slug}/options`,
  tags: ['Storefront'],
  summary: 'Option availability matrix',
  description: 'Every option value carries swatchMediaId and swatchImage (PublicImage | null).',
  request: { params: slugParamSchema, query: optionsQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(anyObject), 'Availability per option value'),
    ...notFoundResponse,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/catalog/products/{slug}/related`,
  tags: ['Storefront'],
  summary: 'Related products: one curated type with `type`, else all curated or the same category',
  description:
    'Without `type`: every curated relation except FREQUENTLY_BOUGHT, falling back to the ' +
    "primary category's best sellers when none is curated. With `type`: exactly that curated " +
    'group, in position order, and an empty list when there is none (never the fallback).',
  request: { params: slugParamSchema, query: relatedQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(z.array(productCardSchema)), 'Related products'),
    ...notFoundResponse,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${API_PREFIX}/catalog/products/batch`,
  tags: ['Storefront'],
  summary: 'Many products by slug or id (recently viewed, compare)',
  request: { body: jsonContent(productBatchSchema, 'Slugs or ids') },
  responses: {
    200: jsonContent(successBodySchema(z.array(productCardSchema)), 'Product cards'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/catalog/categories/{slug}/landing`,
  tags: ['Storefront'],
  summary: 'Category landing page: banner, children, facet defaults, featured products, SEO',
  description:
    '`category.bannerMedia` and `category.mobileBannerMedia` (DESKTOP, MOBILE, LARGE, XLARGE) and ' +
    'each child\u2019s `iconMediaId` and `iconMedia` (SMALL, MEDIUM) are PublicImages or null, ' +
    'next to the unchanged media ids.',
  request: { params: slugParamSchema, query: storefrontListQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(anyObject), 'Category landing payload'),
    ...notFoundResponse,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/catalog/collections`,
  tags: ['Storefront'],
  summary: 'Active collections',
  description:
    'Each collection: `image` (MEDIUM, LARGE), `banner` and `mobileBanner` (DESKTOP, MOBILE, ' +
    'LARGE) as PublicImages or null, next to the unchanged media ids. In the order the admin ' +
    'gave them unless `sort` (`name`, `position`, `createdAt`) says otherwise; one with no ' +
    'product to show is left out unless `includeEmpty=true`. ' +
    PAGED_LIST +
    ' The default `limit` is 100, so a caller that sends none keeps the whole list while it fits.',
  request: { query: collectionListQuerySchema },
  responses: {
    200: jsonContent(pagedBodySchema(anyObject), 'Collections (paged)'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/catalog/collections/{slug}`,
  tags: ['Storefront'],
  summary: 'One collection and its products',
  description: '`collection` has the same `image`, `banner` and `mobileBanner` as the list.',
  request: { params: slugParamSchema, query: storefrontListQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(anyObject), 'Collection with products'),
    ...notFoundResponse,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/catalog/filters`,
  tags: ['Storefront'],
  summary: 'Facet definitions and price bounds for a scope',
  request: { query: storefrontListQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(z.array(facetSchema)), 'Facets'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/catalog/new-arrivals`,
  tags: ['Storefront'],
  summary: 'Curated strip: new arrivals',
  request: { query: storefrontListQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(z.array(productCardSchema)), 'Products'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/catalog/best-sellers`,
  tags: ['Storefront'],
  summary: 'Curated strip: best sellers',
  request: { query: storefrontListQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(z.array(productCardSchema)), 'Products'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/catalog/deals`,
  tags: ['Storefront'],
  summary: 'Curated strip: products on sale',
  request: { query: storefrontListQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(z.array(productCardSchema)), 'Products'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/catalog/featured`,
  tags: ['Storefront'],
  summary: 'Curated strip: featured products',
  request: { query: storefrontListQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(z.array(productCardSchema)), 'Products'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/catalog/resolve`,
  tags: ['Storefront'],
  summary: 'What is at this path? Entity, 301 redirect or not found',
  description:
    'Serves the SlugRedirect rows Prompt 5 has been writing since the first rename. Chains are ' +
    'already flattened on write, so a lookup is one hop. Any `path` is answered: one outside the ' +
    'slug grammar (letters, digits, `-`, `_`, `/`; at most 300 characters) is `type: NOT_FOUND` ' +
    'without a lookup, never a 422 (A-153).',
  request: { query: resolvePathSchema },
  responses: {
    200: jsonContent(successBodySchema(resolveSchema), 'Resolution'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${API_PREFIX}/catalog/products/{slug}/view`,
  tags: ['Storefront'],
  summary: 'Record a product view (rate-limited, bot-filtered)',
  request: { params: slugParamSchema, body: jsonContent(viewBeaconSchema, 'Session id') },
  responses: {
    202: jsonContent(successBodySchema(z.object({ counted: z.boolean() })), 'Accepted'),
    ...notFoundResponse,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/search`,
  tags: ['Search'],
  summary: 'Search products, categories, collections and brands',
  description:
    'Relevance is weighted per field (title 10, sku 9, brand 6, category 5, attributes 4, ' +
    'keywords 4, body 2) with an exact-phrase bonus. Admin-managed synonyms expand the query.',
  request: { query: searchQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(searchResponseSchema), 'Grouped search results'),
    ...commonErrorResponses,
    422: jsonContent(errorBodySchema, 'Query shorter than SEARCH_MIN_QUERY_LENGTH'),
  },
});

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/search/suggest`,
  tags: ['Search'],
  summary: 'Autocomplete',
  request: { query: suggestQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(z.array(suggestionSchema)), 'Suggestions'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${API_PREFIX}/search/click`,
  tags: ['Search'],
  summary: 'Record which result was clicked (feeds CTR and the synonym workflow)',
  request: { body: jsonContent(searchClickSchema, 'Click') },
  responses: {
    202: jsonContent(successBodySchema(z.object({ recorded: z.boolean() })), 'Accepted'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/search/synonyms`,
  tags: ['Search'],
  summary: 'Admin: list search synonyms',
  security: [{ adminCookie: [] }],
  request: { query: listQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(z.array(synonymComponent)), 'Synonyms'),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/search/synonyms`,
  tags: ['Search'],
  summary: 'Admin: add a search synonym',
  description:
    'The term and its synonyms are stored lower-case, and search uses them from the next query. ' +
    'A term that already has synonyms is 409 with `details.field` `term`.',
  security: [{ adminCookie: [] }],
  request: { body: jsonContent(synonymCreateSchema, 'Synonym') },
  responses: {
    201: jsonContent(successBodySchema(synonymComponent), 'Created'),
    ...unauthorised,
    ...forbidden,
    409: jsonContent(errorBodySchema, 'The term already has synonyms'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'patch',
  path: `${ADMIN_PREFIX}/search/synonyms/{term}`,
  tags: ['Search'],
  summary: 'Admin: change a search synonym',
  security: [{ adminCookie: [] }],
  request: { params: synonymTermParamSchema, body: jsonContent(synonymUpdateSchema, 'Change') },
  responses: {
    200: jsonContent(successBodySchema(synonymComponent), 'Synonym'),
    ...unauthorised,
    ...forbidden,
    ...notFoundResponse,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'delete',
  path: `${ADMIN_PREFIX}/search/synonyms/{term}`,
  tags: ['Search'],
  summary: 'Admin: remove a search synonym',
  security: [{ adminCookie: [] }],
  request: { params: synonymTermParamSchema },
  responses: {
    200: jsonContent(successBodySchema(z.object({ deleted: z.literal(true) })), 'Removed'),
    ...unauthorised,
    ...forbidden,
    ...notFoundResponse,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/search/reindex`,
  tags: ['Search'],
  summary: 'Admin: queue a rebuild of the search index (202 at once; returns its job)',
  description:
    'A-132 (D12). Queues the rebuild for the job runner as an admin job of kind `search.reindex` ' +
    'and answers 202 at once with the reindex job, `status` PENDING; the work no longer runs in ' +
    'this request. Poll `GET /admin/search/jobs/{id}` - or `GET /admin/jobs/{id}`, the same id - ' +
    'every 2 s while it is PENDING or RUNNING. Asking again while the same rebuild is queued or ' +
    'running answers that job. The job carries the job form fields `kind`, `queuedAt`, ' +
    '`progress`, `result` and `error`. A-054: the index is never cleared - every current document ' +
    'is written over the one it replaces (`full=true`: even an unchanged one), then only the ' +
    'documents of what is no longer findable are removed, so search answers throughout and a ' +
    'rebuild cut short leaves the documents it had; a job whose worker died carries on from the ' +
    'last page it finished. `total` and `processed` count every entity type rebuilt (BC-71); ' +
    '`result` adds `deleted` and `entities` (the same counts per type). FAILED with ' +
    '`REINDEX_INCOMPLETE`: the entries it names could not be rebuilt and keep the ones they had.',
  security: [{ adminCookie: [] }],
  request: { query: reindexQuerySchema },
  responses: {
    202: jsonContent(successBodySchema(searchIndexJobComponent), 'Reindex job'),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/search/jobs`,
  tags: ['Search'],
  summary: 'Admin: the ten newest reindex jobs',
  description:
    'Newest first, rows from before the job form included (A-132): each with the job form fields ' +
    '`kind`, `queuedAt`, `progress`, `result` and `error`.',
  security: [{ adminCookie: [] }],
  responses: {
    200: jsonContent(successBodySchema(z.array(searchIndexJobComponent)), 'Jobs'),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/search/jobs/{id}`,
  tags: ['Search'],
  summary: 'Admin: reindex job progress',
  security: [{ adminCookie: [] }],
  request: { params: idParamSchema },
  responses: {
    200: jsonContent(successBodySchema(searchIndexJobComponent), 'Job'),
    ...unauthorised,
    ...forbidden,
    ...notFoundResponse,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/search/analytics`,
  tags: ['Search'],
  summary: 'Admin: top queries, zero-result queries, CTR and a 30-day trend',
  security: [{ adminCookie: [] }],
  request: { query: analyticsQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(anyObject), 'Analytics'),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/collections/{id}/evaluate`,
  tags: ['Storefront'],
  summary: 'Admin: materialise an AUTOMATIC collection',
  security: [{ adminCookie: [] }],
  request: { params: idParamSchema },
  responses: {
    200: jsonContent(successBodySchema(anyObject), 'Evaluation summary'),
    ...unauthorised,
    ...forbidden,
    ...notFoundResponse,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/collections/evaluate-all`,
  tags: ['Storefront'],
  summary: 'Admin: materialise every AUTOMATIC collection in the request (deprecated)',
  description:
    'Deprecated (A-132, lead decision D12): use `POST /api/v1/admin/jobs` with kind ' +
    '`collections.evaluate-all`, which runs in the job runner. This route keeps its status code ' +
    "and shape until the admin's final pass (Phase 8) removes it.",
  deprecated: true,
  security: [{ adminCookie: [] }],
  responses: {
    200: jsonContent(
      successBodySchema(z.array(anyObject)),
      'One evaluation summary per automatic collection',
    ),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/collections/rules/preview`,
  tags: ['Storefront'],
  summary: 'Admin: dry-run a collection rule tree',
  security: [{ adminCookie: [] }],
  request: { body: jsonContent(collectionRulePreviewSchema, 'Rules') },
  responses: {
    200: jsonContent(successBodySchema(anyObject), 'Matching count and a sample'),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/catalog/products/{id}/search-document`,
  tags: ['Search'],
  summary: 'Admin: inspect what was indexed for a product',
  security: [{ adminCookie: [] }],
  request: { params: idParamSchema },
  responses: {
    200: jsonContent(
      successBodySchema(searchDocumentInspectionComponent),
      'Stored and freshly rebuilt documents',
    ),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

/* --------------------------------------------------------- public routes */

storefrontRouter.get(
  '/catalog/products',
  optionalAuth('CUSTOMER'),
  validate({ query: storefrontListQuerySchema }),
  asyncHandler(storefrontController.listProducts),
);

storefrontRouter.get(
  '/catalog/filters',
  optionalAuth('CUSTOMER'),
  validate({ query: storefrontListQuerySchema }),
  asyncHandler(storefrontController.filters),
);

storefrontRouter.get(
  '/catalog/resolve',
  validate({ query: resolvePathSchema }),
  asyncHandler(storefrontController.resolve),
);

storefrontRouter.get(
  '/catalog/new-arrivals',
  optionalAuth('CUSTOMER'),
  validate({ query: storefrontListQuerySchema }),
  asyncHandler(storefrontController.curated('new-arrivals')),
);

storefrontRouter.get(
  '/catalog/best-sellers',
  optionalAuth('CUSTOMER'),
  validate({ query: storefrontListQuerySchema }),
  asyncHandler(storefrontController.curated('best-sellers')),
);

storefrontRouter.get(
  '/catalog/deals',
  optionalAuth('CUSTOMER'),
  validate({ query: storefrontListQuerySchema }),
  asyncHandler(storefrontController.curated('deals')),
);

storefrontRouter.get(
  '/catalog/featured',
  optionalAuth('CUSTOMER'),
  validate({ query: storefrontListQuerySchema }),
  asyncHandler(storefrontController.curated('featured')),
);

storefrontRouter.get(
  '/catalog/collections',
  optionalAuth('CUSTOMER'),
  validate({ query: collectionListQuerySchema }),
  asyncHandler(storefrontController.collections),
);

storefrontRouter.get(
  '/catalog/collections/:slug',
  optionalAuth('CUSTOMER'),
  validate({ params: slugParamSchema, query: storefrontListQuerySchema }),
  asyncHandler(storefrontController.collectionBySlug),
);

storefrontRouter.get(
  '/catalog/categories/:slug/landing',
  optionalAuth('CUSTOMER'),
  validate({ params: slugParamSchema, query: storefrontListQuerySchema }),
  asyncHandler(storefrontController.categoryLanding),
);

// Registered before `/catalog/products/:slug` so "batch" is never read as a slug.
storefrontRouter.post(
  '/catalog/products/batch',
  optionalAuth('CUSTOMER'),
  validate({ body: productBatchSchema }),
  asyncHandler(storefrontController.batch),
);

storefrontRouter.get(
  '/catalog/products/:slug/options',
  optionalAuth('CUSTOMER'),
  validate({ params: slugParamSchema, query: optionsQuerySchema }),
  asyncHandler(storefrontController.productOptions),
);

storefrontRouter.get(
  '/catalog/products/:slug/related',
  optionalAuth('CUSTOMER'),
  validate({ params: slugParamSchema, query: relatedQuerySchema }),
  asyncHandler(storefrontController.related),
);

storefrontRouter.post(
  '/catalog/products/:slug/view',
  optionalAuth('CUSTOMER'),
  // BC-5: one budget per shopper (customer, verified guest cart, else IP), not per carrier NAT.
  authRateLimit('product-view', { keyBy: 'principal' }),
  validate({ params: slugParamSchema, body: viewBeaconSchema }),
  asyncHandler(storefrontController.recordView),
);

storefrontRouter.get(
  '/catalog/products/:slug',
  optionalAuth('CUSTOMER'),
  validate({ params: slugParamSchema, query: pdpQuerySchema }),
  asyncHandler(storefrontController.productDetail),
);

storefrontRouter.get(
  '/search',
  optionalAuth('CUSTOMER'),
  validate({ query: searchQuerySchema }),
  asyncHandler(storefrontController.search),
);

storefrontRouter.get(
  '/search/suggest',
  validate({ query: suggestQuerySchema }),
  asyncHandler(storefrontController.suggest),
);

storefrontRouter.post(
  '/search/click',
  optionalAuth('CUSTOMER'),
  validate({ body: searchClickSchema }),
  asyncHandler(storefrontController.searchClick),
);

/* ---------------------------------------------------------- admin routes */

adminStorefrontRouter.get(
  '/search/synonyms',
  authenticate('ADMIN'),
  requirePermission('catalog.product.update'),
  validate({ query: listQuerySchema }),
  asyncHandler(adminSearchController.listSynonyms),
);

adminStorefrontRouter.post(
  '/search/synonyms',
  ...guard,
  requirePermission('catalog.product.update'),
  validate({ body: synonymCreateSchema }),
  asyncHandler(adminSearchController.createSynonym),
);

adminStorefrontRouter.patch(
  '/search/synonyms/:term',
  ...guard,
  requirePermission('catalog.product.update'),
  validate({ params: synonymTermParamSchema, body: synonymUpdateSchema }),
  asyncHandler(adminSearchController.updateSynonym),
);

adminStorefrontRouter.delete(
  '/search/synonyms/:term',
  ...guard,
  requirePermission('catalog.product.update'),
  validate({ params: synonymTermParamSchema }),
  asyncHandler(adminSearchController.deleteSynonym),
);

adminStorefrontRouter.post(
  '/search/reindex',
  ...guard,
  requirePermission('catalog.product.update'),
  validate({ query: reindexQuerySchema }),
  asyncHandler(adminSearchController.reindex),
);

adminStorefrontRouter.get(
  '/search/jobs',
  authenticate('ADMIN'),
  requirePermission('catalog.product.update'),
  asyncHandler(adminSearchController.jobs),
);

adminStorefrontRouter.get(
  '/search/jobs/:id',
  authenticate('ADMIN'),
  requirePermission('catalog.product.update'),
  validate({ params: idParamSchema }),
  asyncHandler(adminSearchController.job),
);

adminStorefrontRouter.get(
  '/search/analytics',
  authenticate('ADMIN'),
  requirePermission('catalog.product.update'),
  validate({ query: analyticsQuerySchema }),
  asyncHandler(adminSearchController.analytics),
);

// DEPRECATED (A-187, D12): `POST /admin/jobs` with kind `popularity.recompute` replaces it; it keeps
// its status code and shape until the admin's final pass (Phase 8). Beside a running recompute it
// answers 409 POPULARITY_RECOMPUTE_RUNNING.
adminStorefrontRouter.post(
  '/search/popularity/recompute',
  ...guard,
  requirePermission('catalog.product.update'),
  asyncHandler(adminSearchController.popularity),
);

adminStorefrontRouter.get(
  '/catalog/products/:id/search-document',
  authenticate('ADMIN'),
  requirePermission('catalog.product.read'),
  validate({ params: idParamSchema }),
  asyncHandler(adminSearchController.searchDocument),
);

adminStorefrontRouter.post(
  '/collections/rules/preview',
  ...guard,
  requirePermission('catalog.collection.update'),
  validate({ body: collectionRulePreviewSchema }),
  asyncHandler(adminCollectionRulesController.preview),
);

// DEPRECATED (A-132, D12): `POST /admin/jobs` with kind `collections.evaluate-all` replaces it; it
// keeps its status codes and shape until the admin's final pass (Phase 8).
adminStorefrontRouter.post(
  '/collections/evaluate-all',
  ...guard,
  requirePermission('catalog.collection.update'),
  asyncHandler(adminCollectionRulesController.evaluateAll),
);

adminStorefrontRouter.post(
  '/collections/:id/evaluate',
  ...guard,
  requirePermission('catalog.collection.update'),
  validate({ params: idParamSchema }),
  asyncHandler(adminCollectionRulesController.evaluate),
);

/* Registered in Phases 4-5 (F7, A-187) and struck from docs/openapi-debt.json. */
registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/search/popularity/recompute`,
  tags: ['Storefront'],
  summary: 'Admin: recompute the popularity scores now (deprecated: use the job form)',
  description:
    'Deprecated (A-187, lead decision D12): use `POST /api/v1/admin/jobs` with kind ' +
    '`popularity.recompute`, which runs in the job runner. This route runs the daily ' +
    '`popularity-recompute` job under that job\u2019s own lease and answers `{ updated }`; beside a ' +
    'recompute already running it answers 409 `POPULARITY_RECOMPUTE_RUNNING` ("Popularity scores ' +
    'are being recomputed right now. Try again in a few minutes.") instead of a second run. It ' +
    "keeps its status codes and shape until the admin's final pass (Phase 8) removes it.",
  deprecated: true,
  security: [{ adminCookie: [] }],
  responses: {
    200: jsonContent(
      successBodySchema(z.object({ updated: z.number().int() })),
      'The products rescored',
    ),
    ...unauthorised,
    ...forbidden,
    409: jsonContent(errorBodySchema, 'POPULARITY_RECOMPUTE_RUNNING: a recompute is running'),
    ...commonErrorResponses,
  },
});
