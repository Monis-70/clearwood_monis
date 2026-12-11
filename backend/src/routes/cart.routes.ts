import { Router } from 'express';

import { API_PREFIX } from '@shared/constants';
import { idParamSchema } from '@shared/schemas/common';
import {
  addressCreateSchema,
  addressDefaultQuerySchema,
  addressUpdateSchema,
  adminCartListQuerySchema,
  cartAcknowledgePricesSchema,
  cartAddItemSchema,
  cartCleanupSchema,
  cartCouponSchema,
  cartMergeSchema,
  cartPincodeSchema,
  cartReorderSchema,
  cartUpdateItemSchema,
  cartValidateQuerySchema,
  lineParamSchema,
  moveToWishlistSchema,
  pincodeParamLookupSchema,
  recentlyViewedQuerySchema,
  recentlyViewedRecordSchema,
  shareTokenParamSchema,
  wishlistAddItemSchema,
  wishlistCreateSchema,
  wishlistItemParamSchema,
  wishlistMoveToCartSchema,
  wishlistUpdateItemSchema,
  wishlistUpdateSchema,
} from '@shared/schemas/cart';

import {
  addressController,
  adminCartController,
  cartController,
  recentlyViewedController,
  wishlistController,
} from '../controllers/cart.controller';
import {
  commonErrorResponses,
  errorBodySchema,
  IST_DATE_FILTERS,
  jsonContent,
  registry,
  successBodySchema,
  z,
} from '../docs/registry';
import {
  asyncHandler,
  authRateLimit,
  authenticate,
  idempotency,
  optionalAuth,
  requirePermission,
  validate,
} from '../middleware';
import { csrfProtection } from '../modules/auth/csrf.service';

/**
 * Prompt 8 — cart, wishlist, addresses and recently-viewed.
 *
 * Everything customer-facing runs behind `optionalAuth('CUSTOMER')` so guests work end to end; the
 * `/me/*` routes additionally require a real customer. Mutations carry CSRF and are rate-limited.
 */

const ADMIN_PREFIX = `${API_PREFIX}/admin`;

const guestGuard = [optionalAuth('CUSTOMER'), csrfProtection('CUSTOMER')];
const customerGuard = [authenticate('CUSTOMER'), csrfProtection('CUSTOMER')];
const adminGuard = [authenticate('ADMIN'), csrfProtection('ADMIN')];

const unauthorised = { 401: jsonContent(errorBodySchema, 'Not authenticated') };
const forbidden = { 403: jsonContent(errorBodySchema, 'Missing permission or CSRF token') };
const notFoundResponse = { 404: jsonContent(errorBodySchema, 'No such record') };

/**
 * BC-24: every cart write except add and validate accepts the version the shopper saw. A-092: the
 * write claims that version in its own transaction, so of two writes from one version one lands.
 */
const ifMatchHeaders = z.object({
  'If-Match': z
    .string()
    .optional()
    .describe('The cart `version` the caller last saw; a newer cart answers 409 CART_CONFLICT'),
});
const staleCart = {
  409: jsonContent(errorBodySchema, 'CART_CONFLICT — the cart changed since that version'),
};

/**
 * A-066's class: only adding a line, setting the pincode and applying a coupon open a cart. Every
 * other cart request acts on the caller's cart, and with none answers without opening one.
 */
const OPENS_NO_CART =
  'Opens no cart: a caller with none is answered as for an empty cart at version 0 (a line, ' +
  '404), stores nothing and gets no guest cookie. Only adding a line, setting the pincode and ' +
  'applying a coupon open a cart.';

export const cartRouter: Router = Router();
export const adminCartRouter: Router = Router();

/* ----------------------------------------------------------- OpenAPI docs */

const anyObject = z.record(z.any());

const cartSchema = registry.register(
  'Cart',
  z
    .object({
      id: z.string(),
      status: z.string(),
      isGuest: z.boolean(),
      itemCount: z.number().int(),
      quantityTotal: z.number().int(),
      lines: z
        .array(anyObject)
        .describe(
          '`CartLineDto` (shared/types/cart.ts). BC-78: `manufacturedInHouse` says whether the ' +
            "piece is made in the shop's own workshop, beside `isMadeToOrder` and `leadTimeDays`.",
        ),
      savedForLater: z.array(anyObject),
      breakdown: anyObject.describe('The Prompt 6 PriceBreakdown, verbatim — the only money truth'),
      priceChanges: z.array(anyObject),
      issues: z.array(anyObject),
      isCheckoutReady: z.boolean(),
      blockingCount: z.number().int(),
      version: z.number().int(),
    })
    .passthrough(),
);

const cartSummarySchema = registry.register(
  'CartSummary',
  z.object({
    itemCount: z.number().int(),
    quantityTotal: z.number().int(),
    grandTotalPaise: z.number().int(),
    currency: z.literal('INR'),
  }),
);

