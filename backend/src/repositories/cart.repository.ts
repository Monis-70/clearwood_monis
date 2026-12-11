import type { Address, CartItem, Prisma, RecentlyViewed } from '@prisma/client';

import type { CartStatus } from '@shared/enums';
import type { AdminCartListQuery } from '@shared/schemas/cart';

import { prisma } from '../config/prisma';

import { notDeleted, orderBy, pageResult, skipTake, type PageResult } from './helpers';

/** R1 — Prompt 8 reaches Prisma only through this file. */

const withItems = {
  items: { orderBy: [{ position: 'asc' as const }, { createdAt: 'asc' as const }] },
} satisfies Prisma.CartInclude;

export type CartWithItems = Prisma.CartGetPayload<{ include: typeof withItems }>;

/** A-095 - a line's snapshot: the price its next price change is measured from. */
export interface SeenLine {
  id: string;
  lastUnitPricePaise: number;
  lastTotalPaise: number;
}

/** A-095 - the cart's last quote, as the shopper was shown it after a write of theirs. */
export interface QuoteSeen {
  lastQuotedTotalPaise: number;
  lastQuoteContextHash: string;
  lastQuotedAt: Date;
}

/** A-097 - what a cart write's limits are decided on, per line (A-094: and its canonical key). */
export interface LineRow {
  id: string;
  lineKey: string;
  productId: string;
  variantId: string | null;
  qty: number;
  saveState: string;
  position: number;
  productNameSnapshot: string;
  selectedOptionsJson: string | null;
  customizationJson: string | null;
}

const ADMIN_SORTABLE = [
  'lastActivityAt',
  'createdAt',
  'lastQuotedTotalPaise',
  'itemCount',
  'quantityTotal',
] as const;

/**
 * A-051 - the statuses of a cart that is still its owner's: ACTIVE, and ABANDONED (idle, marked by
 * the clean-up, and kept with its owner key). The owner's next write makes it ACTIVE again.
 */
export const OWNED_CART_STATUSES = ['ACTIVE', 'ABANDONED'] as const satisfies readonly CartStatus[];

/**
 * S8 - the statuses of a cart no one can open once it holds no owner key: EXPIRED, MERGED into an
 * account at sign-in, or ABANDONED and unlinked when its account was closed - a guest's (no
 * customer) - and CONVERTED, anyone's: its order is the record of what was bought (A-254).
 */
export const FINISHED_CART_STATUSES = [
  'EXPIRED',
  'MERGED',
  'ABANDONED',
  'CONVERTED',
] as const satisfies readonly CartStatus[];

/**
 * S8 - whether a cart is one no one can open any more, as the clean-up deletes them: finished, with
 * no owner key, and a guest's unless it was converted (a customer's converted cart is history the
 * order holds; any other cart of a customer's stays theirs while the account is open).
 */
export function isPastUse(cart: {
  status: string;
  customerId: string | null;
  activeOwnerKey: string | null;
}): boolean {
  return (
    (FINISHED_CART_STATUSES as readonly string[]).includes(cart.status) &&
    cart.activeOwnerKey === null &&
    (cart.customerId === null || cart.status === 'CONVERTED')
  );
}

/** A-116 - what the clean-up decides a cart on. */
const IDLE_CART = {
  id: true,
  status: true,
  customerId: true,
  sessionId: true,
  activeOwnerKey: true,
  itemCount: true,
  lastActivityAt: true,
  updatedAt: true,
} satisfies Prisma.CartSelect;

export type IdleCart = Prisma.CartGetPayload<{ select: typeof IDLE_CART }>;

/** A-116 - where the clean-up's next page starts: after this cart, in `(lastActivityAt, id)`. */
export interface CartCursor {
  at: Date;
  id: string;
}

