import { Router } from 'express';

import { API_PREFIX } from '@shared/constants';
import { resolvedCategoryAttributeDtoSchema } from '@shared/schemas/catalog';
import {
  adminAttributeListQuerySchema,
  attributeCreateSchema,
  attributeGroupCreateSchema,
  attributeGroupUpdateSchema,
  attributeUpdateSchema,
  attributeValueCreateSchema,
  attributeValueUpdateSchema,
  brandCreateSchema,
  brandListQuerySchema,
  brandUpdateSchema,
  bulkActionSchema,
  catalogSettingsUpdateSchema,
  categoryAttributeUpsertSchema,
  categoryBulkSchema,
  categoryCreateSchema,
  categoryDeleteQuerySchema,
  categoryListQuerySchema,
  categoryMoveSchema,
  categoryUpdateSchema,
  collectionCreateSchema,
  adminCollectionListQuerySchema,
  collectionProductsSchema,
  collectionReorderSchema,
  collectionUpdateSchema,
  exportQuerySchema,
  importEntityParamSchema,
  importJobListQuerySchema,
  inventoryAdjustSchema,
  inventoryBulkAdjustSchema,
  inventoryHistoryQuerySchema,
  lowStockQuerySchema,
  priceAdjustmentCreateSchema,
  priceAdjustmentListQuerySchema,
  priceAdjustmentUpdateSchema,
  productAttributeValuesSchema,
  productCategoriesSchema,
  productCreateSchema,
  productDuplicateSchema,
  productListQuerySchema,
  productPublishSchema,
  productRelationsSchema,
  productUpdateSchema,
  reorderSchema,
  taxClassCreateSchema,
  taxClassUpdateSchema,
  variantCreateSchema,
  variantListQuerySchema,
  variantMatrixSchema,
  variantUpdateSchema,
} from '@shared/schemas/catalogAdmin';
import { idParamSchema, largePageListQuerySchema, listQuerySchema } from '@shared/schemas/common';

import {
  adminAttributeController,
  adminBrandController,
  adminCatalogSettingsController,
  adminCategoryController,
  adminCollectionController,
  adminImportExportController,
  adminInventoryController,
  adminPriceAdjustmentController,
  adminProductController,
  adminTaxClassController,
  adminVariantController,
} from '../controllers/catalogAdmin.controller';
import {
  commonErrorResponses,
  errorBodySchema,
  IST_DATE_FILTERS,
  jsonContent,
  PAGED_LIST,
  pagedBodySchema,
  registry,
  successBodySchema,
  z,
} from '../docs/registry';
import {
  asyncHandler,
  authRateLimit,
  authenticate,
  idempotency,
  requirePermission,
  validate,
} from '../middleware';
import { uploadMiddleware } from '../middleware/upload';
import { csrfProtection } from '../modules/auth/csrf.service';

const ADMIN_PREFIX = `${API_PREFIX}/admin`;
const guard = [authenticate('ADMIN'), csrfProtection('ADMIN')];

const unauthorised = { 401: jsonContent(errorBodySchema, 'Not authenticated') };
const forbidden = { 403: jsonContent(errorBodySchema, 'Missing permission or CSRF token') };
const notFound = { 404: jsonContent(errorBodySchema, 'No such record') };
const stale = { 409: jsonContent(errorBodySchema, 'Version conflict or in-use guard') };

const path = (suffix: string): string => `${ADMIN_PREFIX}${suffix}`;

export const adminCatalogRouter: Router = Router();

/* ----------------------------------------------------------- OpenAPI docs */

const adminCategorySchema = registry.register(
  'AdminCategory',
  z.object({
    id: z.string(),
    name: z.string(),
    slug: z.string(),
    parentId: z.string().nullable(),
    path: z.string(),
    depth: z.number().int(),
    position: z.number().int(),
    kind: z.string(),
    isActive: z.boolean(),
    childCount: z.number().int(),
    productCountCache: z
      .number()
      .int()
      .describe('The live products linked to this category itself, its subcategories not counted'),
    listingCount: z
      .number()
      .int()
      .describe(
        'UX-54: the distinct live products its storefront listing shows, live subcategories ' +
          'included (the tree node listingCount); recomputed by the writes that move it and by ' +
          'the listing reconciler, never per request',
      ),
    version: z.number().int(),
  }),
);

const bulkResultSchema = registry.register(
  'BulkActionResult',
  z.object({
    action: z.string(),
    requested: z.number().int(),
    succeeded: z.number().int(),
    failed: z.number().int(),
    results: z.array(
      z.object({
        id: z.string(),
        ok: z.boolean(),
        code: z.string().nullable(),
        message: z.string().nullable(),
      }),
    ),
  }),
);

const matrixPreviewSchema = registry.register(
  'VariantMatrixPreview',
  z.object({
    productId: z.string(),
    total: z.number().int(),
    newCount: z.number().int(),
    existingCount: z.number().int(),
    orphanedVariantIds: z.array(z.string()),
    combinations: z.array(z.record(z.any())),
  }),
);

const importJobSchema = registry.register(
  'ImportJob',
  z.object({
    id: z.string(),
    entity: z.string(),
    status: z.string(),
    fileName: z.string(),
    dryRun: z.boolean(),
    totalRows: z.number().int(),
    successRows: z.number().int(),
    errorRows: z.number().int(),
    errors: z.array(
      z.object({
        row: z
          .number()
          .int()
          .describe(
            'The CSV line (the header is line 1); 0 for the file as a whole, such as an import the server stopped part-way (A-114)',
          ),
        column: z.string().nullable(),
        message: z.string(),
      }),
    ),
  }),
);