/** The shared `CartMergeReportDto`: `POST /cart/merge`, and `mergeReport` in every sign-in (BC-26). */
export const cartMergeReportSchema = registry.register(
  'CartMergeReport',
  z.object({
    merged: z.boolean(),
    cartId: z.string(),
    guestCartId: z.string().nullable(),
    added: z.number().int(),
    incremented: z.number().int(),
    clamped: z.array(
      z.object({
        lineKey: z.string(),
        requestedQty: z.number().int(),
        finalQty: z.number().int(),
        reason: z
          .string()
          .describe('The limit that lowered the line: STOCK (what is left) or MAX_ORDER_QTY'),
      }),
    ),
    skipped: z.array(
      z.object({
        lineKey: z.string(),
        reason: z
          .string()
          .describe(
            'Why the guest line was left out: PRODUCT_UNAVAILABLE, OUT_OF_STOCK (none left), ' +
              'CART_FULL or MAX_ORDER_QTY (the account already holds the most it may)',
          ),
      }),
    ),
    couponOutcome: z.enum(['KEPT_CUSTOMER', 'TOOK_GUEST', 'DROPPED', 'NONE']),
    couponReason: z.string().nullable(),
    wishlistItemsMoved: z.number().int(),
    recentlyViewedMerged: z.number().int(),
  }),
);

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/cart`,
  tags: ['Cart'],
  summary: 'The cart, re-priced on every read',
  description:
    'The response always carries a freshly computed PriceBreakdown, the validation issues and a ' +
    '`priceChanges[]` array describing anything that moved since the shopper last saw the line. ' +
    'The stored snapshots on a line are never displayed, and a read writes nothing (A-095): a ' +
    'change stays in `priceChanges` until the shopper changes that line or acknowledges it ' +
    '(`POST /cart/price-changes/acknowledge`). A line whose product or variant can no longer be ' +
    'bought answers `availability: UNAVAILABLE`, priced at 0 and outside the totals (A-049).',
  responses: {
    200: jsonContent(successBodySchema(cartSchema), 'Cart'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${API_PREFIX}/cart/price-changes/acknowledge`,
  tags: ['Cart'],
  summary: 'The shopper has seen the new prices',
  description:
    'A-095: the live prices of `lineIds` (every line when absent) become the ones `priceChanges` ' +
    `measures from, so those lines leave it. Moves the cart version; takes \`If-Match\`. ${OPENS_NO_CART}`,
  request: {
    headers: ifMatchHeaders,
    body: jsonContent(cartAcknowledgePricesSchema, 'Lines'),
  },
  responses: {
    200: jsonContent(successBodySchema(cartSchema), 'Cart'),
    ...staleCart,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/cart/summary`,
  tags: ['Cart'],
  summary: 'Header badge counts',
  responses: {
    200: jsonContent(successBodySchema(cartSummarySchema), 'Summary'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${API_PREFIX}/cart/items`,
  tags: ['Cart'],
  summary: 'Add a configured product to the cart',
  description:
    'Lines are keyed by a deterministic lineKey, so re-adding the same configuration increments ' +
    'the quantity. Supports `Idempotency-Key`. Adding NEVER reserves stock — that is Prompt 9. ' +
    'An add refused for its product or options (404, VARIANT_NOT_RESOLVABLE, ' +
    'CUSTOMIZATION_TOO_LARGE) opens no cart and sets no cookie (A-066 class).',
  request: { body: jsonContent(cartAddItemSchema, 'Item') },
  responses: {
    201: jsonContent(successBodySchema(cartSchema), 'Cart'),
    ...commonErrorResponses,
    422: jsonContent(
      errorBodySchema,
      'VARIANT_NOT_RESOLVABLE; CART_TOO_MANY_LINES (every line counts, saved ones too); ' +
        'CART_QTY_LIMIT (nothing more of this product fits: `details { limit, field, productId, ' +
        'inCart }`). A product’s maximum holds across its lines; a quantity over what fits is ' +
        'lowered to it (A-097). CUSTOMIZATION_TOO_LARGE: `customization` is past ' +
        'CART_CUSTOMIZATION_MAX_BYTES (UTF-8 bytes of its JSON), _MAX_DEPTH (levels of nesting) or ' +
        '_MAX_KEYS (keys at every depth), `details { field: "customization", unit: "bytes" | ' +
        '"depth" | "keys", limit }` (A-025)',
    ),
  },
});