export const cartRepository = {
  /** The owner's cart: ACTIVE, or ABANDONED and still theirs (A-051); the key is unique. */
  findActiveByOwnerKey(activeOwnerKey: string): Promise<CartWithItems | null> {
    return prisma.cart.findFirst({ where: { activeOwnerKey }, include: withItems });
  },

  findById(id: string): Promise<CartWithItems | null> {
    return prisma.cart.findUnique({ where: { id }, include: withItems });
  },

  /**
   * Relies on the unique index over `activeOwnerKey`: two concurrent first requests both try to
   * insert, exactly one wins, and the loser is told so via P2002 rather than creating a twin.
   */
  create(data: {
    customerId: string | null;
    sessionId: string | null;
    activeOwnerKey: string;
    channel: string;
    expiresAt: Date;
  }): Promise<CartWithItems> {
    return prisma.cart.create({
      data: { ...data, status: 'ACTIVE', lastActivityAt: new Date() },
      include: withItems,
    });
  },

  /**
   * A-092 - the cart's one writer. In the caller's transaction it moves the version (and the
   * activity clock) of the owner's cart, at `expectedVersion` when the shopper named one
   * (`If-Match`), and holds the row to the commit: every write to a cart's lines and fields queues
   * here, so two never interleave (A-096) and a write from a stale version lands nowhere. A-051: an
   * ABANDONED cart that still holds its owner's key is theirs, and the write makes it ACTIVE again.
   * False: another write moved the version first, or the cart was merged, converted or retired
   * meanwhile.
   */
  async claim(
    id: string,
    expectedVersion: number | null,
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    const { count } = await tx.cart.updateMany({
      where: {
        id,
        status: { in: [...OWNED_CART_STATUSES] },
        activeOwnerKey: { not: null },
        ...(expectedVersion === null ? {} : { version: expectedVersion }),
      },
      data: { status: 'ACTIVE', version: { increment: 1 }, lastActivityAt: new Date() },
    });
    return count > 0;
  },

  async currentVersion(id: string, client: Prisma.TransactionClient = prisma): Promise<number> {
    const row = await client.cart.findUnique({ where: { id }, select: { version: true } });
    return row?.version ?? 0;
  },

  /**
   * A-096's class - holds the cart's row to the caller's commit without moving its version (a
   * checkout opening is not a change to the cart): what is decided for the cart under it, such as
   * its one open checkout session, is decided by one request at a time.
   */
  async lockRow(id: string, tx: Prisma.TransactionClient): Promise<void> {
    await tx.$queryRaw`SELECT id FROM Cart WHERE id = ${id} FOR UPDATE`;
  },

  /**
   * A-093 - the source of a merge, taken in the merge's transaction: to MERGED (releasing its owner
   * key) only while it is still its owner's - ACTIVE, or ABANDONED with its key (A-051) - so of two
   * merges of one guest cart one takes it.
   */
  async retireInto(id: string, intoId: string, tx: Prisma.TransactionClient): Promise<boolean> {
    const { count } = await tx.cart.updateMany({
      where: { id, status: { in: [...OWNED_CART_STATUSES] }, activeOwnerKey: { not: null } },
      data: { status: 'MERGED', activeOwnerKey: null, mergedIntoCartId: intoId },
    });
    return count > 0;
  },

  /** Every line of a cart, whole, read in the caller's transaction. */
  itemsOf(cartId: string, tx: Prisma.TransactionClient): Promise<CartItem[]> {
    return tx.cartItem.findMany({
      where: { cartId },
      orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
    });
  },

  /** A field of a cart the caller claimed (`claim`); the claim moved the version. */
  async updateCart(
    id: string,
    data: Prisma.CartUpdateInput,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    await tx.cart.update({ where: { id }, data });
  },

  /**
  /**
   * A-114 - a guest came back without changing the cart: `updatedAt` only, so the visit never
   * resets the abandoned-cart clock (`lastActivityAt`).
   */
  async markSeen(id: string): Promise<void> {
    await prisma.cart.updateMany({ where: { id }, data: { updatedAt: new Date() } });
  },

  /**
   * A-095 - the prices the shopper was shown after a write of theirs: the cart's last quote and the
   * snapshot each line's next price change is measured from, together. The cart row first, then
   * its lines: the order every cart write takes its locks in, so two never deadlock.
   */
  async rememberQuote(
    cartId: string,
    lines: SeenLine[],
    quote: QuoteSeen,
    client?: Prisma.TransactionClient,
  ): Promise<void> {
    if (client) {
      await client.cart.update({ where: { id: cartId }, data: quote });
      for (const { id, ...data } of lines) {
        await client.cartItem.updateMany({ where: { id, cartId }, data });
      }
      return;
    }

    await prisma.$transaction([
      prisma.cart.update({ where: { id: cartId }, data: { ...quote, lastActivityAt: new Date() } }),
      ...lines.map(({ id, ...data }) =>
        prisma.cartItem.updateMany({ where: { id, cartId }, data }),
      ),
    ]);
  },

  /** The cart's counts, in the transaction of the write that changed its lines (after `claim`). */
  async recount(
    id: string,
    client: Prisma.TransactionClient = prisma,
  ): Promise<{ itemCount: number; quantityTotal: number }> {
    const items = await client.cartItem.findMany({
      where: { cartId: id, saveState: 'IN_CART' },
      select: { qty: true },
    });

    const counts = {
      itemCount: items.length,
      quantityTotal: items.reduce((total, item) => total + item.qty, 0),
    };

    await client.cart.update({ where: { id }, data: counts });
    return counts;
  },

  findItem(
    cartId: string,
    lineId: string,
    client: Prisma.TransactionClient = prisma,
  ): Promise<CartItem | null> {
    return client.cartItem.findFirst({ where: { id: lineId, cartId } });
  },

  /** A-097 - every line of a cart, read under its claim: what a write's limits are decided on. */
  linesOf(cartId: string, tx: Prisma.TransactionClient): Promise<LineRow[]> {
    return tx.cartItem.findMany({
      where: { cartId },
      select: {
        id: true,
        lineKey: true,
        productId: true,
        variantId: true,
        qty: true,
        saveState: true,
        position: true,
        productNameSnapshot: true,
        selectedOptionsJson: true,
        customizationJson: true,
      },
    });
  },

  createItem(data: Prisma.CartItemUncheckedCreateInput, tx: Prisma.TransactionClient) {
    return tx.cartItem.create({ data });
  },

  updateItem(
    id: string,
    data: Prisma.CartItemUpdateInput,
    client: Prisma.TransactionClient = prisma,
  ): Promise<CartItem> {
    return client.cartItem.update({ where: { id }, data });
  },

  async removeItem(id: string, client: Prisma.TransactionClient = prisma): Promise<void> {
    await client.cartItem.delete({ where: { id } });
  },

  /** A fix planned from an earlier read: a line another write removed meanwhile is left alone. */
  async removeLine(cartId: string, lineId: string, tx: Prisma.TransactionClient): Promise<void> {
    await tx.cartItem.deleteMany({ where: { id: lineId, cartId } });
  },

  async setLineQty(
    cartId: string,
    lineId: string,
    qty: number,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    await tx.cartItem.updateMany({ where: { id: lineId, cartId }, data: { qty } });
  },

  async removeAllItems(cartId: string, client: Prisma.TransactionClient = prisma): Promise<number> {
    const { count } = await client.cartItem.deleteMany({ where: { cartId } });
    return count;
  },

  async reposition(
    cartId: string,
    items: { lineId: string; position: number }[],
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    for (const item of items) {
      await tx.cartItem.updateMany({
        where: { id: item.lineId, cartId },
        data: { position: item.position },
      });
    }
    return items.length;
  },

  /* --------------------------------------------------------------- events */

  /** Returns the event's id: a cart add's counter is keyed on it (A-129). */
  async recordEvent(
    cartId: string,
    type: string,
    payload?: Record<string, unknown>,
    client: Prisma.TransactionClient = prisma,
  ): Promise<string> {
    const event = await client.cartEvent.create({
      data: { cartId, type, payloadJson: payload ? JSON.stringify(payload) : null },
      select: { id: true },
    });
    return event.id;
  },

  findEvents(cartId: string, take = 50) {
    return prisma.cartEvent.findMany({
      where: { cartId },
      orderBy: { createdAt: 'desc' },
      take,
    });
  },

  /* ------------------------------------------------------------- lifecycle */

  /**
   * A-116 - one page of the carts in `status` untouched since `idleBefore`, oldest first, starting
   * just after `after` (the last cart of the previous page): through `(status, lastActivityAt)`, to
   * which InnoDB appends the id. A page reads on from where the last one stopped, so carts the
   * clean-up leaves as they are (empty, a customer's, a guest still visiting) never hold back the
   * ones behind them, and no statement reads more than `take` rows.
   */
  idlePage(
    status: CartStatus,
    idleBefore: Date,
    after: CartCursor | null,
    take: number,
  ): Promise<IdleCart[]> {
    return prisma.cart.findMany({
      where: {
        status,
        lastActivityAt: { lt: idleBefore, ...(after ? { gte: after.at } : {}) },
        ...(after ? { OR: [{ lastActivityAt: { gt: after.at } }, { id: { gt: after.id } }] } : {}),
      },
      select: IDLE_CART,
      orderBy: [{ lastActivityAt: 'asc' }, { id: 'asc' }],
      take,
    });
  },

  /**
   * A-051 - an idle cart marked ABANDONED, with its event, in one transaction: only while it is
   * still ACTIVE, holds lines and is untouched since `idleBefore`, so a cart its owner wrote after
   * the clean-up read it is left alone. It stays its owner's: the key is kept, and their next write
   * (`claim`) makes it ACTIVE again. `version` is kept (nothing the shopper sees changed) and so is
   * `updatedAt`, a guest's activity (A-114): a status the clean-up sets is not the shopper's doing.
   * False when the cart no longer qualified.
   */
  async markAbandoned(id: string, idleBefore: Date): Promise<boolean> {
    return prisma.$transaction(async (tx) => {
      const changed = await tx.$executeRaw`
        UPDATE Cart SET status = 'ABANDONED'
        WHERE id = ${id} AND status = 'ACTIVE' AND itemCount > 0
          AND lastActivityAt < ${idleBefore}`;
      if (changed !== 1) return false;
      await cartRepository.recordEvent(id, 'ABANDONED', { since: idleBefore.toISOString() }, tx);
      return true;
    });
  },

  /**
   * A-051 - a guest's cart no browser can open any more marked EXPIRED, with its event, in one
   * transaction, its owner key released: only a guest's (a customer's cart never expires because it
   * is idle) that is still its owner's and unchanged since `idleBefore`. The caller has found that
   * nothing else of its session was stored since then either (`liveGuestSessions`). `updatedAt` is
   * kept, as by `markAbandoned`.
   */
  async markExpired(id: string, idleBefore: Date): Promise<boolean> {
    return prisma.$transaction(async (tx) => {
      const changed = await tx.$executeRaw`
        UPDATE Cart SET status = 'EXPIRED', activeOwnerKey = NULL
        WHERE id = ${id} AND status IN ('ACTIVE', 'ABANDONED') AND customerId IS NULL
          AND activeOwnerKey IS NOT NULL AND updatedAt < ${idleBefore}`;
      if (changed !== 1) return false;
      await cartRepository.recordEvent(id, 'EXPIRED', {}, tx);
      return true;
    });
  },

  /**
   * The cart an order was placed from becomes its history, its owner key released - an idle one
   * too (A-051: ABANDONED is still its owner's cart). False when it was converted already.
   */
  async markConverted(id: string, orderId: string): Promise<boolean> {
    const { count } = await prisma.cart.updateMany({
      where: { id, status: { in: [...OWNED_CART_STATUSES] } },
      data: { status: 'CONVERTED', convertedOrderId: orderId, activeOwnerKey: null },
    });
    return count > 0;
  },

  /**
   * S8 - a cart no one can open any more (`isPastUse`: finished, no owner key, a guest's unless
   * converted) deleted with its lines and events (the foreign keys cascade), only while it is
   * unchanged since `before`. A converted cart's order holds its own lines and addresses and points
   * at the cart by a plain column, so the order reads as it did (A-254). False when the cart no
   * longer qualified.
   */
  async deleteFinished(id: string, before: Date): Promise<boolean> {
    const { count } = await prisma.cart.deleteMany({
      where: {
        id,
        status: { in: [...FINISHED_CART_STATUSES] },
        activeOwnerKey: null,
        OR: [{ customerId: null }, { status: 'CONVERTED' }],
        updatedAt: { lt: before },
      },
    });
    return count > 0;
  },

  /* ----------------------------------------------------------------- admin */

  /**
   * `abandonedBefore` is when a cart's last change makes it abandoned (A-168: the clean-up's
   * threshold, `CART_ABANDON_AFTER_HOURS`, never a figure of its own). Every filter given holds
   * together: "abandoned" with `updatedSince`, or with a `status`, narrows, never replaces.
   */
  async listForAdmin(
    query: AdminCartListQuery,
    abandonedBefore: Date,
  ): Promise<PageResult<CartWithItems>> {
    const where: Prisma.CartWhereInput = {
      AND: [
        query.status ? { status: query.status } : {},
        query.hasCustomer === undefined
          ? {}
          : query.hasCustomer
            ? { customerId: { not: null } }
            : { customerId: null },
        query.abandoned ? { status: 'ACTIVE', lastActivityAt: { lt: abandonedBefore } } : {},
        query.valueMin ? { lastQuotedTotalPaise: { gte: query.valueMin } } : {},
        query.updatedSince ? { lastActivityAt: { gte: query.updatedSince } } : {},
        query.q
          ? {
              OR: [
                { id: query.q },
                { couponCode: { contains: query.q } },
                { pincode: { contains: query.q } },
              ],
            }
          : {},
      ],
    };

    const [items, total] = await Promise.all([
      prisma.cart.findMany({
        where,
        ...skipTake(query),
        include: withItems,
        orderBy: orderBy(query.sort, query.order, ADMIN_SORTABLE, [{ lastActivityAt: 'desc' }]),
      }),
      prisma.cart.count({ where }),
    ]);

    return pageResult(items, total, query);
  },

  countByStatus(): Promise<{ status: string; count: number }[]> {
    return prisma.cart
      .groupBy({ by: ['status'], _count: { _all: true } })
      .then((rows) => rows.map((row) => ({ status: row.status, count: row._count._all })));
  },

  async valueStats(): Promise<{ activeValuePaise: number; averageValuePaise: number }> {
    const aggregate = await prisma.cart.aggregate({
      where: { status: 'ACTIVE', lastQuotedTotalPaise: { not: null } },
      _sum: { lastQuotedTotalPaise: true },
      _avg: { lastQuotedTotalPaise: true },
    });

    return {
      activeValuePaise: aggregate._sum.lastQuotedTotalPaise ?? 0,
      averageValuePaise: Math.round(aggregate._avg.lastQuotedTotalPaise ?? 0),
    };
  },

  async topAbandonedProducts(take: number) {
    const rows = await prisma.cartItem.groupBy({
      by: ['productId'],
      where: { cart: { status: { in: ['ABANDONED', 'EXPIRED'] } } },
      _count: { _all: true },
      _sum: { qty: true },
      orderBy: { _count: { productId: 'desc' } },
      take,
    });

    const products = await prisma.product.findMany({
      where: { id: { in: rows.map((row) => row.productId) } },
      select: { id: true, name: true, sku: true },
    });
    const byId = new Map(products.map((product) => [product.id, product]));

    return rows.map((row) => ({
      productId: row.productId,
      name: byId.get(row.productId)?.name ?? 'Deleted product',
      sku: byId.get(row.productId)?.sku ?? '',
      carts: row._count._all,
      quantity: row._sum.qty ?? 0,
    }));
  },

  findCustomers(ids: string[]) {
    return prisma.customer.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true, email: true, phone: true },
    });
  },

  /* ------------------------------------------------------------ validation */

  findProductFacts(ids: string[], client: Prisma.TransactionClient = prisma) {
    return client.product.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        name: true,
        slug: true,
        status: true,
        visibility: true,
        publishedAt: true,
        deletedAt: true,
        minOrderQty: true,
        maxOrderQty: true,
        isMadeToOrder: true,
        leadTimeDays: true,
        allowCustomization: true,
        manufacturedInHouse: true,
      },
    });
  },

  /** Availability is READ here and nowhere reserved: reservation belongs to Prompt 9. */
  findVariantFacts(ids: string[], client: Prisma.TransactionClient = prisma) {
    if (ids.length === 0) return Promise.resolve([]);

    return client.productVariant.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        productId: true,
        sku: true,
        name: true,
        stockQty: true,
        reservedQty: true,
        allowBackorder: true,
        isActive: true,
        deletedAt: true,
        leadTimeDays: true,
      },
    });
  },

  findAttributeValues(ids: string[]) {
    if (ids.length === 0) return Promise.resolve([]);

    return prisma.attributeValue.findMany({
      where: { id: { in: ids } },
      include: { attribute: { select: { id: true, code: true, name: true } } },
    });
  },

  /** The option values each variant really carries (A-006), for every variant asked, in one read. */
  findVariantOptionIds(variantIds: string[]) {
    if (variantIds.length === 0) return Promise.resolve([]);

    return prisma.variantAttributeValue.findMany({
      where: { variantId: { in: variantIds } },
      select: { variantId: true, attributeValueId: true },
    });
  },
};