registry.registerPath({
  method: 'get',
  path: path('/catalog/categories/tree'),
  tags: ['Admin catalog'],
  summary: 'The whole category tree, inactive rows included',
  responses: {
    200: jsonContent(successBodySchema(z.array(adminCategorySchema)), 'Category tree'),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: path('/catalog/categories'),
  tags: ['Admin catalog'],
  summary: 'List categories (paginated, filterable)',
  description:
    'Flat and paginated; `includeDeleted=true` adds soft-deleted rows. Use /tree for the hierarchy.',
  request: { query: categoryListQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(z.array(adminCategorySchema)), 'Categories (paginated)'),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: path('/catalog/categories'),
  tags: ['Admin catalog'],
  summary: 'Create a category',
  request: { body: { content: { 'application/json': { schema: categoryCreateSchema } } } },
  responses: {
    201: jsonContent(successBodySchema(adminCategorySchema), 'Created'),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'patch',
  path: path('/catalog/categories/{id}'),
  tags: ['Admin catalog'],
  summary: 'Update a category (optimistic locking via `version`)',
  request: {
    params: idParamSchema,
    body: { content: { 'application/json': { schema: categoryUpdateSchema } } },
  },
  responses: {
    200: jsonContent(successBodySchema(adminCategorySchema), 'Updated'),
    ...unauthorised,
    ...forbidden,
    ...notFound,
    ...stale,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: path('/catalog/categories/{id}/move'),
  tags: ['Admin catalog'],
  summary: 'Move a category under another (or to the root), with its whole subtree',
  description:
    "A-278: under the category tree's guard, so moves, slug changes and new nodes run one at a " +
    'time and each checks the tree as the last one left it. A parent that is the category itself ' +
    'or one of its descendants is 409 CATEGORY_CYCLE (of two opposite moves at once, the second); ' +
    'past the depth cap, 422 on `parentId`; a stale `version`, 409 STALE_RESOURCE.',
  request: {
    params: idParamSchema,
    body: { content: { 'application/json': { schema: categoryMoveSchema } } },
  },
  responses: {
    200: jsonContent(successBodySchema(adminCategorySchema), 'Moved'),
    ...unauthorised,
    ...forbidden,
    ...notFound,
    ...commonErrorResponses,
    409: jsonContent(
      errorBodySchema,
      'CATEGORY_CYCLE, CONFLICT (its own parent) or STALE_RESOURCE',
    ),
    422: jsonContent(errorBodySchema, 'Past the depth cap, on parentId'),
  },
});

registry.registerPath({
  method: 'delete',
  path: path('/catalog/categories/{id}'),
  tags: ['Admin catalog'],
  summary: 'Delete a category using a strategy (BLOCK, SOFT, REASSIGN_CHILDREN, CASCADE_SOFT)',
  request: { params: idParamSchema, query: categoryDeleteQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(z.object({ deleted: z.number().int() })), 'Deleted'),
    ...unauthorised,
    ...forbidden,
    ...notFound,
    ...stale,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: path('/catalog/products'),
  tags: ['Admin catalog'],
  summary: 'Search products with the full admin filter set',
  description: `\`createdFrom\`, \`createdTo\` and \`updatedSince\` are date filters. ${IST_DATE_FILTERS}`,
  request: { query: productListQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(z.array(z.record(z.any()))), 'Paginated products'),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

const categoryProductSchema = registry.register(
  'AdminCategoryProduct',
  z.object({
    productId: z.string(),
    sku: z.string(),
    name: z.string(),
    slug: z.string(),
    status: z.string(),
    visibility: z.string(),
    publication: z.enum(['DRAFT', 'SCHEDULED', 'LIVE', 'ARCHIVED']),
    isPrimary: z.boolean(),
    position: z.number().int(),
  }),
);

registry.registerPath({
  method: 'get',
  path: path('/catalog/categories/{id}/products'),
  tags: ['Admin catalog'],
  summary: "A category's own products in curated order (what CURATED sort shows)",
  request: { params: idParamSchema, query: listQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(z.array(categoryProductSchema)), 'Paginated links'),
    ...unauthorised,
    ...forbidden,
    ...notFound,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: path('/catalog/categories/{id}/products/reorder'),
  tags: ['Admin catalog'],
  summary: "Set products' positions inside one category's curated order",
  request: {
    params: idParamSchema,
    body: { content: { 'application/json': { schema: reorderSchema } } },
  },
  responses: {
    200: jsonContent(
      successBodySchema(z.object({ reordered: z.number().int() })),
      'Positions written',
    ),
    ...unauthorised,
    ...forbidden,
    ...notFound,
    ...commonErrorResponses,
    422: jsonContent(errorBodySchema, 'A product that is not linked to the category, or repeated'),
  },
});

registry.registerPath({
  method: 'post',
  path: path('/catalog/collections/{id}/restore'),
  tags: ['Admin catalog'],
  summary: 'Restore a soft-deleted collection (AUTOMATIC ones are re-evaluated)',
  request: { params: idParamSchema },
  responses: {
    200: jsonContent(successBodySchema(z.record(z.any())), 'Restored'),
    ...unauthorised,
    ...forbidden,
    ...notFound,
    ...commonErrorResponses,
  },
});

const collectionProductSchema = registry.register(
  'AdminCollectionProduct',
  z.object({
    productId: z.string(),
    sku: z.string(),
    name: z.string(),
    slug: z.string(),
    status: z.string(),
    visibility: z.string(),
    publication: z.enum(['DRAFT', 'SCHEDULED', 'LIVE', 'ARCHIVED']),
    position: z.number().int(),
  }),
);

registry.registerPath({
  method: 'get',
  path: path('/catalog/collections/{id}/products'),
  tags: ['Admin catalog'],
  summary: "A collection's products in its own order (what the storefront shows)",
  description:
    'A-059: position order (then id), paginated; MANUAL and AUTOMATIC alike. Build the editor ' +
    'list from this, not from the product list.',
  request: { params: idParamSchema, query: listQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(z.array(collectionProductSchema)), 'Paginated members'),
    ...unauthorised,
    ...forbidden,
    ...notFound,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'put',
  path: path('/catalog/collections/{id}/products'),
  tags: ['Admin catalog'],
  summary: "Set a MANUAL collection's members (who is in, never the order)",
  description:
    'A-059: a product already in the collection keeps its position, a new one is appended after ' +
    'the last retained one in the order given, and one not listed leaves. Change the order with ' +
    '`POST …/products/reorder`. A product listed twice is 422; an AUTOMATIC collection is 409 ' +
    'COLLECTION_NOT_MANUAL. BC-48: send the collection `version` you read; a change made since ' +
    'answers 409 STALE_RESOURCE and writes nothing, and a save that sends it moves the version ' +
    '(the answer carries it). Optional until the admin final pass (Phase 8).',
  request: {
    params: idParamSchema,
    body: { content: { 'application/json': { schema: collectionProductsSchema } } },
  },
  responses: {
    200: jsonContent(
      successBodySchema(
        z.object({
          products: z.number().int(),
          version: z.number().int().describe('BC-48: the collection version after the change'),
        }),
      ),
      'How many products the collection now has',
    ),
    ...unauthorised,
    ...forbidden,
    ...notFound,
    ...commonErrorResponses,
    409: jsonContent(errorBodySchema, 'COLLECTION_NOT_MANUAL, STALE_RESOURCE'),
  },
});

registry.registerPath({
  method: 'post',
  path: path('/catalog/collections/{id}/products/reorder'),
  tags: ['Admin catalog'],
  summary: "Set members' positions inside a collection's order",
  description:
    'BC-48: send the collection `version` you read; a change made since answers 409 ' +
    'STALE_RESOURCE and moves nothing, and a reorder that sends it moves the version (the answer ' +
    'carries it). Optional until the admin final pass (Phase 8).',
  request: {
    params: idParamSchema,
    body: { content: { 'application/json': { schema: collectionReorderSchema } } },
  },
  responses: {
    200: jsonContent(
      successBodySchema(
        z.object({
          reordered: z.number().int(),
          version: z.number().int().describe('BC-48: the collection version after the change'),
        }),
      ),
      'Positions written',
    ),
    ...unauthorised,
    ...forbidden,
    ...notFound,
    ...commonErrorResponses,
    409: jsonContent(errorBodySchema, 'STALE_RESOURCE'),
  },
});

registry.registerPath({
  method: 'post',
  path: path('/catalog/products/{id}/publish'),
  tags: ['Admin catalog'],
  summary:
    'Publish a product now, or schedule it with a future `publishAt`; 422 lists every blocker',
  request: {
    params: idParamSchema,
    body: { content: { 'application/json': { schema: productPublishSchema } } },
  },
  responses: {
    200: jsonContent(successBodySchema(z.record(z.any())), 'Published'),
    ...unauthorised,
    ...forbidden,
    ...notFound,
    ...commonErrorResponses,
    409: jsonContent(errorBodySchema, 'PRODUCT_DELETED: the product is in the trash (A-098)'),
    422: jsonContent(errorBodySchema, 'PRODUCT_NOT_PUBLISHABLE with an itemised blocker list'),
  },
});

registry.registerPath({
  method: 'post',
  path: path('/catalog/products'),
  tags: ['Admin catalog'],
  summary: 'Create a product (DRAFT)',
  description:
    'A-099: the product, its category links (`primaryCategoryId`, `categoryIds`), its ' +
    'completeness and its announcement are one transaction: a failure leaves no product, so a ' +
    'retry makes exactly one. An `Idempotency-Key` makes a retry safe. A SKU in use is 409 ' +
    'CONFLICT on `sku`; a slug a redirect holds for another product is 409 ' +
    'SLUG_REDIRECT_CONFLICT on `slug`.',
  request: { body: { content: { 'application/json': { schema: productCreateSchema } } } },
  responses: {
    201: jsonContent(successBodySchema(z.record(z.any())), 'The product'),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
    409: jsonContent(errorBodySchema, 'CONFLICT (sku) or SLUG_REDIRECT_CONFLICT (slug)'),
    422: jsonContent(errorBodySchema, 'An unknown or service category, or an invalid field'),
  },
});

registry.registerPath({
  method: 'put',
  path: path('/catalog/products/{id}/categories'),
  tags: ['Admin catalog'],
  summary: 'Replace a product\'s categories: exactly one primary, the "All X" buckets added',
  description:
    'A-099: the links, the completeness they move and the announcement are one transaction under ' +
    "the links' guard and the product's lock, READ COMMITTED: writes on different products queue " +
    'instead of deadlocking, and a failure changes nothing. A category the product already had ' +
    "keeps its place in that category's curated order; a new one appends it.",
  request: {
    params: idParamSchema,
    body: { content: { 'application/json': { schema: productCategoriesSchema } } },
  },
  responses: {
    200: jsonContent(successBodySchema(z.record(z.any())), 'The product with its categories'),
    ...unauthorised,
    ...forbidden,
    ...notFound,
    ...commonErrorResponses,
    422: jsonContent(
      errorBodySchema,
      'An unknown category or CATEGORY_NOT_PURCHASABLE (a service category), on its request key',
    ),
  },
});

registry.registerPath({
  method: 'post',
  path: path('/catalog/products/{id}/duplicate'),
  tags: ['Admin catalog'],
  summary: 'Copy a product as a new DRAFT: configuration, never stock, sales or publish history',
  description:
    'A-099: the whole copy, its completeness and its announcement are one transaction, so a ' +
    'failure leaves no half-copied draft and a retry makes exactly one copy. A `slug` (or the one ' +
    'made from `name`) that a redirect still holds for another product is 409 ' +
    'SLUG_REDIRECT_CONFLICT on `slug`, as a create answers it.',
  request: {
    params: idParamSchema,
    body: { content: { 'application/json': { schema: productDuplicateSchema } } },
  },
  responses: {
    201: jsonContent(successBodySchema(z.record(z.any())), 'The copy'),
    ...unauthorised,
    ...forbidden,
    ...notFound,
    ...commonErrorResponses,
    409: jsonContent(errorBodySchema, 'SLUG_REDIRECT_CONFLICT (slug)'),
  },
});

registry.registerPath({
  method: 'put',
  path: path('/catalog/products/{id}/relations'),
  tags: ['Admin catalog'],
  summary:
    "Replace a product's curated relations (RELATED, SIMILAR, ALTERNATIVE, REPLACEMENT, " +
    'COMPLEMENTARY, FREQUENTLY_BOUGHT, ...), ordered by `position`; SIMILAR is mirrored',
  description:
    'F4 (A-170): send the product `version` you read; a change made since (to the product or its ' +
    'relations) answers 409 STALE_RESOURCE and writes nothing, and a save that sends it moves the ' +
    'version by one. Optional until the admin final pass (Phase 8). Saves queue behind one ' +
    'another (A-099): two at once, even of products made SIMILAR to each other, never deadlock.',
  request: {
    params: idParamSchema,
    body: { content: { 'application/json': { schema: productRelationsSchema } } },
  },
  responses: {
    200: jsonContent(successBodySchema(z.record(z.any())), 'The product with its relations'),
    ...unauthorised,
    ...forbidden,
    ...notFound,
    ...commonErrorResponses,
    409: jsonContent(errorBodySchema, 'STALE_RESOURCE'),
    422: jsonContent(
      errorBodySchema,
      'A self-relation, the same product twice under one type, or an unknown/deleted product',
    ),
  },
});

registry.registerPath({
  method: 'post',
  path: path('/catalog/products/{id}/variants/matrix/preview'),
  tags: ['Admin catalog'],
  summary: 'Preview the variant matrix without writing anything',
  request: {
    params: idParamSchema,
    body: { content: { 'application/json': { schema: variantMatrixSchema } } },
  },
  responses: {
    200: jsonContent(successBodySchema(matrixPreviewSchema), 'Preview'),
    ...unauthorised,
    ...forbidden,
    ...notFound,
    ...commonErrorResponses,
    422: jsonContent(
      errorBodySchema,
      'VARIANT_MATRIX_TOO_LARGE or a non variant-defining attribute',
    ),
  },
});

registry.registerPath({
  method: 'post',
  path: path('/catalog/products/{id}/variants'),
  tags: ['Admin catalog'],
  summary: 'Create a variant; its option combination must be unused on the product',
  request: {
    params: idParamSchema,
    body: { content: { 'application/json': { schema: variantCreateSchema } } },
  },
  responses: {
    201: jsonContent(successBodySchema(z.record(z.any())), 'Created'),
    ...unauthorised,
    ...forbidden,
    ...notFound,
    ...commonErrorResponses,
    409: jsonContent(
      errorBodySchema,
      'VARIANT_COMBINATION_EXISTS, WRITE_CONFLICT (retry), or DEFAULT_VARIANT_INACTIVE (A-100: ' +
        'isDefault with isActive false; details { sku, field: "isDefault" })',
    ),
    422: jsonContent(errorBodySchema, 'A value that does not belong to its attribute'),
  },
});

const variantParams = idParamSchema.extend({ variantId: idParamSchema.shape.id });

registry.registerPath({
  method: 'get',
  path: path('/catalog/attribute-groups'),
  tags: ['Admin catalog'],
  summary: 'The attribute groups, paged',
  description:
    'Requires `catalog.attribute.read`. By position, then name, unless `sort` (`code`, `name`, ' +
    '`position`, `createdAt`, `updatedAt`) says otherwise. ' +
    PAGED_LIST +
    ' The default `limit` is 100, so a caller that sends none keeps every group while there are ' +
    'at most 100 (A-115).',
  request: { query: largePageListQuerySchema },
  responses: {
    200: jsonContent(pagedBodySchema(z.record(z.any())), 'Attribute groups (paged)'),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: path('/catalog/products/{id}/variants'),
  tags: ['Admin catalog'],
  summary: "A product's variants, paged",
  description:
    'Requires `catalog.variant.read`. By position, then SKU, unless `sort` says otherwise (`sku`, ' +
    '`name`, `position`, `pricePaise`, `stockQty`, `createdAt`, `updatedAt`); `includeInactive` ' +
    '(default true) keeps the switched-off ones. ' +
    PAGED_LIST +
    ' The default `limit` is 100, so a caller that sends none keeps every variant while there ' +
    'are at most 100 (A-115).',
  request: { params: idParamSchema, query: variantListQuerySchema },
  responses: {
    200: jsonContent(pagedBodySchema(z.record(z.any())), 'Variants (paged)'),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'patch',
  path: path('/catalog/products/{id}/variants/{variantId}'),
  tags: ['Admin catalog'],
  summary: 'Update a variant (optimistic locking via `version`)',
  request: {
    params: variantParams,
    body: { content: { 'application/json': { schema: variantUpdateSchema } } },
  },
  responses: {
    200: jsonContent(successBodySchema(z.record(z.any())), 'Updated'),
    ...unauthorised,
    ...forbidden,
    ...notFound,
    ...commonErrorResponses,
    409: jsonContent(
      errorBodySchema,
      'STALE_RESOURCE, VARIANT_COMBINATION_EXISTS, WRITE_CONFLICT (retry); A-100: ' +
        'DEFAULT_VARIANT_REQUIRED (switching off or unticking the only variant on sale), ' +
        'DEFAULT_VARIANT_INACTIVE (isDefault on a switched-off variant)',
    ),
    422: jsonContent(errorBodySchema, 'A value that does not belong to its attribute'),
  },
});

registry.registerPath({
  method: 'delete',
  path: path('/catalog/products/{id}/variants/{variantId}'),
  tags: ['Admin catalog'],
  summary: 'Delete a variant (soft)',
  description:
    'A-100: deleting the default hands it to the first other variant on sale by position, in ' +
    'the same transaction; with none left the delete is refused (409 DEFAULT_VARIANT_REQUIRED, ' +
    'details { productId, variantId, sku }). A variant with reserved stock is 409 VARIANT_RESERVED.',
  request: { params: variantParams },
  responses: {
    200: jsonContent(successBodySchema(z.object({ deleted: z.boolean() })), 'Deleted'),
    ...unauthorised,
    ...forbidden,
    ...notFound,
    ...commonErrorResponses,
    409: jsonContent(errorBodySchema, 'DEFAULT_VARIANT_REQUIRED, VARIANT_RESERVED'),
  },
});

registry.registerPath({
  method: 'post',
  path: path('/catalog/products/{id}/variants/{variantId}/set-default'),
  tags: ['Admin catalog'],
  summary: 'Make this the single default variant of its product',
  request: { params: variantParams },
  responses: {
    200: jsonContent(successBodySchema(z.record(z.any())), 'The new default'),
    ...unauthorised,
    ...forbidden,
    ...notFound,
    ...commonErrorResponses,
    409: jsonContent(
      errorBodySchema,
      'DEFAULT_VARIANT_INACTIVE (A-100: switch the variant on first) or WRITE_CONFLICT (retry)',
    ),
  },
});

registry.registerPath({
  method: 'post',
  path: path('/catalog/variants/{id}/inventory/adjust'),
  tags: ['Admin catalog'],
  summary: 'Move stock through the ledger (idempotent with an Idempotency-Key header)',
  request: {
    params: idParamSchema,
    body: { content: { 'application/json': { schema: inventoryAdjustSchema } } },
  },
  responses: {
    200: jsonContent(successBodySchema(z.record(z.any())), 'New snapshot plus the ledger entry'),
    409: jsonContent(
      errorBodySchema,
      'INVENTORY_CONFLICT, INSUFFICIENT_STOCK or STOCK_BELOW_RESERVED',
    ),
    ...unauthorised,
    ...forbidden,
    ...notFound,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: path('/catalog/bulk'),
  tags: ['Admin catalog'],
  summary: 'Apply one action to many ids, reporting per-id results',
  request: { body: { content: { 'application/json': { schema: bulkActionSchema } } } },
  responses: {
    200: jsonContent(successBodySchema(bulkResultSchema), 'Per-id results'),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: path('/catalog/import/{entity}'),
  tags: ['Admin catalog'],
  summary:
    'Upload a CSV (dry run by default); inventory and price rules need their own permissions',
  responses: {
    201: jsonContent(successBodySchema(importJobSchema), 'Import job with the validation report'),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: path('/catalog/import/jobs/{id}/commit'),
  tags: ['Admin catalog'],
  summary: 'Commit a validated import in the request, re-attaching its CSV (deprecated)',
  description:
    'Deprecated (A-132, lead decision D12): use `POST /api/v1/admin/jobs` with kind ' +
    '`catalog.import.commit` and `options.importJobId`, which commits the file kept by the dry ' +
    "run in the job runner. This route keeps its status codes and shape until the admin's final " +
    'pass (Phase 8) removes it. Multipart: the same CSV in `files`; `Idempotency-Key` honoured.',
  deprecated: true,
  request: { params: idParamSchema },
  responses: {
    200: jsonContent(successBodySchema(importJobSchema), 'The import job after its commit'),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: path('/catalog/export/{entity}'),
  tags: ['Admin catalog'],
  summary: 'Stream a CSV export (formula-injection safe)',
  description:
    'Read EXPORT_BATCH_ROWS rows at a time, at most `limit` and never more than EXPORT_MAX_ROWS. ' +
    'Needs `catalog.product.export` and the code that reads the entity (`catalog.product.read`, ' +
    '`catalog.variant.read`, `catalog.category.read`, `catalog.attribute.read`, ' +
    '`pricing.adjustment.read` or `catalog.inventory.read`; the Part H sweep, class 5): without ' +
    'it, 403 FORBIDDEN with `details { entity, required, missing }` and nothing is sent. ' +
    'A-319: an export that would carry more than EXPORT_MAX_ROWS rows (no `limit`, or one above ' +
    'the cap) is refused before anything is sent: 422 EXPORT_TOO_LARGE with `details { cap, ' +
    'matched }`, counted with the export\u2019s own filters - narrow them and export again. ' +
    'A-150: the first batch is read before the download starts, so a failure before it is an ' +
    'error answer (503 SERVICE_UNAVAILABLE with Retry-After, else 500), never a header-only ' +
    'file; a failure after it cuts the connection, so the download is visibly incomplete.',
  request: { query: exportQuerySchema },
  responses: {
    200: { description: 'text/csv', content: { 'text/csv': { schema: { type: 'string' } } } },
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
    422: jsonContent(errorBodySchema, 'VALIDATION_ERROR, or EXPORT_TOO_LARGE { cap, matched }'),
    503: jsonContent(errorBodySchema, 'SERVICE_UNAVAILABLE (Retry-After): nothing was sent'),
  },
});

/* ---------------------------------------------------------------- routes */

/* storefront catalog settings (page sizes, out-of-stock policy, new arrivals, badges) */
const catalogSettingsSchema = registry.register(
  'AdminCatalogSettings',
  z.object({
    defaultPageSize: z.number().int(),
    maxPageSize: z.number().int(),
    showOutOfStock: z.boolean(),
    newArrivalDays: z.number().int(),
    badges: z.record(z.object({ label: z.string(), color: z.string().nullable() })),
  }),
);

registry.registerPath({
  method: 'get',
  path: path('/catalog/settings'),
  tags: ['Admin catalog'],
  summary: 'The storefront catalog settings: page sizes, out-of-stock policy, new arrivals, badges',
  responses: {
    200: jsonContent(successBodySchema(catalogSettingsSchema), 'Settings as stored'),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'put',
  path: path('/catalog/settings'),
  tags: ['Admin catalog'],
  summary: 'Change catalog settings; badges merge per code and `null` switches one off',
  request: { body: { content: { 'application/json': { schema: catalogSettingsUpdateSchema } } } },
  responses: {
    200: jsonContent(successBodySchema(catalogSettingsSchema), 'Settings after the change'),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

adminCatalogRouter.get(
  '/catalog/settings',
  authenticate('ADMIN'),
  requirePermission('catalog.product.read'),
  asyncHandler(adminCatalogSettingsController.get),
);

adminCatalogRouter.put(
  '/catalog/settings',
  ...guard,
  requirePermission('catalog.product.update'),
  validate({ body: catalogSettingsUpdateSchema }),
  asyncHandler(adminCatalogSettingsController.update),
);

/* categories */
adminCatalogRouter.get(
  '/catalog/categories/tree',
  authenticate('ADMIN'),
  requirePermission('catalog.category.read'),
  asyncHandler(adminCategoryController.tree),
);

adminCatalogRouter.get(
  '/catalog/categories',
  authenticate('ADMIN'),
  requirePermission('catalog.category.read'),
  validate({ query: categoryListQuerySchema }),
  asyncHandler(adminCategoryController.list),
);

adminCatalogRouter.post(
  '/catalog/categories/reorder',
  ...guard,
  requirePermission('catalog.category.reorder'),
  validate({ body: reorderSchema }),
  asyncHandler(adminCategoryController.reorder),
);

adminCatalogRouter.post(
  '/catalog/categories/bulk',
  ...guard,
  requirePermission('catalog.category.update'),
  authRateLimit('catalog-bulk'),
  validate({ body: categoryBulkSchema }),
  asyncHandler(adminCategoryController.bulk),
);

adminCatalogRouter.get(
  '/catalog/categories/:id',
  authenticate('ADMIN'),
  requirePermission('catalog.category.read'),
  validate({ params: idParamSchema }),
  asyncHandler(adminCategoryController.get),
);

adminCatalogRouter.get(
  '/catalog/categories/:id/delete-impact',
  authenticate('ADMIN'),
  requirePermission('catalog.category.delete'),
  validate({ params: idParamSchema, query: categoryDeleteQuerySchema }),
  asyncHandler(adminCategoryController.deleteImpact),
);

adminCatalogRouter.get(
  '/catalog/categories/:id/redirects',
  authenticate('ADMIN'),
  requirePermission('catalog.category.read'),
  validate({ params: idParamSchema }),
  asyncHandler(adminCategoryController.redirects),
);

adminCatalogRouter.post(
  '/catalog/categories',
  ...guard,
  requirePermission('catalog.category.create'),
  idempotency('category-create'),
  validate({ body: categoryCreateSchema }),
  asyncHandler(adminCategoryController.create),
);

adminCatalogRouter.patch(
  '/catalog/categories/:id',
  ...guard,
  requirePermission('catalog.category.update'),
  validate({ params: idParamSchema, body: categoryUpdateSchema }),
  asyncHandler(adminCategoryController.update),
);

adminCatalogRouter.post(
  '/catalog/categories/:id/move',
  ...guard,
  requirePermission('catalog.category.reorder'),
  validate({ params: idParamSchema, body: categoryMoveSchema }),
  asyncHandler(adminCategoryController.move),
);

adminCatalogRouter.delete(
  '/catalog/categories/:id',
  ...guard,
  requirePermission('catalog.category.delete'),
  authRateLimit('catalog-destructive'),
  validate({ params: idParamSchema, query: categoryDeleteQuerySchema }),
  asyncHandler(adminCategoryController.remove),
);

adminCatalogRouter.post(
  '/catalog/categories/:id/restore',
  ...guard,
  requirePermission('catalog.category.update'),
  validate({ params: idParamSchema }),
  asyncHandler(adminCategoryController.restore),
);

/* a category's own products, in curated order */
adminCatalogRouter.get(
  '/catalog/categories/:id/products',
  authenticate('ADMIN'),
  requirePermission('catalog.category.read'),
  validate({ params: idParamSchema, query: listQuerySchema }),
  asyncHandler(adminCategoryController.products),
);

adminCatalogRouter.post(
  '/catalog/categories/:id/products/reorder',
  ...guard,
  requirePermission('catalog.category.reorder'),
  validate({ params: idParamSchema, body: reorderSchema }),
  asyncHandler(adminCategoryController.reorderProducts),
);

/* category ↔ attribute mapping */
registry.registerPath({
  method: 'get',
  path: path('/catalog/categories/{id}/attributes/resolved'),
  tags: ['Admin catalog'],
  summary: 'Every attribute a product in this category may carry, inherited ones included',
  description:
    "The category's own links plus its ancestors' (the closest one wins), with `inheritedFrom`. " +
    'A product whose primary category this is may hold specifications for exactly these attributes: ' +
    'adding any other is a 422 `INVALID_CATEGORY_ATTRIBUTES` (specifications it already holds stay ' +
    'editable), and publishing checks the same set.',
  request: { params: idParamSchema },
  responses: {
    200: jsonContent(
      successBodySchema(z.array(resolvedCategoryAttributeDtoSchema)),
      'Resolved attributes',
    ),
    ...unauthorised,
    ...forbidden,
    ...notFound,
    ...commonErrorResponses,
  },
});

adminCatalogRouter.get(
  '/catalog/categories/:id/attributes/resolved',
  authenticate('ADMIN'),
  requirePermission('catalog.attribute.read'),
  validate({ params: idParamSchema }),
  asyncHandler(adminAttributeController.resolvedForCategory),
);

adminCatalogRouter.get(
  '/catalog/categories/:id/attributes',
  authenticate('ADMIN'),
  requirePermission('catalog.attribute.read'),
  validate({ params: idParamSchema }),
  asyncHandler(adminAttributeController.listForCategory),
);

adminCatalogRouter.post(
  '/catalog/categories/:id/attributes',
  ...guard,
  requirePermission('catalog.attribute.update'),
  validate({ params: idParamSchema, body: categoryAttributeUpsertSchema }),
  asyncHandler(adminAttributeController.attachToCategory),
);

adminCatalogRouter.delete(
  '/catalog/categories/:id/attributes/:attributeId',
  ...guard,
  requirePermission('catalog.attribute.update'),
  validate({ params: idParamSchema.extend({ attributeId: idParamSchema.shape.id }) }),
  asyncHandler(adminAttributeController.detachFromCategory),
);

/* attribute groups */
adminCatalogRouter.get(
  '/catalog/attribute-groups',
  authenticate('ADMIN'),
  requirePermission('catalog.attribute.read'),
  validate({ query: largePageListQuerySchema }),
  asyncHandler(adminAttributeController.listGroups),
);

adminCatalogRouter.post(
  '/catalog/attribute-groups',
  ...guard,
  requirePermission('catalog.attribute.create'),
  validate({ body: attributeGroupCreateSchema }),
  asyncHandler(adminAttributeController.createGroup),
);

adminCatalogRouter.patch(
  '/catalog/attribute-groups/:id',
  ...guard,
  requirePermission('catalog.attribute.update'),
  validate({ params: idParamSchema, body: attributeGroupUpdateSchema }),
  asyncHandler(adminAttributeController.updateGroup),
);

adminCatalogRouter.delete(
  '/catalog/attribute-groups/:id',
  ...guard,
  requirePermission('catalog.attribute.delete'),
  validate({ params: idParamSchema }),
  asyncHandler(adminAttributeController.removeGroup),
);

/* attributes */
adminCatalogRouter.get(
  '/catalog/attributes',
  authenticate('ADMIN'),
  requirePermission('catalog.attribute.read'),
  validate({ query: adminAttributeListQuerySchema }),
  asyncHandler(adminAttributeController.list),
);

adminCatalogRouter.post(
  '/catalog/attributes/reorder',
  ...guard,
  requirePermission('catalog.attribute.update'),
  validate({ body: reorderSchema }),
  asyncHandler(adminAttributeController.reorder),
);

adminCatalogRouter.post(
  '/catalog/attributes',
  ...guard,
  requirePermission('catalog.attribute.create'),
  validate({ body: attributeCreateSchema }),
  asyncHandler(adminAttributeController.create),
);

adminCatalogRouter.get(
  '/catalog/attributes/:id',
  authenticate('ADMIN'),
  requirePermission('catalog.attribute.read'),
  validate({ params: idParamSchema }),
  asyncHandler(adminAttributeController.get),
);

adminCatalogRouter.patch(
  '/catalog/attributes/:id',
  ...guard,
  requirePermission('catalog.attribute.update'),
  validate({ params: idParamSchema, body: attributeUpdateSchema }),
  asyncHandler(adminAttributeController.update),
);

adminCatalogRouter.delete(
  '/catalog/attributes/:id',
  ...guard,
  requirePermission('catalog.attribute.delete'),
  validate({ params: idParamSchema }),
  asyncHandler(adminAttributeController.remove),
);

adminCatalogRouter.post(
  '/catalog/attributes/:id/values',
  ...guard,
  requirePermission('catalog.attribute.update'),
  validate({ params: idParamSchema, body: attributeValueCreateSchema }),
  asyncHandler(adminAttributeController.createValue),
);

adminCatalogRouter.patch(
  '/catalog/attribute-values/:valueId',
  ...guard,
  requirePermission('catalog.attribute.update'),
  validate({ body: attributeValueUpdateSchema }),
  asyncHandler(adminAttributeController.updateValue),
);

adminCatalogRouter.delete(
  '/catalog/attribute-values/:valueId',
  ...guard,
  requirePermission('catalog.attribute.delete'),
  asyncHandler(adminAttributeController.removeValue),
);

/* brands */
adminCatalogRouter.get(
  '/catalog/brands',
  authenticate('ADMIN'),
  requirePermission('catalog.product.read'),
  validate({ query: brandListQuerySchema }),
  asyncHandler(adminBrandController.list),
);

adminCatalogRouter.post(
  '/catalog/brands',
  ...guard,
  requirePermission('catalog.product.create'),
  validate({ body: brandCreateSchema }),
  asyncHandler(adminBrandController.create),
);

adminCatalogRouter.patch(
  '/catalog/brands/:id',
  ...guard,
  requirePermission('catalog.product.update'),
  validate({ params: idParamSchema, body: brandUpdateSchema }),
  asyncHandler(adminBrandController.update),
);

adminCatalogRouter.delete(
  '/catalog/brands/:id',
  ...guard,
  requirePermission('catalog.product.delete'),
  validate({ params: idParamSchema }),
  asyncHandler(adminBrandController.remove),
);

/* tax classes — pricing.tax.*, deliberately not catalog.* */
adminCatalogRouter.get(
  '/catalog/tax-classes',
  authenticate('ADMIN'),
  requirePermission('pricing.tax.read'),
  validate({ query: listQuerySchema }),
  asyncHandler(adminTaxClassController.list),
);

adminCatalogRouter.post(
  '/catalog/tax-classes',
  ...guard,
  requirePermission('pricing.tax.update'),
  validate({ body: taxClassCreateSchema }),
  asyncHandler(adminTaxClassController.create),
);

adminCatalogRouter.patch(
  '/catalog/tax-classes/:id',
  ...guard,
  requirePermission('pricing.tax.update'),
  validate({ params: idParamSchema, body: taxClassUpdateSchema }),
  asyncHandler(adminTaxClassController.update),
);

adminCatalogRouter.delete(
  '/catalog/tax-classes/:id',
  ...guard,
  requirePermission('pricing.tax.update'),
  validate({ params: idParamSchema }),
  asyncHandler(adminTaxClassController.remove),
);

/* products */
adminCatalogRouter.get(
  '/catalog/products',
  authenticate('ADMIN'),
  requirePermission('catalog.product.read'),
  validate({ query: productListQuerySchema }),
  asyncHandler(adminProductController.list),
);

adminCatalogRouter.post(
  '/catalog/products',
  ...guard,
  requirePermission('catalog.product.create'),
  idempotency('product-create'),
  validate({ body: productCreateSchema }),
  asyncHandler(adminProductController.create),
);

adminCatalogRouter.post(
  '/catalog/bulk',
  ...guard,
  requirePermission('catalog.product.read'),
  authRateLimit('catalog-bulk'),
  idempotency('catalog-bulk'),
  validate({ body: bulkActionSchema }),
  asyncHandler(adminProductController.bulk),
);

adminCatalogRouter.get(
  '/catalog/products/:id',
  authenticate('ADMIN'),
  requirePermission('catalog.product.read'),
  validate({ params: idParamSchema }),
  asyncHandler(adminProductController.get),
);

adminCatalogRouter.patch(
  '/catalog/products/:id',
  ...guard,
  requirePermission('catalog.product.update'),
  validate({ params: idParamSchema, body: productUpdateSchema }),
  asyncHandler(adminProductController.update),
);

adminCatalogRouter.post(
  '/catalog/products/:id/duplicate',
  ...guard,
  requirePermission('catalog.product.create'),
  idempotency('product-duplicate'),
  validate({ params: idParamSchema, body: productDuplicateSchema }),
  asyncHandler(adminProductController.duplicate),
);

adminCatalogRouter.get(
  '/catalog/products/:id/publish-blockers',
  authenticate('ADMIN'),
  requirePermission('catalog.product.read'),
  validate({ params: idParamSchema }),
  asyncHandler(adminProductController.blockers),
);

adminCatalogRouter.post(
  '/catalog/products/:id/publish',
  ...guard,
  requirePermission('catalog.product.publish'),
  validate({ params: idParamSchema, body: productPublishSchema }),
  asyncHandler(adminProductController.publish),
);

adminCatalogRouter.post(
  '/catalog/products/:id/unpublish',
  ...guard,
  requirePermission('catalog.product.publish'),
  validate({ params: idParamSchema }),
  asyncHandler(adminProductController.unpublish),
);

adminCatalogRouter.put(
  '/catalog/products/:id/categories',
  ...guard,
  requirePermission('catalog.product.update'),
  validate({ params: idParamSchema, body: productCategoriesSchema }),
  asyncHandler(adminProductController.setCategories),
);

adminCatalogRouter.put(
  '/catalog/products/:id/attribute-values',
  ...guard,
  requirePermission('catalog.product.update'),
  validate({ params: idParamSchema, body: productAttributeValuesSchema }),
  asyncHandler(adminProductController.setAttributeValues),
);

adminCatalogRouter.put(
  '/catalog/products/:id/relations',
  ...guard,
  requirePermission('catalog.product.update'),
  validate({ params: idParamSchema, body: productRelationsSchema }),
  asyncHandler(adminProductController.setRelations),
);

adminCatalogRouter.get(
  '/catalog/products/:id/redirects',
  authenticate('ADMIN'),
  requirePermission('catalog.product.read'),
  validate({ params: idParamSchema }),
  asyncHandler(adminProductController.redirects),
);

adminCatalogRouter.delete(
  '/catalog/products/:id',
  ...guard,
  requirePermission('catalog.product.delete'),
  authRateLimit('catalog-destructive'),
  validate({ params: idParamSchema }),
  asyncHandler(adminProductController.remove),
);

adminCatalogRouter.post(
  '/catalog/products/:id/restore',
  ...guard,
  requirePermission('catalog.product.update'),
  validate({ params: idParamSchema }),
  asyncHandler(adminProductController.restore),
);

/* variants */
adminCatalogRouter.get(
  '/catalog/products/:id/variants',
  authenticate('ADMIN'),
  requirePermission('catalog.variant.read'),
  validate({ params: idParamSchema, query: variantListQuerySchema }),
  asyncHandler(adminVariantController.list),
);

adminCatalogRouter.post(
  '/catalog/products/:id/variants',
  ...guard,
  requirePermission('catalog.variant.create'),
  validate({ params: idParamSchema, body: variantCreateSchema }),
  asyncHandler(adminVariantController.create),
);

adminCatalogRouter.post(
  '/catalog/products/:id/variants/reorder',
  ...guard,
  requirePermission('catalog.variant.update'),
  validate({ params: idParamSchema, body: reorderSchema }),
  asyncHandler(adminVariantController.reorder),
);

adminCatalogRouter.post(
  '/catalog/products/:id/variants/matrix/preview',
  ...guard,
  requirePermission('catalog.variant.read'),
  validate({ params: idParamSchema, body: variantMatrixSchema }),
  asyncHandler(adminVariantController.matrixPreview),
);

adminCatalogRouter.post(
  '/catalog/products/:id/variants/matrix/generate',
  ...guard,
  requirePermission('catalog.variant.create'),
  idempotency('variant-matrix'),
  validate({ params: idParamSchema, body: variantMatrixSchema }),
  asyncHandler(adminVariantController.matrixGenerate),
);

adminCatalogRouter.patch(
  '/catalog/products/:id/variants/:variantId',
  ...guard,
  requirePermission('catalog.variant.update'),
  validate({
    params: idParamSchema.extend({ variantId: idParamSchema.shape.id }),
    body: variantUpdateSchema,
  }),
  asyncHandler(adminVariantController.update),
);

adminCatalogRouter.post(
  '/catalog/products/:id/variants/:variantId/set-default',
  ...guard,
  requirePermission('catalog.variant.update'),
  validate({ params: idParamSchema.extend({ variantId: idParamSchema.shape.id }) }),
  asyncHandler(adminVariantController.setDefault),
);

adminCatalogRouter.delete(
  '/catalog/products/:id/variants/:variantId',
  ...guard,
  requirePermission('catalog.variant.delete'),
  validate({ params: idParamSchema.extend({ variantId: idParamSchema.shape.id }) }),
  asyncHandler(adminVariantController.remove),
);

/* inventory */
adminCatalogRouter.get(
  '/catalog/inventory/low-stock',
  authenticate('ADMIN'),
  requirePermission('catalog.inventory.read'),
  validate({ query: lowStockQuerySchema }),
  asyncHandler(adminInventoryController.lowStock),
);

adminCatalogRouter.post(
  '/catalog/inventory/bulk-adjust',
  ...guard,
  requirePermission('catalog.inventory.update'),
  authRateLimit('inventory-bulk'),
  idempotency('inventory-bulk'),
  validate({ body: inventoryBulkAdjustSchema }),
  asyncHandler(adminInventoryController.bulkAdjust),
);

adminCatalogRouter.get(
  '/catalog/variants/:id/inventory',
  authenticate('ADMIN'),
  requirePermission('catalog.inventory.read'),
  validate({ params: idParamSchema, query: inventoryHistoryQuerySchema }),
  asyncHandler(adminInventoryController.history),
);

adminCatalogRouter.get(
  '/catalog/variants/:id/inventory/snapshot',
  authenticate('ADMIN'),
  requirePermission('catalog.inventory.read'),
  validate({ params: idParamSchema }),
  asyncHandler(adminInventoryController.snapshot),
);

adminCatalogRouter.post(
  '/catalog/variants/:id/inventory/adjust',
  ...guard,
  requirePermission('catalog.inventory.update'),
  idempotency('inventory-adjust'),
  validate({ params: idParamSchema, body: inventoryAdjustSchema }),
  asyncHandler(adminInventoryController.adjust),
);

/* collections */
adminCatalogRouter.get(
  '/catalog/collections',
  authenticate('ADMIN'),
  requirePermission('catalog.collection.read'),
  validate({ query: adminCollectionListQuerySchema }),
  asyncHandler(adminCollectionController.list),
);

adminCatalogRouter.post(
  '/catalog/collections',
  ...guard,
  requirePermission('catalog.collection.create'),
  validate({ body: collectionCreateSchema }),
  asyncHandler(adminCollectionController.create),
);

adminCatalogRouter.get(
  '/catalog/collections/:id',
  authenticate('ADMIN'),
  requirePermission('catalog.collection.read'),
  validate({ params: idParamSchema }),
  asyncHandler(adminCollectionController.get),
);

adminCatalogRouter.patch(
  '/catalog/collections/:id',
  ...guard,
  requirePermission('catalog.collection.update'),
  validate({ params: idParamSchema, body: collectionUpdateSchema }),
  asyncHandler(adminCollectionController.update),
);

adminCatalogRouter.delete(
  '/catalog/collections/:id',
  ...guard,
  requirePermission('catalog.collection.delete'),
  validate({ params: idParamSchema }),
  asyncHandler(adminCollectionController.remove),
);

adminCatalogRouter.post(
  '/catalog/collections/:id/restore',
  ...guard,
  requirePermission('catalog.collection.update'),
  validate({ params: idParamSchema }),
  asyncHandler(adminCollectionController.restore),
);

adminCatalogRouter.get(
  '/catalog/collections/:id/products',
  authenticate('ADMIN'),
  requirePermission('catalog.collection.read'),
  validate({ params: idParamSchema, query: listQuerySchema }),
  asyncHandler(adminCollectionController.products),
);

adminCatalogRouter.put(
  '/catalog/collections/:id/products',
  ...guard,
  requirePermission('catalog.collection.update'),
  validate({ params: idParamSchema, body: collectionProductsSchema }),
  asyncHandler(adminCollectionController.setProducts),
);

adminCatalogRouter.post(
  '/catalog/collections/:id/products/reorder',
  ...guard,
  requirePermission('catalog.collection.update'),
  validate({ params: idParamSchema, body: collectionReorderSchema }),
  asyncHandler(adminCollectionController.reorderProducts),
);

/* price adjustments */
adminCatalogRouter.get(
  '/catalog/price-adjustments/conflicts',
  authenticate('ADMIN'),
  requirePermission('pricing.adjustment.read'),
  asyncHandler(adminPriceAdjustmentController.conflicts),
);

adminCatalogRouter.get(
  '/catalog/price-adjustments',
  authenticate('ADMIN'),
  requirePermission('pricing.adjustment.read'),
  validate({ query: priceAdjustmentListQuerySchema }),
  asyncHandler(adminPriceAdjustmentController.list),
);

adminCatalogRouter.post(
  '/catalog/price-adjustments',
  ...guard,
  requirePermission('pricing.adjustment.create'),
  validate({ body: priceAdjustmentCreateSchema }),
  asyncHandler(adminPriceAdjustmentController.create),
);

adminCatalogRouter.patch(
  '/catalog/price-adjustments/:id',
  ...guard,
  requirePermission('pricing.adjustment.update'),
  validate({ params: idParamSchema, body: priceAdjustmentUpdateSchema }),
  asyncHandler(adminPriceAdjustmentController.update),
);

adminCatalogRouter.delete(
  '/catalog/price-adjustments/:id',
  ...guard,
  requirePermission('pricing.adjustment.delete'),
  validate({ params: idParamSchema }),
  asyncHandler(adminPriceAdjustmentController.remove),
);

/* import / export */
adminCatalogRouter.get(
  '/catalog/export/:entity',
  authenticate('ADMIN'),
  requirePermission('catalog.product.export'),
  authRateLimit('catalog-export'),
  validate({ params: importEntityParamSchema, query: exportQuerySchema }),
  asyncHandler(adminImportExportController.export),
);

adminCatalogRouter.get(
  '/catalog/import/templates/:entity',
  authenticate('ADMIN'),
  requirePermission('catalog.product.import'),
  validate({ params: importEntityParamSchema }),
  adminImportExportController.template,
);

adminCatalogRouter.get(
  '/catalog/import/jobs',
  authenticate('ADMIN'),
  requirePermission('catalog.product.import'),
  validate({ query: importJobListQuerySchema }),
  asyncHandler(adminImportExportController.listJobs),
);

adminCatalogRouter.get(
  '/catalog/import/jobs/:id',
  authenticate('ADMIN'),
  requirePermission('catalog.product.import'),
  validate({ params: idParamSchema }),
  asyncHandler(adminImportExportController.getJob),
);

// DEPRECATED (A-132, D12): `POST /admin/jobs` with kind `catalog.import.commit` replaces it; it keeps
// its status codes and shape until the admin's final pass (Phase 8).
adminCatalogRouter.post(
  '/catalog/import/jobs/:id/commit',
  ...guard,
  authRateLimit('catalog-import'),
  idempotency('import-commit'),
  uploadMiddleware.array('files'),
  validate({ params: idParamSchema }),
  asyncHandler(adminImportExportController.commit),
);

adminCatalogRouter.post(
  '/catalog/import/:entity',
  ...guard,
  authRateLimit('catalog-import'),
  validate({ params: importEntityParamSchema }),
  uploadMiddleware.array('files'),
  asyncHandler(adminImportExportController.import),
);

/* ------------------------------------------------------------------------------------------
 * Registered in Phases 4-5 (F3, F5, F7 and the lead's F1-F6) and struck from
 * docs/openapi-debt.json: the admin catalog routes those items changed.
 * ---------------------------------------------------------------------------------------- */

const priceAdjustmentSchema = registry.register(
  'PriceAdjustment',
  z
    .object({
      id: z.string(),
      name: z.string(),
      scope: z.string(),
      adjustmentType: z.string(),
      valuePaise: z.number().int().nullable(),
      valueBp: z.number().int().nullable(),
      productId: z.string().nullable(),
      variantId: z.string().nullable(),
      minQty: z.number().int().nullable(),
      maxQty: z.number().int().nullable(),
      startsAt: z.string().nullable(),
      endsAt: z.string().nullable(),
      isActive: z.boolean(),
      version: z.number().int(),
      productName: z
        .string()
        .nullable()
        .describe('UX-71: the product the rule is for, by name; null when it has none'),
      productSku: z.string().nullable(),
      variantSku: z.string().nullable(),
    })
    .passthrough(),
);

const inventoryLedgerEntrySchema = registry.register(
  'InventoryLedgerEntry',
  z.object({
    id: z.string(),
    variantId: z.string(),
    delta: z.number().int(),
    balanceAfter: z.number().int(),
    reason: z.string(),
    refType: z.string().nullable(),
    refId: z.string().nullable(),
    orderId: z
      .string()
      .nullable()
      .optional()
      .describe(
        "UX-54: the order the move is about - an ORDER move's own, a return's or a refund's",
      ),
    orderNumber: z.string().nullable().optional(),
    note: z.string().nullable(),
    actorType: z.string(),
    actorId: z.string().nullable(),
    createdAt: z.string(),
  }),
);

const priceRuleRefusals =
  '422 VALIDATION_ERROR with `details.field`: `maxQty` for a quantity band that ends below its ' +
  'start, `endsAt` for a window that ends at or before it starts';

const deliveryTaxClass =
  '409 TAX_CLASS_IN_USE (F3) for the class delivery is taxed at, `details` `{ id, code, name, ' +
  'field: "shippingTaxClassCode" }`: choose another class for delivery in the pricing settings ' +
  'first.';

registry.registerPath({
  method: 'get',
  path: path('/catalog/categories/{id}'),
  tags: ['Admin catalog'],
  summary: 'One category, with its rolled-up `listingCount` (UX-54)',
  request: { params: idParamSchema },
  responses: {
    200: jsonContent(successBodySchema(adminCategorySchema), 'Category'),
    ...unauthorised,
    ...forbidden,
    ...notFound,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: path('/catalog/price-adjustments'),
  tags: ['Admin catalog'],
  summary: 'List price rules, each naming its product (UX-71)',
  request: { query: priceAdjustmentListQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(z.array(priceAdjustmentSchema)), 'Price rules (paginated)'),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: path('/catalog/price-adjustments'),
  tags: ['Admin catalog'],
  summary: 'Create a price rule',
  description: `${priceRuleRefusals}.`,
  request: { body: { content: { 'application/json': { schema: priceAdjustmentCreateSchema } } } },
  responses: {
    201: jsonContent(successBodySchema(priceAdjustmentSchema), 'Created'),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'patch',
  path: path('/catalog/price-adjustments/{id}'),
  tags: ['Admin catalog'],
  summary: 'Change a price rule (optimistic locking via `version`)',
  description:
    `Judged on the row the change leaves: ${priceRuleRefusals}, and \`valuePaise\` (F6) when it ` +
    'would leave neither `valuePaise` nor `valueBp`.',
  request: {
    params: idParamSchema,
    body: { content: { 'application/json': { schema: priceAdjustmentUpdateSchema } } },
  },
  responses: {
    200: jsonContent(successBodySchema(priceAdjustmentSchema), 'Updated'),
    ...unauthorised,
    ...forbidden,
    ...notFound,
    ...stale,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: path('/catalog/variants/{id}/inventory'),
  tags: ['Admin catalog'],
  summary: "A variant's stock moves, newest first, each naming its order (UX-54)",
  request: { params: idParamSchema, query: inventoryHistoryQuerySchema },
  responses: {
    200: jsonContent(
      successBodySchema(z.array(inventoryLedgerEntrySchema)),
      'Stock moves (paginated)',
    ),
    ...unauthorised,
    ...forbidden,
    ...notFound,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'patch',
  path: path('/catalog/tax-classes/{id}'),
  tags: ['Admin catalog'],
  summary: 'Change a tax class',
  description:
    `A new \`code\` for the class delivery is taxed at is refused: ${deliveryTaxClass} ` +
    '`isDefault: false` on the default class is 409 TAX_CLASS_DEFAULT, `details` `{ id, code, ' +
    'name, field: "isDefault" }` (the Part F sweep): make another class the default instead, which ' +
    'moves the flag. Its name, rate and the rest may change.',
  request: {
    params: idParamSchema,
    body: { content: { 'application/json': { schema: taxClassUpdateSchema } } },
  },
  responses: {
    200: jsonContent(successBodySchema(z.record(z.any())), 'Updated'),
    ...unauthorised,
    ...forbidden,
    ...notFound,
    409: jsonContent(errorBodySchema, 'TAX_CLASS_IN_USE or TAX_CLASS_DEFAULT'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'delete',
  path: path('/catalog/tax-classes/{id}'),
  tags: ['Admin catalog'],
  summary: 'Remove a tax class',
  description:
    '409 TAX_CLASS_DEFAULT for the default class; 409 TAX_CLASS_IN_USE while products use it ' +
    `(\`details.products\`), and ${deliveryTaxClass}`,
  request: { params: idParamSchema },
  responses: {
    200: jsonContent(successBodySchema(z.object({ deleted: z.boolean() })), 'Removed'),
    ...unauthorised,
    ...forbidden,
    ...notFound,
    409: jsonContent(errorBodySchema, 'TAX_CLASS_DEFAULT or TAX_CLASS_IN_USE'),
    ...commonErrorResponses,
  },
});