registry.registerPath({
  method: 'patch',
  path: `${API_PREFIX}/cart/items/{lineId}`,
  tags: ['Cart'],
  summary: 'Change a line quantity or note',
  description: OPENS_NO_CART,
  request: {
    params: lineParamSchema,
    headers: ifMatchHeaders,
    body: jsonContent(cartUpdateItemSchema, 'Change'),
  },
  responses: {
    200: jsonContent(successBodySchema(cartSchema), 'Cart'),
    409: jsonContent(
      errorBodySchema,
      'CART_CONFLICT — the cart is newer than If-Match: another tab changed it first (A-092)',
    ),
    ...notFoundResponse,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'delete',
  path: `${API_PREFIX}/cart/items/{lineId}`,
  tags: ['Cart'],
  summary: 'Remove a line',
  description: OPENS_NO_CART,
  request: { params: lineParamSchema, headers: ifMatchHeaders },
  responses: {
    200: jsonContent(successBodySchema(cartSchema), 'Cart'),
    ...staleCart,
    ...notFoundResponse,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'put',
  path: `${API_PREFIX}/cart/pincode`,
  tags: ['Cart'],
  summary: 'Set the delivery pincode and get per-line ETA and COD',
  request: { headers: ifMatchHeaders, body: jsonContent(cartPincodeSchema, 'Pincode') },
  responses: {
    200: jsonContent(successBodySchema(cartSchema), 'Cart'),
    ...staleCart,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${API_PREFIX}/cart/coupon`,
  tags: ['Cart'],
  summary: 'Apply a coupon',
  description:
    'Delegates to the Prompt 6 discount service; an invalid code is returned with its specific ' +
    'rejection code and is never stored on the cart. A shopper with no cart, or nothing in it, is ' +
    '422 CART_EMPTY, and no cart is opened for them (A-066 class).',
  request: { headers: ifMatchHeaders, body: jsonContent(cartCouponSchema, 'Code') },
  responses: {
    200: jsonContent(successBodySchema(anyObject), 'Coupon outcome and the re-priced cart'),
    ...staleCart,
    ...commonErrorResponses,
    422: jsonContent(errorBodySchema, 'CART_EMPTY: nothing in the cart to apply a coupon to'),
  },
});

registry.registerPath({
  method: 'post',
  path: `${API_PREFIX}/cart/validate`,
  tags: ['Cart'],
  summary: 'Check the cart against stock, limits, serviceability and the coupon',
  description:
    `${OPENS_NO_CART} With \`autoFix=true\` the fixes are planned on the cart as read and land ` +
    'only on that version: a cart another tab changed meanwhile is checked again as it is now, ' +
    'and `fixes` lists what was done (A-092 class; after three tries 409 CART_CONFLICT).',
  request: { query: cartValidateQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(anyObject), 'Issues, checkout readiness and any auto-fixes'),
    ...staleCart,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${API_PREFIX}/cart/merge`,
  tags: ['Cart'],
  summary: 'Fold the guest cart into the signed-in customer cart',
  description:
    'Idempotent. Sign-in (login, register, OTP verify) calls the same service by itself and ' +
    'answers this report as `mergeReport` (BC-26).',
  request: { body: jsonContent(cartMergeSchema, 'Strategy') },
  responses: {
    200: jsonContent(successBodySchema(cartMergeReportSchema), 'Merge report'),
    ...unauthorised,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/wishlists`,
  tags: ['Wishlist'],
  summary: 'Every list the caller owns',
  description:
    'A read stores nothing (A-201): a caller with no list is answered one empty default list ' +
    'under the id `default`. Every `/wishlists/{id}` path takes `default` for the caller’s ' +
    'default list; the first write that stores something (adding an item, renaming, sharing) ' +
    'creates it and answers it under its own id. Until then the other paths answer 404 for it, ' +
    'and deleting it is 422 WISHLIST_DEFAULT like any default list. A guest’s first visit gets ' +
    'its `cw_cart` cookie here; a guest whose session keeps a list has it renewed; one that keeps ' +
    'none keeps its cookie as it was (A-202).',
  responses: {
    200: jsonContent(successBodySchema(z.array(anyObject)), 'Wishlists'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/wishlists/shared/{token}`,
  tags: ['Wishlist'],
  summary: 'A publicly shared wishlist',
  description: 'Carries no customer identity — just the list name and its products.',
  request: { params: shareTokenParamSchema },
  responses: {
    200: jsonContent(successBodySchema(anyObject), 'Shared wishlist'),
    ...notFoundResponse,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/me/addresses`,
  tags: ['Address'],
  summary: 'The signed-in customer address book',
  security: [{ customerCookie: [] }],
  responses: {
    200: jsonContent(successBodySchema(z.array(anyObject)), 'Addresses'),
    ...unauthorised,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/addresses/pincode/{pincode}`,
  tags: ['Address'],
  summary: 'Pincode autofill and serviceability',
  request: { params: pincodeParamLookupSchema },
  responses: {
    200: jsonContent(successBodySchema(anyObject), 'City, state and the delivery promise'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/me/recently-viewed`,
  tags: ['Cart'],
  summary: 'Recently viewed products, hydrated as product cards',
  request: { query: recentlyViewedQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(z.array(anyObject)), 'Recently viewed'),
    ...commonErrorResponses,
  },
});

/* A-155 — every storefront route that had no contract (Phase 2). */

const wishlistSchema = registry.register(
  'Wishlist',
  z
    .object({
      id: z.string(),
      name: z.string(),
      isDefault: z.boolean(),
      isPublic: z.boolean(),
      shareToken: z.string().nullable(),
      itemCount: z.number().int(),
      items: z.array(anyObject),
      version: z.number().int(),
    })
    .passthrough(),
);

const addressSchema = registry.register(
  'Address',
  z
    .object({
      id: z.string(),
      label: z.string().nullable(),
      type: z.string(),
      usage: z.string(),
      fullName: z.string(),
      phone: z.string(),
      line1: z.string(),
      city: z.string(),
      stateCode: z.string(),
      pincode: z.string(),
      isDefaultShipping: z.boolean(),
      isDefaultBilling: z.boolean(),
      version: z.number().int(),
    })
    .passthrough(),
);

const lineMove = (
  suffix: string,
  summary: string,
  body?: Parameters<typeof jsonContent>[0],
  refused?: string,
  note?: string,
): void => {
  registry.registerPath({
    method: 'post',
    path: `${API_PREFIX}/cart/items/{lineId}/${suffix}`,
    tags: ['Cart'],
    summary,
    description: note ? `${OPENS_NO_CART} ${note}` : OPENS_NO_CART,
    request: {
      params: lineParamSchema,
      headers: ifMatchHeaders,
      ...(body ? { body: jsonContent(body, 'Where to') } : {}),
    },
    responses: {
      200: jsonContent(successBodySchema(cartSchema), 'Cart'),
      ...staleCart,
      ...notFoundResponse,
      ...commonErrorResponses,
      ...(refused ? { 422: jsonContent(errorBodySchema, refused) } : {}),
    },
  });
};

lineMove('save-for-later', 'Move a line to the "saved for later" list on the same cart');
lineMove(
  'move-to-cart',
  'Move a saved-for-later line back into the cart',
  undefined,
  'CART_TOO_MANY_LINES or CART_QTY_LIMIT: the cart has no room for it (A-097)',
);
lineMove(
  'move-to-wishlist',
  'Move a line to a wishlist (the default list unless `wishlistId` is given)',
  moveToWishlistSchema,
  'PRODUCT_UNAVAILABLE: the line’s product can no longer be bought (A-049); WISHLIST_FULL',
  'The line leaves the cart and lands on the list in one write, on the cart version the shopper ' +
    'saw: a move refused for a stale If-Match (409 CART_CONFLICT) or by the list (WISHLIST_FULL) ' +
    'changes neither (A-092 class).',
);

registry.registerPath({
  method: 'post',
  path: `${API_PREFIX}/cart/reorder`,
  tags: ['Cart'],
  summary: "Set the order of the cart's lines",
  description: OPENS_NO_CART,
  request: { headers: ifMatchHeaders, body: jsonContent(cartReorderSchema, 'Positions') },
  responses: {
    200: jsonContent(successBodySchema(cartSchema), 'Cart'),
    ...staleCart,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'delete',
  path: `${API_PREFIX}/cart`,
  tags: ['Cart'],
  summary: 'Empty the cart and drop its coupon',
  description: OPENS_NO_CART,
  request: { headers: ifMatchHeaders },
  responses: {
    200: jsonContent(successBodySchema(cartSchema), 'The emptied cart'),
    ...staleCart,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'delete',
  path: `${API_PREFIX}/cart/coupon`,
  tags: ['Cart'],
  summary: 'Remove the applied coupon',
  description: OPENS_NO_CART,
  request: { headers: ifMatchHeaders },
  responses: {
    200: jsonContent(successBodySchema(cartSchema), 'Cart'),
    ...staleCart,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${API_PREFIX}/wishlists`,
  tags: ['Wishlist'],
  summary: 'Create a named wishlist',
  request: { body: jsonContent(wishlistCreateSchema, 'List') },
  responses: {
    201: jsonContent(successBodySchema(wishlistSchema), 'Wishlist'),
    ...commonErrorResponses,
    422: jsonContent(
      errorBodySchema,
      'WISHLIST_LIMIT_REACHED: a customer keeps at most WISHLIST_MAX_LISTS lists (`details { max, ' +
        'limit, field: "lists" }`)',
    ),
  },
});

registry.registerPath({
  method: 'patch',
  path: `${API_PREFIX}/wishlists/{id}`,
  tags: ['Wishlist'],
  summary: 'Rename a wishlist or make it public',
  description: 'Send the `version` you read; a newer list answers 409 STALE_RESOURCE.',
  request: { params: idParamSchema, body: jsonContent(wishlistUpdateSchema, 'Change') },
  responses: {
    200: jsonContent(successBodySchema(wishlistSchema), 'Wishlist'),
    ...notFoundResponse,
    ...commonErrorResponses,
    409: jsonContent(errorBodySchema, 'STALE_RESOURCE'),
  },
});

registry.registerPath({
  method: 'delete',
  path: `${API_PREFIX}/wishlists/{id}`,
  tags: ['Wishlist'],
  summary: 'Delete a wishlist (never the default one: 422 WISHLIST_DEFAULT)',
  request: { params: idParamSchema },
  responses: {
    200: jsonContent(successBodySchema(z.object({ deleted: z.literal(true) })), 'Deleted'),
    ...notFoundResponse,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${API_PREFIX}/wishlists/{id}/items`,
  tags: ['Wishlist'],
  summary: 'Add a product to a wishlist',
  description:
    'The id `default` names the caller’s default list, created by this save when there is none ' +
    'yet (A-201); the answer carries the list’s own id.',
  request: { params: idParamSchema, body: jsonContent(wishlistAddItemSchema, 'Item') },
  responses: {
    201: jsonContent(successBodySchema(wishlistSchema), 'Wishlist'),
    ...notFoundResponse,
    ...commonErrorResponses,
    422: jsonContent(
      errorBodySchema,
      'WISHLIST_FULL: the list already holds WISHLIST_MAX_ITEMS items (`details { max, limit, ' +
        'field: "items" }`). Saving an item the list already holds is never refused for it.',
    ),
  },
});

registry.registerPath({
  method: 'patch',
  path: `${API_PREFIX}/wishlists/{id}/items/{itemId}`,
  tags: ['Wishlist'],
  summary: "Change an item's priority or note",
  request: {
    params: wishlistItemParamSchema,
    body: jsonContent(wishlistUpdateItemSchema, 'Change'),
  },
  responses: {
    200: jsonContent(successBodySchema(wishlistSchema), 'Wishlist'),
    ...notFoundResponse,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'delete',
  path: `${API_PREFIX}/wishlists/{id}/items/{itemId}`,
  tags: ['Wishlist'],
  summary: 'Remove an item from a wishlist',
  request: { params: wishlistItemParamSchema },
  responses: {
    200: jsonContent(successBodySchema(wishlistSchema), 'Wishlist'),
    ...notFoundResponse,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${API_PREFIX}/wishlists/{id}/items/{itemId}/move-to-cart`,
  tags: ['Wishlist'],
  summary: 'Put a wishlist item in the cart (and take it off the list unless told not to)',
  request: {
    params: wishlistItemParamSchema,
    body: jsonContent(wishlistMoveToCartSchema, 'Quantity'),
  },
  responses: {
    200: jsonContent(
      successBodySchema(z.object({ wishlist: wishlistSchema, cart: cartSchema })),
      'Both, as they are now',
    ),
    ...notFoundResponse,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${API_PREFIX}/wishlists/{id}/share`,
  tags: ['Wishlist'],
  summary: 'Share a wishlist: a token for `GET /wishlists/shared/{token}`',
  description:
    'The list keeps one link: sharing a list that has one answers that link, and two shares at ' +
    'once answer the same link (A-096 class). Stopping the share ends it.',
  request: { params: idParamSchema },
  responses: {
    200: jsonContent(successBodySchema(z.object({ shareToken: z.string() })), 'Share token'),
    ...notFoundResponse,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'delete',
  path: `${API_PREFIX}/wishlists/{id}/share`,
  tags: ['Wishlist'],
  summary: 'Stop sharing a wishlist (the old link answers 404)',
  request: { params: idParamSchema },
  responses: {
    200: jsonContent(successBodySchema(z.object({ revoked: z.literal(true) })), 'Revoked'),
    ...notFoundResponse,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/me/addresses/{id}`,
  tags: ['Address'],
  summary: 'One address from the signed-in customer address book',
  security: [{ customerCookie: [] }],
  request: { params: idParamSchema },
  responses: {
    200: jsonContent(successBodySchema(addressSchema), 'Address'),
    ...unauthorised,
    ...notFoundResponse,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${API_PREFIX}/me/addresses`,
  tags: ['Address'],
  summary: 'Add an address',
  description:
    'Supports `Idempotency-Key` (A-003). Past the per-customer limit (ADDRESS_MAX_PER_CUSTOMER) ' +
    '422 ADDRESS_LIMIT_REACHED (`details { max, limit, field: "addresses" }`); of two saves for ' +
    'the last place, one lands (A-097 class).',
  security: [{ customerCookie: [] }],
  request: { body: jsonContent(addressCreateSchema, 'Address') },
  responses: {
    201: jsonContent(successBodySchema(addressSchema), 'Address'),
    ...unauthorised,
    ...commonErrorResponses,
    422: jsonContent(errorBodySchema, 'ADDRESS_LIMIT_REACHED, VALIDATION_ERROR'),
  },
});

registry.registerPath({
  method: 'patch',
  path: `${API_PREFIX}/me/addresses/{id}`,
  tags: ['Address'],
  summary: 'Change an address',
  description: 'Send the `version` you read; a newer address answers 409 STALE_RESOURCE.',
  security: [{ customerCookie: [] }],
  request: { params: idParamSchema, body: jsonContent(addressUpdateSchema, 'Change') },
  responses: {
    200: jsonContent(successBodySchema(addressSchema), 'Address'),
    ...unauthorised,
    ...notFoundResponse,
    ...commonErrorResponses,
    409: jsonContent(errorBodySchema, 'STALE_RESOURCE'),
  },
});

registry.registerPath({
  method: 'delete',
  path: `${API_PREFIX}/me/addresses/{id}`,
  tags: ['Address'],
  summary: 'Delete an address',
  security: [{ customerCookie: [] }],
  request: { params: idParamSchema },
  responses: {
    200: jsonContent(successBodySchema(z.object({ deleted: z.literal(true) })), 'Deleted'),
    ...unauthorised,
    ...notFoundResponse,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${API_PREFIX}/me/addresses/{id}/default`,
  tags: ['Address'],
  summary: 'Make an address the default for shipping, billing or both',
  security: [{ customerCookie: [] }],
  request: { params: idParamSchema, query: addressDefaultQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(addressSchema), 'Address'),
    ...unauthorised,
    ...notFoundResponse,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'delete',
  path: `${API_PREFIX}/me/recently-viewed`,
  tags: ['Cart'],
  summary: "Clear the caller's recently viewed list",
  responses: {
    200: jsonContent(
      successBodySchema(z.object({ cleared: z.number().int() })),
      'How many entries were removed',
    ),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${API_PREFIX}/me/recently-viewed`,
  tags: ['Cart'],
  summary: 'Record that the caller is viewing a product (the product page beacon)',
  description:
    'A-169. Guest or customer (a guest is identified by the `cw_cart` cookie, minted here when ' +
    'absent); CSRF like every shopper write; rate limited per shopper (`recently-viewed`). The ' +
    'product must have a page of its own and `variantId`, when given, must be one of its options ' +
    'on sale, else 404 NOT_FOUND. A repeated view moves the product to the front and counts on ' +
    'its one row (`viewCount`); the list keeps the newest RECENTLY_VIEWED_MAX and moves into the ' +
    'account at sign-in.',
  request: { body: jsonContent(recentlyViewedRecordSchema, 'The product viewed') },
  responses: {
    202: jsonContent(successBodySchema(z.object({ recorded: z.literal(true) })), 'Recorded'),
    ...notFoundResponse,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/carts`,
  tags: ['Cart'],
  summary: 'Admin: browse carts, including abandoned ones',
  description: `\`updatedSince\` filters on the cart's last activity. ${IST_DATE_FILTERS}`,
  security: [{ adminCookie: [] }],
  request: { query: adminCartListQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(z.array(anyObject)), 'Carts (paginated)'),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/carts/stats`,
  tags: ['Cart'],
  summary: 'Admin: abandonment rate, average value and the top abandoned products',
  security: [{ adminCookie: [] }],
  responses: {
    200: jsonContent(successBodySchema(anyObject), 'Stats'),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/carts/{id}`,
  tags: ['Cart'],
  summary: 'Admin: one cart with its event timeline and a live re-quote',
  security: [{ adminCookie: [] }],
  request: { params: idParamSchema },
  responses: {
    200: jsonContent(successBodySchema(anyObject), 'Cart detail'),
    ...unauthorised,
    ...forbidden,
    ...notFoundResponse,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/carts/cleanup`,
  tags: ['Cart'],
  summary: 'Admin: mark abandoned and expire stale carts (deprecated)',
  description:
    'Deprecated (A-172, lead decision D12): use `POST /api/v1/admin/jobs` with kind ' +
    '`carts.cleanup`, which runs the same work in the job runner; this route keeps its status ' +
    "code and shape until the admin's final pass (Phase 8) removes it.\n\n" +
    'E3 (A-051, A-116): the `cart-cleanup` job the worker runs every hour, run now. A cart with ' +
    'lines untouched for `abandonAfterHours` (default `CART_ABANDON_AFTER_HOURS`) is marked ' +
    "ABANDONED and stays its owner's: the same cookie or account still reads it, and their next " +
    "change makes it ACTIVE again. A customer's cart never expires because it is idle " +
    "(`expireCustomerAfterDays` is accepted and not read). A guest's cart is EXPIRED only once " +
    'no browser can open it: nothing of its guest session (a cart, a list, an item, a product ' +
    'viewed) was stored for `expireGuestAfterDays` (default `CART_GUEST_TTL_DAYS`) and a day. ' +
    'S8: a cart no one can open any more (EXPIRED, MERGED into an account at sign-in, or ' +
    'unlinked from a closed account) is deleted with its lines and events ' +
    '`RETENTION_ANALYTICS_DAYS` after its last change (`deleted`); so is a CONVERTED cart, a ' +
    "guest's or a customer's, `RETENTION_ANALYTICS_DAYS` after its conversion (A-254): its order " +
    'is the record, and reads as before. ' +
    "A threshold shorter than the server's own is 422 VALIDATION_ERROR with `details.field` and " +
    '`details.min`. `dryRun: true` changes nothing and answers the counts the real run would ' +
    'report now, with up to 10 of the carts of each (`sample`, oldest first). ' +
    'Carts are read in pages, each changed on its own; one that could not be changed is counted in ' +
    "`failed` and tried again by the next run. Runs under the job's lease: 409 " +
    'CART_CLEANUP_RUNNING while the hourly run is under way, and nothing changes. Does what fits ' +
    'in the request; `unfinished: true` means the hourly run does the rest. A real run is audited.',
  deprecated: true,
  security: [{ adminCookie: [] }],
  request: { body: jsonContent(cartCleanupSchema, 'Thresholds, and whether to change nothing') },
  responses: {
    200: jsonContent(
      successBodySchema(
        z.object({
          abandoned: z.number().int(),
          expired: z.number().int(),
          deleted: z.number().int(),
          dryRun: z.boolean(),
          unfinished: z.boolean(),
          failed: z.number().int(),
          sample: z.object({
            abandoned: z.array(z.string()),
            expired: z.array(z.string()),
            deleted: z.array(z.string()),
          }),
        }),
      ),
      'How many moved - or, for a dry run, would move (`CartCleanupReportDto`)',
    ),
    ...unauthorised,
    ...forbidden,
    409: jsonContent(errorBodySchema, 'CART_CLEANUP_RUNNING: the hourly clean-up is running'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/wishlists/stats`,
  tags: ['Wishlist'],
  summary: 'Admin: most-wishlisted products and price-drop candidates',
  security: [{ adminCookie: [] }],
  responses: {
    200: jsonContent(successBodySchema(anyObject), 'Stats'),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

/* --------------------------------------------------------- public routes */

cartRouter.get('/cart', optionalAuth('CUSTOMER'), asyncHandler(cartController.get));
cartRouter.get('/cart/summary', optionalAuth('CUSTOMER'), asyncHandler(cartController.summary));

cartRouter.post(
  '/cart/items',
  ...guestGuard,
  // BC-5: one budget per shopper (customer, verified guest cart, else IP), not per carrier NAT.
  authRateLimit('cart-write', { keyBy: 'principal' }),
  idempotency('cart-add-item'),
  validate({ body: cartAddItemSchema }),
  asyncHandler(cartController.addItem),
);

cartRouter.patch(
  '/cart/items/:lineId',
  ...guestGuard,
  validate({ params: lineParamSchema, body: cartUpdateItemSchema }),
  asyncHandler(cartController.updateItem),
);

cartRouter.delete(
  '/cart/items/:lineId',
  ...guestGuard,
  validate({ params: lineParamSchema }),
  asyncHandler(cartController.removeItem),
);

cartRouter.post(
  '/cart/items/:lineId/save-for-later',
  ...guestGuard,
  validate({ params: lineParamSchema }),
  asyncHandler(cartController.saveState('SAVED_FOR_LATER')),
);

cartRouter.post(
  '/cart/items/:lineId/move-to-cart',
  ...guestGuard,
  validate({ params: lineParamSchema }),
  asyncHandler(cartController.saveState('IN_CART')),
);

cartRouter.post(
  '/cart/items/:lineId/move-to-wishlist',
  ...guestGuard,
  validate({ params: lineParamSchema, body: moveToWishlistSchema }),
  asyncHandler(cartController.moveToWishlist),
);

cartRouter.post(
  '/cart/reorder',
  ...guestGuard,
  validate({ body: cartReorderSchema }),
  asyncHandler(cartController.reorder),
);

cartRouter.delete('/cart', ...guestGuard, asyncHandler(cartController.clear));

cartRouter.put(
  '/cart/pincode',
  ...guestGuard,
  validate({ body: cartPincodeSchema }),
  asyncHandler(cartController.setPincode),
);

cartRouter.post(
  '/cart/coupon',
  ...guestGuard,
  authRateLimit('cart-coupon'),
  validate({ body: cartCouponSchema }),
  asyncHandler(cartController.applyCoupon),
);

cartRouter.delete('/cart/coupon', ...guestGuard, asyncHandler(cartController.removeCoupon));

cartRouter.post(
  '/cart/price-changes/acknowledge',
  ...guestGuard,
  validate({ body: cartAcknowledgePricesSchema }),
  asyncHandler(cartController.acknowledgePrices),
);

cartRouter.post(
  '/cart/validate',
  ...guestGuard,
  validate({ query: cartValidateQuerySchema }),
  asyncHandler(cartController.validate),
);

cartRouter.post(
  '/cart/merge',
  ...customerGuard,
  validate({ body: cartMergeSchema }),
  asyncHandler(cartController.merge),
);

/* wishlists */
cartRouter.get('/wishlists', optionalAuth('CUSTOMER'), asyncHandler(wishlistController.list));

cartRouter.get(
  '/wishlists/shared/:token',
  validate({ params: shareTokenParamSchema }),
  asyncHandler(wishlistController.shared),
);

cartRouter.post(
  '/wishlists',
  ...guestGuard,
  validate({ body: wishlistCreateSchema }),
  asyncHandler(wishlistController.create),
);

cartRouter.patch(
  '/wishlists/:id',
  ...guestGuard,
  validate({ params: idParamSchema, body: wishlistUpdateSchema }),
  asyncHandler(wishlistController.update),
);

cartRouter.delete(
  '/wishlists/:id',
  ...guestGuard,
  validate({ params: idParamSchema }),
  asyncHandler(wishlistController.remove),
);

cartRouter.post(
  '/wishlists/:id/items',
  ...guestGuard,
  validate({ params: idParamSchema, body: wishlistAddItemSchema }),
  asyncHandler(wishlistController.addItem),
);

cartRouter.patch(
  '/wishlists/:id/items/:itemId',
  ...guestGuard,
  validate({ params: wishlistItemParamSchema, body: wishlistUpdateItemSchema }),
  asyncHandler(wishlistController.updateItem),
);

cartRouter.delete(
  '/wishlists/:id/items/:itemId',
  ...guestGuard,
  validate({ params: wishlistItemParamSchema }),
  asyncHandler(wishlistController.removeItem),
);

cartRouter.post(
  '/wishlists/:id/items/:itemId/move-to-cart',
  ...guestGuard,
  validate({ params: wishlistItemParamSchema, body: wishlistMoveToCartSchema }),
  asyncHandler(wishlistController.moveToCart),
);

cartRouter.post(
  '/wishlists/:id/share',
  ...guestGuard,
  validate({ params: idParamSchema }),
  asyncHandler(wishlistController.share),
);

cartRouter.delete(
  '/wishlists/:id/share',
  ...guestGuard,
  validate({ params: idParamSchema }),
  asyncHandler(wishlistController.revokeShare),
);

/* addresses */
cartRouter.get('/me/addresses', authenticate('CUSTOMER'), asyncHandler(addressController.list));

cartRouter.get(
  '/me/addresses/:id',
  authenticate('CUSTOMER'),
  validate({ params: idParamSchema }),
  asyncHandler(addressController.get),
);

cartRouter.post(
  '/me/addresses',
  ...customerGuard,
  idempotency('address-create'),
  validate({ body: addressCreateSchema }),
  asyncHandler(addressController.create),
);

cartRouter.patch(
  '/me/addresses/:id',
  ...customerGuard,
  validate({ params: idParamSchema, body: addressUpdateSchema }),
  asyncHandler(addressController.update),
);

cartRouter.delete(
  '/me/addresses/:id',
  ...customerGuard,
  validate({ params: idParamSchema }),
  asyncHandler(addressController.remove),
);

cartRouter.post(
  '/me/addresses/:id/default',
  ...customerGuard,
  validate({ params: idParamSchema, query: addressDefaultQuerySchema }),
  asyncHandler(addressController.setDefault),
);

cartRouter.get(
  '/addresses/pincode/:pincode',
  authRateLimit('pincode-lookup'),
  validate({ params: pincodeParamLookupSchema }),
  asyncHandler(addressController.lookupPincode),
);

/* recently viewed */
cartRouter.get(
  '/me/recently-viewed',
  optionalAuth('CUSTOMER'),
  validate({ query: recentlyViewedQuerySchema }),
  asyncHandler(recentlyViewedController.list),
);

cartRouter.delete(
  '/me/recently-viewed',
  ...guestGuard,
  asyncHandler(recentlyViewedController.clear),
);

cartRouter.post(
  '/me/recently-viewed',
  ...guestGuard,
  // BC-5: one budget per shopper (customer, verified guest cart, else IP), like the view beacon.
  authRateLimit('recently-viewed', { keyBy: 'principal' }),
  validate({ body: recentlyViewedRecordSchema }),
  asyncHandler(recentlyViewedController.record),
);

/* ---------------------------------------------------------- admin routes */

adminCartRouter.get(
  '/carts/stats',
  authenticate('ADMIN'),
  requirePermission('order.customer.read'),
  asyncHandler(adminCartController.stats),
);

adminCartRouter.get(
  '/carts',
  authenticate('ADMIN'),
  requirePermission('order.customer.read'),
  validate({ query: adminCartListQuerySchema }),
  asyncHandler(adminCartController.list),
);

// DEPRECATED (A-172, D12): `POST /admin/jobs` with kind `carts.cleanup` replaces it; it keeps its
// status codes and shape until the admin's final pass (Phase 8).
adminCartRouter.post(
  '/carts/cleanup',
  ...adminGuard,
  requirePermission('order.customer.update'),
  validate({ body: cartCleanupSchema }),
  asyncHandler(adminCartController.cleanup),
);

adminCartRouter.get(
  '/carts/:id',
  authenticate('ADMIN'),
  requirePermission('order.customer.read'),
  validate({ params: idParamSchema }),
  asyncHandler(adminCartController.detail),
);

adminCartRouter.get(
  '/wishlists/stats',
  authenticate('ADMIN'),
  requirePermission('order.customer.read'),
  asyncHandler(adminCartController.wishlistStats),
);

adminCartRouter.get(
  '/customers/:id/cart',
  authenticate('ADMIN'),
  requirePermission('order.customer.read'),
  validate({ params: idParamSchema }),
  asyncHandler(adminCartController.customerCart),
);