/* --------------------------------------------------------------- wishlist */

/**
 * A-097's class (S3) - what a customer may keep only so many of (lists, addresses) is counted under
 * a lock on the customer's row, held to the commit of the write that adds one: two such writes for
 * the last place queue here, and the second counts what the first added.
 */
async function lockCustomerRow(customerId: string, tx: Prisma.TransactionClient): Promise<void> {
  await tx.$queryRaw`SELECT id FROM Customer WHERE id = ${customerId} FOR UPDATE`;
}

const withWishlistItems = {
  items: { orderBy: [{ position: 'asc' as const }, { addedAt: 'asc' as const }] },
} satisfies Prisma.WishlistInclude;

export type WishlistWithItems = Prisma.WishlistGetPayload<{ include: typeof withWishlistItems }>;

export const wishlistRepository = {
  findForOwner(owner: {
    customerId: string | null;
    sessionId: string | null;
  }): Promise<WishlistWithItems[]> {
    return prisma.wishlist.findMany({
      where: {
        ...notDeleted,
        ...(owner.customerId ? { customerId: owner.customerId } : { sessionId: owner.sessionId }),
      },
      include: withWishlistItems,
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
    });
  },

  findById(id: string): Promise<WishlistWithItems | null> {
    return prisma.wishlist.findFirst({ where: { id, ...notDeleted }, include: withWishlistItems });
  },

  findByToken(shareToken: string): Promise<WishlistWithItems | null> {
    return prisma.wishlist.findFirst({
      where: { shareToken, isPublic: true, ...notDeleted },
      include: withWishlistItems,
    });
  },

  create(
    data: Prisma.WishlistUncheckedCreateInput,
    client: Prisma.TransactionClient = prisma,
  ): Promise<WishlistWithItems> {
    return client.wishlist.create({ data, include: withWishlistItems });
  },

  async update(id: string, data: Prisma.WishlistUpdateInput): Promise<void> {
    await prisma.wishlist.update({ where: { id }, data });
  },

  /**
   * A-092's class - the owner's edit, made from the version they saw: it claims that version, so of
   * two edits made from one version exactly one lands. False when another write moved the version
   * first, or the list was deleted meanwhile.
   */
  async updateFromVersion(
    id: string,
    version: number,
    data: Prisma.WishlistUpdateManyMutationInput,
  ): Promise<boolean> {
    const { count } = await prisma.wishlist.updateMany({
      where: { id, version, ...notDeleted },
      data: { ...data, version: { increment: 1 } },
    });
    return count > 0;
  },

  /** A-114 - a guest read their lists: `updatedAt` only, never the `version` a writer compares. */
  async markSeen(id: string): Promise<void> {
    await prisma.wishlist.updateMany({ where: { id }, data: { updatedAt: new Date() } });
  },

  /**
   * A-096's class - a list shared: `token` is stored only when the list has no link yet (a
   * predicated write, so of two shares at once the second keeps the first's link), and the list is
   * public, its version moved, in the same transaction. The caller reads back the link it has.
   */
  async share(id: string, token: string): Promise<void> {
    await prisma.$transaction([
      prisma.wishlist.updateMany({
        where: { id, shareToken: null, ...notDeleted },
        data: { shareToken: token },
      }),
      prisma.wishlist.updateMany({
        where: { id, ...notDeleted },
        data: { isPublic: true, version: { increment: 1 } },
      }),
    ]);
  },

  /**
   * A-096 - writes to one list's items queue on the list row (held to the commit): of two
   * simultaneous saves of one product the second finds the first's item, never a duplicate key.
   */
  async lock(id: string, tx: Prisma.TransactionClient): Promise<void> {
    await tx.$queryRaw`SELECT id FROM Wishlist WHERE id = ${id} FOR UPDATE`;
  },

  async softDelete(id: string, client: Prisma.TransactionClient = prisma): Promise<void> {
    await client.wishlist.update({
      where: { id },
      data: { deletedAt: new Date(), shareToken: null, isPublic: false },
    });
  },

  findItem(wishlistId: string, itemId: string) {
    return prisma.wishlistItem.findFirst({ where: { id: itemId, wishlistId } });
  },

  findItemByKey(wishlistId: string, lineKey: string, client: Prisma.TransactionClient = prisma) {
    return client.wishlistItem.findUnique({
      where: { wishlistId_lineKey: { wishlistId, lineKey } },
    });
  },

  /** A-097's class - what a save's item cap is decided on, read under the list's lock. */
  countItems(wishlistId: string, client: Prisma.TransactionClient = prisma): Promise<number> {
    return client.wishlistItem.count({ where: { wishlistId } });
  },

  upsertItem(
    wishlistId: string,
    lineKey: string,
    create: Omit<Prisma.WishlistItemUncheckedCreateInput, 'wishlistId' | 'lineKey'>,
    client: Prisma.TransactionClient = prisma,
  ) {
    return client.wishlistItem.upsert({
      where: { wishlistId_lineKey: { wishlistId, lineKey } },
      create: { wishlistId, lineKey, ...create },
      update: {
        ...(create.priority === undefined ? {} : { priority: create.priority }),
        ...(create.note === undefined ? {} : { note: create.note }),
      },
    });
  },

  updateItem(id: string, data: Prisma.WishlistItemUpdateInput) {
    return prisma.wishlistItem.update({ where: { id }, data });
  },

  async removeItem(id: string, client: Prisma.TransactionClient = prisma): Promise<void> {
    await client.wishlistItem.delete({ where: { id } });
  },

  /** The products a list holds (what its deletion takes off their wishlist counts). */
  async productIdsOn(
    wishlistId: string,
    client: Prisma.TransactionClient = prisma,
  ): Promise<string[]> {
    const rows = await client.wishlistItem.findMany({
      where: { wishlistId },
      select: { productId: true },
      distinct: ['productId'],
    });
    return rows.map((row) => row.productId);
  },

  async recount(wishlistId: string, client: Prisma.TransactionClient = prisma): Promise<number> {
    const itemCount = await client.wishlistItem.count({ where: { wishlistId } });
    await client.wishlist.update({ where: { id: wishlistId }, data: { itemCount } });
    return itemCount;
  },

  async countLists(customerId: string, client: Prisma.TransactionClient = prisma): Promise<number> {
    return client.wishlist.count({ where: { customerId, ...notDeleted } });
  },

  /** A-097's class - a customer's list creates queue on the customer's row (`lockCustomerRow`). */
  lockCustomer(customerId: string, tx: Prisma.TransactionClient): Promise<void> {
    return lockCustomerRow(customerId, tx);
  },

  /* ----------------------------------------------------------------- admin */

  /** A-168 - what live lists hold: an item on a deleted (or merged-away) list counts for nothing. */
  async mostWishlisted(take: number) {
    const rows = await prisma.wishlistItem.groupBy({
      by: ['productId'],
      where: { wishlist: notDeleted },
      _count: { _all: true },
      orderBy: { _count: { productId: 'desc' } },
      take,
    });

    const products = await prisma.product.findMany({
      where: { id: { in: rows.map((row) => row.productId) } },
      select: { id: true, name: true, sku: true },
    });
    const byId = new Map(products.map((product) => [product.id, product]));

    return rows.map((row) => ({
      productId: row.productId,
      name: byId.get(row.productId)?.name ?? 'Deleted product',
      sku: byId.get(row.productId)?.sku ?? '',
      count: row._count._all,
    }));
  },

  /** A-168's class - a price drop is watched by the items of live lists only. */
  findPriceDropCandidates(take: number) {
    return prisma.wishlistItem.findMany({
      where: { lastSeenPricePaise: { not: null }, wishlist: notDeleted },
      orderBy: { addedPricePaise: 'desc' },
      take,
    });
  },

  async totals(): Promise<{ lists: number; items: number; publicLists: number }> {
    const [lists, items, publicLists] = await Promise.all([
      prisma.wishlist.count({ where: notDeleted }),
      prisma.wishlistItem.count({ where: { wishlist: notDeleted } }),
      prisma.wishlist.count({ where: { ...notDeleted, isPublic: true } }),
    ]);
    return { lists, items, publicLists };
  },
};

/* ---------------------------------------------------------------- address */

export const addressRepository = {
  /** Always scoped by customer: an id from the client is never trusted on its own. */
  findForCustomer(customerId: string): Promise<Address[]> {
    return prisma.address.findMany({
      where: { customerId, ...notDeleted },
      orderBy: [{ isDefaultShipping: 'desc' }, { createdAt: 'desc' }],
    });
  },

  findOwned(customerId: string, id: string): Promise<Address | null> {
    return prisma.address.findFirst({ where: { id, customerId, ...notDeleted } });
  },

  count(customerId: string, client: Prisma.TransactionClient = prisma): Promise<number> {
    return client.address.count({ where: { customerId, ...notDeleted } });
  },

  /** A-097's class - a customer's address saves queue on the customer's row (`lockCustomerRow`). */
  lockCustomer(customerId: string, tx: Prisma.TransactionClient): Promise<void> {
    return lockCustomerRow(customerId, tx);
  },

  create(
    data: Prisma.AddressUncheckedCreateInput,
    client: Prisma.TransactionClient = prisma,
  ): Promise<Address> {
    return client.address.create({ data });
  },

  /**
   * A-092's class - the customer's edit, made from the version they saw: it claims that version, so
   * of two edits made from one version exactly one lands. False when another edit moved the version
   * first, or the address was deleted meanwhile.
   */
  async updateFromVersion(
    customerId: string,
    id: string,
    version: number,
    data: Prisma.AddressUpdateManyMutationInput,
  ): Promise<boolean> {
    const { count } = await prisma.address.updateMany({
      where: { id, customerId, version, ...notDeleted },
      data: { ...data, version: { increment: 1 } },
    });
    return count > 0;
  },

  async softDelete(id: string): Promise<void> {
    await prisma.address.update({
      where: { id },
      data: { deletedAt: new Date(), isDefaultShipping: false, isDefaultBilling: false },
    });
  },

  /** One default per usage, demoted and promoted inside a single transaction. */
  async setDefault(
    customerId: string,
    id: string,
    usage: 'SHIPPING' | 'BILLING' | 'BOTH',
  ): Promise<void> {
    const shipping = usage === 'SHIPPING' || usage === 'BOTH';
    const billing = usage === 'BILLING' || usage === 'BOTH';

    await prisma.$transaction(async (tx) => {
      if (shipping) {
        await tx.address.updateMany({
          where: { customerId, ...notDeleted },
          data: { isDefaultShipping: false },
        });
      }
      if (billing) {
        await tx.address.updateMany({
          where: { customerId, ...notDeleted },
          data: { isDefaultBilling: false },
        });
      }

      await tx.address.update({
        where: { id },
        data: {
          ...(shipping ? { isDefaultShipping: true } : {}),
          ...(billing ? { isDefaultBilling: true } : {}),
        },
      });

      if (shipping) {
        await tx.customer.update({ where: { id: customerId }, data: { defaultAddressId: id } });
      }
    });
  },

  async clearCustomerDefault(customerId: string, addressId: string): Promise<void> {
    await prisma.customer.updateMany({
      where: { id: customerId, defaultAddressId: addressId },
      data: { defaultAddressId: null },
    });
  },

  findPincode(pincode: string) {
    return prisma.shippingPincode.findUnique({
      where: { pincode },
      include: { zone: { select: { code: true, name: true } } },
    });
  },
};

/* -------------------------------------------------------- recently viewed */

export const recentlyViewedRepository = {
  findForOwner(
    owner: { customerId: string | null; sessionId: string | null },
    take: number,
  ): Promise<RecentlyViewed[]> {
    return prisma.recentlyViewed.findMany({
      where: owner.customerId ? { customerId: owner.customerId } : { sessionId: owner.sessionId },
      orderBy: { viewedAt: 'desc' },
      take,
    });
  },

  /**
   * One row per (owner, product), counted. A-096: on MySQL Prisma emulates the upsert (a read, then
   * an insert), so of two simultaneous first views one meets the other's row at the unique key; it
   * reads again and counts itself on that row instead of failing the view.
   */
  async record(
    owner: { customerId: string | null; sessionId: string | null },
    productId: string,
    variantId: string | null,
  ): Promise<void> {
    const where = owner.customerId
      ? { customerId_productId: { customerId: owner.customerId, productId } }
      : { sessionId_productId: { sessionId: owner.sessionId!, productId } };

    for (let attempt = 1; ; attempt += 1) {
      try {
        await prisma.recentlyViewed.upsert({
          where,
          create: {
            customerId: owner.customerId,
            sessionId: owner.sessionId,
            productId,
            variantId,
            viewedAt: new Date(),
          },
          update: { viewCount: { increment: 1 }, viewedAt: new Date(), variantId },
        });
        return;
      } catch (error) {
        if ((error as { code?: string }).code !== 'P2002' || attempt >= 3) throw error;
      }
    }
  },

  /** Keeps the newest N rows for an owner and drops the rest. */
  async trim(
    owner: { customerId: string | null; sessionId: string | null },
    keep: number,
  ): Promise<number> {
    const scope = owner.customerId
      ? { customerId: owner.customerId }
      : { sessionId: owner.sessionId };

    const rows = await prisma.recentlyViewed.findMany({
      where: scope,
      orderBy: { viewedAt: 'desc' },
      select: { id: true },
      skip: keep,
    });

    if (rows.length === 0) return 0;

    const { count } = await prisma.recentlyViewed.deleteMany({
      where: { id: { in: rows.map((row) => row.id) } },
    });
    return count;
  },

  async clear(owner: { customerId: string | null; sessionId: string | null }): Promise<number> {
    const { count } = await prisma.recentlyViewed.deleteMany({
      where: owner.customerId ? { customerId: owner.customerId } : { sessionId: owner.sessionId },
    });
    return count;
  },

  findBySession(sessionId: string): Promise<RecentlyViewed[]> {
    return prisma.recentlyViewed.findMany({ where: { sessionId } });
  },

  /**
   * A guest's view moved to the account at sign-in. False when another merge took it first; a
   * product the account viewed too is a unique clash (P2002), for `foldInto`.
   */
  async reassign(id: string, customerId: string): Promise<boolean> {
    const { count } = await prisma.recentlyViewed.updateMany({
      where: { id, customerId: null },
      data: { customerId, sessionId: null },
    });
    return count > 0;
  },

  /**
   * A guest's view of a product the account viewed too, folded into the account's row: the later
   * view (its time and variant) wins and the counts add up. The guest's row is deleted first, so
   * of two merges at once only the one that deleted it folds it; the later time is a predicated
   * write, so a view the account records meanwhile is never moved back.
   */
  async foldInto(guest: RecentlyViewed, customerId: string): Promise<void> {
    await prisma.$transaction(async (tx) => {
      const { count } = await tx.recentlyViewed.deleteMany({ where: { id: guest.id } });
      if (count === 0) return;

      const account = await tx.recentlyViewed.findUnique({
        where: { customerId_productId: { customerId, productId: guest.productId } },
      });
      if (!account) {
        // The account's row went meanwhile (its list cleared): the guest's view is the account's.
        await tx.recentlyViewed.create({
          data: {
            customerId,
            productId: guest.productId,
            variantId: guest.variantId,
            viewCount: guest.viewCount,
            viewedAt: guest.viewedAt,
            createdAt: guest.createdAt,
          },
        });
        return;
      }

      await tx.recentlyViewed.update({
        where: { id: account.id },
        data: { viewCount: { increment: guest.viewCount } },
      });
      await tx.recentlyViewed.updateMany({
        where: { id: account.id, viewedAt: { lt: guest.viewedAt } },
        data: { viewedAt: guest.viewedAt, variantId: guest.variantId },
      });
    });
  },
};
