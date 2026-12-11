import { createHmac, randomBytes } from 'node:crypto';

import { Prisma } from '@prisma/client';

import { DEFAULT_WISHLIST_ID } from '@shared/constants';
import type {
  WishlistAddItemInput,
  WishlistCreateInput,
  WishlistMoveToCartInput,
  WishlistUpdateInput,
  WishlistUpdateItemInput,
} from '@shared/schemas/cart';
import type { CartDto, SharedWishlistDto, WishlistDto, WishlistItemDto } from '@shared/types/cart';
import type { WishlistPriority } from '@shared/enums';

import { env } from '../../config/env';
import { catalogOutbox } from '../../events/catalogOutbox';
import { runInTransaction, type OutboxTx, type RunInTransactionOptions } from '../../events/outbox';
import { wishlistRepository, type WishlistWithItems } from '../../repositories/cart.repository';
import { storefrontRepository } from '../../repositories/storefront.repository';
import { AppError } from '../../utils/AppError';
import { cartIdentity, isGuestActivityStale, type CartOwner } from '../cart/cartIdentity';
import { cartService, type ResolvedLine } from '../cart/cart.service';
import { parseOptions } from '../cart/cartPricing.service';
import { writeCart } from '../cart/cartWriter';
import { assertBuyable } from '../cart/lineFacts';
import { publicImageService } from '../media/publicImage.service';
import { toProductCard } from '../storefront/card.mapper';
import { loadMerchandising } from '../storefront/merchandising';
import { productQueryService } from '../storefront/productQuery.service';

/**
 * Wishlists, including the guest case.
 *
 * The price-drop flag compares the price the item was saved at with a live quote — it is never a
 * stored "current price", because that would be a second source of money truth.
 */

/** READ COMMITTED, as when these writes were separate statements: a recount reads what committed. */
const READ_COMMITTED: RunInTransactionOptions = {
  isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
};

/** A-129: the item off its list, the list's count and the product's recount, together. */
async function takeOff(listId: string, item: { id: string; productId: string }): Promise<void> {
  await runInTransaction(async (tx) => {
    await wishlistRepository.removeItem(item.id, tx);
    await wishlistRepository.recount(listId, tx);
    await catalogOutbox.wishlistCounts(tx, { type: 'Wishlist', id: listId }, [item.productId]);
  }, READ_COMMITTED);
}

const DEFAULT_LIST_NAME = 'My Wishlist';

function ownsList(
  owner: CartOwner,
  list: { customerId: string | null; sessionId: string | null },
): boolean {
  return owner.customerId
    ? list.customerId === owner.customerId
    : Boolean(owner.sessionId) && list.sessionId === owner.sessionId;
}

/**
 * A-201 - the id an owner's default list is created under: the owner's own, so of two first saves
 * at the same moment one inserts the list and the other collides with it and uses it. Keyed with
 * the cookie secret, so the id says nothing about its owner.
 */
function defaultListId(owner: CartOwner): string {
  const digest = createHmac('sha256', env.CART_COOKIE_SECRET)
    .update(`wishlist-default:${cartIdentity.ownerKey(owner)}`)
    .digest('hex');
  return `w${digest.slice(0, 40)}`;
}

function isDuplicateKey(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

/** A-201 - what an owner with no list is shown: the default list its first save will create. */
function emptyDefault(): WishlistDto {
  return {
    id: DEFAULT_WISHLIST_ID,
    name: DEFAULT_LIST_NAME,
    isDefault: true,
    isPublic: false,
    shareToken: null,
    itemCount: 0,
    items: [],
    version: 0,
  };
}

function wishlistFull(): AppError {
  return new AppError(
    422,
    'WISHLIST_FULL',
    `A list can hold at most ${env.WISHLIST_MAX_ITEMS} items`,
    { max: env.WISHLIST_MAX_ITEMS, limit: env.WISHLIST_MAX_ITEMS, field: 'items' },
  );
}

function staleList(yourVersion: number, currentVersion: number): AppError {
  return new AppError(409, 'STALE_RESOURCE', 'This list changed elsewhere — reload', {
    yourVersion,
    currentVersion,
  });
}

export const wishlistService = {
  /** The owner's default list as stored (the one flagged default, else its oldest), or null. */
  async storedDefault(owner: CartOwner): Promise<WishlistWithItems | null> {
    if (!owner.customerId && !owner.sessionId) return null;
    const lists = await wishlistRepository.findForOwner(owner);
    return lists.find((list) => list.isDefault) ?? lists[0] ?? null;
  },

  /** The owner's default list, created when it has none: only a write that stores calls this. */
  async defaultList(owner: CartOwner): Promise<WishlistWithItems> {
    const existing = await this.storedDefault(owner);
    if (existing) return existing;

    const data = {
      customerId: owner.customerId,
      sessionId: owner.sessionId,
      name: DEFAULT_LIST_NAME,
      isDefault: true,
    };
    const id = defaultListId(owner);
    try {
      return await wishlistRepository.create({ id, ...data });
    } catch (error) {
      if (!isDuplicateKey(error)) throw error;
    }

    // A simultaneous first save created it. Otherwise the id is a list this owner no longer has
    // (a guest list folded into an account at sign-in), and this one takes a fresh id.
    const created = await wishlistRepository.findById(id);
    if (created && ownsList(owner, created)) return created;
    return wishlistRepository.create(data);
  },

  /** A-201 - a read stores nothing: an owner with no list is shown the empty default list. */
  async list(owner: CartOwner): Promise<WishlistDto[]> {
    const lists =
      owner.customerId || owner.sessionId ? await wishlistRepository.findForOwner(owner) : [];
    if (lists.length === 0) return [emptyDefault()];

    // A-114 - reading the lists slides a guest's cookie (the controller), so the read is the
    // session's activity too, recorded at most once a step (cart.service `markGuestActive`).
    const newest = Math.max(...lists.map((list) => list.updatedAt.getTime()));
    if (!owner.customerId && isGuestActivityStale(new Date(newest))) {
      await wishlistRepository.markSeen(lists[0]!.id);
    }

    return Promise.all(lists.map((list) => this.toDto(list)));
  },

  async create(owner: CartOwner, input: WishlistCreateInput): Promise<WishlistDto> {
    // A-097's class: a customer's lists are counted under the customer's row lock, so two creates
    // never both take the last place.
    const created = await runInTransaction(async (tx) => {
      if (owner.customerId) {
        await wishlistRepository.lockCustomer(owner.customerId, tx);
        const count = await wishlistRepository.countLists(owner.customerId, tx);
        if (count >= env.WISHLIST_MAX_LISTS) {
          throw new AppError(
            422,
            'WISHLIST_LIMIT_REACHED',
            `You can keep at most ${env.WISHLIST_MAX_LISTS} lists`,
            { max: env.WISHLIST_MAX_LISTS, limit: env.WISHLIST_MAX_LISTS, field: 'lists' },
          );
        }
      }

      return wishlistRepository.create(
        {
          customerId: owner.customerId,
          sessionId: owner.sessionId,
          name: input.name,
          isPublic: input.isPublic,
          isDefault: false,
        },
        tx,
      );
    }, READ_COMMITTED);

    return this.toDto(created);
  },

  /**
   * Ownership is checked here, never assumed from the id the client sent. A-201: `default` names
   * the owner's default list once it is stored.
   */
  async owned(owner: CartOwner, id: string): Promise<WishlistWithItems> {
    const list =
      id === DEFAULT_WISHLIST_ID
        ? await this.storedDefault(owner)
        : await wishlistRepository.findById(id);

    // 404 rather than 403: a wrong id must not confirm that the list exists.
    if (!list || !ownsList(owner, list)) throw AppError.notFound('Wishlist not found', { id });
    return list;
  },

  /** A write that stores something: `default` is created now when the owner has none (A-201). */
  async ownedForWrite(owner: CartOwner, id: string): Promise<WishlistWithItems> {
    return id === DEFAULT_WISHLIST_ID ? this.defaultList(owner) : this.owned(owner, id);
  },

  async update(owner: CartOwner, id: string, input: WishlistUpdateInput): Promise<WishlistDto> {
    // A-201 - a default list not stored yet is at version 0, and a refused rename stores nothing.
    const stored =
      id === DEFAULT_WISHLIST_ID ? await this.storedDefault(owner) : await this.owned(owner, id);
    const currentVersion = stored?.version ?? 0;

    if (currentVersion !== input.version) throw staleList(input.version, currentVersion);

    const list = stored ?? (await this.defaultList(owner));
    // A-092's class: the write claims the version the shopper saw, so of two edits made from one
    // version exactly one lands and the other is told the version to reload.
    const landed = await wishlistRepository.updateFromVersion(list.id, input.version, {
      ...(input.name === undefined ? {} : { name: input.name }),
      ...(input.isPublic === undefined ? {} : { isPublic: input.isPublic }),
    });
    if (!landed) {
      const current = await this.owned(owner, list.id);
      throw staleList(input.version, current.version);
    }

    return this.toDto(await this.owned(owner, list.id));
  },

  async remove(owner: CartOwner, id: string): Promise<void> {
    // A-201 - the alias names the default list, stored or not: never deleted.
    const list = id === DEFAULT_WISHLIST_ID ? null : await this.owned(owner, id);
    if (!list || list.isDefault) {
      throw new AppError(422, 'WISHLIST_DEFAULT', 'The default list cannot be deleted');
    }
    // A-129: a deleted list's items stop counting, with the delete (read after it, so an item
    // saved meanwhile is counted off too).
    await runInTransaction(async (tx) => {
      await wishlistRepository.softDelete(list.id, tx);
      await catalogOutbox.wishlistCounts(
        tx,
        { type: 'Wishlist', id: list.id },
        await wishlistRepository.productIdsOn(list.id, tx),
      );
    }, READ_COMMITTED);
  },

  async addItem(
    owner: CartOwner,
    id: string | null,
    input: WishlistAddItemInput,
  ): Promise<WishlistDto> {
    // A-201 - the product first: a save that is refused creates no default list.
    const resolved = await cartService.resolveLine({
      ...(input.productId ? { productId: input.productId } : {}),
      ...(input.slug ? { slug: input.slug } : {}),
      variantId: input.variantId ?? null,
      optionValueIds: input.optionValueIds,
      qty: 1,
    });

    const list = id ? await this.ownedForWrite(owner, id) : await this.defaultList(owner);

    await runInTransaction(
      (tx) =>
        this.saveIn(tx, list.id, resolved, {
          priority: input.priority,
          note: input.note ?? null,
        }),
      READ_COMMITTED,
    );

    return this.toDto(await this.owned(owner, list.id));
  },

  /**
   * A line saved on a list, in the caller's READ COMMITTED transaction. A-129: the item, the list's
   * count and the product's recount commit together. A-096: on the list's row lock, so a
   * simultaneous save of the same product tops up rather than collides. A-097's class: the cap is
   * counted under that lock too, so two saves never both take the last place; a save of an item
   * the list already holds takes none.
   */
  async saveIn(
    tx: OutboxTx,
    listId: string,
    resolved: ResolvedLine,
    input: { priority: WishlistPriority; note: string | null },
  ): Promise<void> {
    await wishlistRepository.lock(listId, tx);
    const held = await wishlistRepository.findItemByKey(listId, resolved.lineKey, tx);
    const count = await wishlistRepository.countItems(listId, tx);
    if (!held && count >= env.WISHLIST_MAX_ITEMS) throw wishlistFull();

    await wishlistRepository.upsertItem(
      listId,
      resolved.lineKey,
      {
        productId: resolved.productId,
        variantId: resolved.variantId,
        selectedOptionsJson: JSON.stringify(resolved.optionValueIds),
        priority: input.priority,
        note: input.note,
        addedPricePaise: resolved.unitPricePaise,
        lastSeenPricePaise: resolved.unitPricePaise,
        position: count,
      },
      tx,
    );
    await wishlistRepository.recount(listId, tx);
    await catalogOutbox.wishlistCounts(tx, { type: 'Wishlist', id: listId }, [resolved.productId]);
  },

  /**
   * A cart line moving to a list (`POST /cart/items/{lineId}/move-to-wishlist`): refused with 422
   * when its product can no longer be bought. A-092's class: the line leaves the cart and lands on
   * the list in ONE transaction, on the cart's claim at the version the shopper saw - a move made
   * from a stale view saves nothing (409 CART_CONFLICT), and a save the list refuses keeps the line.
   */
  async moveFromCart(
    owner: CartOwner,
    id: string | null,
    cart: { id: string },
    line: { id: string; productId: string; variantId: string | null },
    expectedVersion: number | null,
  ): Promise<void> {
    await assertBuyable(line, { lineId: line.id });
    const resolved = await cartService.resolveLine({
      productId: line.productId,
      variantId: line.variantId,
      optionValueIds: [],
      qty: 1,
    });
    const list = id ? await this.ownedForWrite(owner, id) : await this.defaultList(owner);

    await writeCart(cart.id, expectedVersion, async (tx) => {
      await cartService.removeLineIn(tx, cart.id, line.id);
      await this.saveIn(tx, list.id, resolved, { priority: 'NORMAL', note: null });
    });
  },

  async updateItem(
    owner: CartOwner,
    id: string,
    itemId: string,
    input: WishlistUpdateItemInput,
  ): Promise<WishlistDto> {
    const list = await this.owned(owner, id);
    const item = await wishlistRepository.findItem(list.id, itemId);
    if (!item) throw AppError.notFound('That item is not on this list', { itemId });

    await wishlistRepository.updateItem(item.id, {
      ...(input.priority === undefined ? {} : { priority: input.priority }),
      ...(input.note === undefined ? {} : { note: input.note ?? null }),
      ...(input.position === undefined ? {} : { position: input.position }),
      // A-202: a patch that changes nothing still succeeds and renews a guest's cookie, so it is
      // recorded like any change (an empty update would write nothing).
      updatedAt: new Date(),
    });

    return this.toDto(await this.owned(owner, list.id));
  },

  async removeItem(owner: CartOwner, id: string, itemId: string): Promise<WishlistDto> {
    const list = await this.owned(owner, id);
    const item = await wishlistRepository.findItem(list.id, itemId);
    if (!item) throw AppError.notFound('That item is not on this list', { itemId });

    await takeOff(list.id, item);

    return this.toDto(await this.owned(owner, list.id));
  },

  async moveToCart(
    owner: CartOwner,
    id: string,
    itemId: string,
    input: WishlistMoveToCartInput,
  ): Promise<{ wishlist: WishlistDto; cart: CartDto }> {
    const list = await this.owned(owner, id);
    const item = await wishlistRepository.findItem(list.id, itemId);
    if (!item) throw AppError.notFound('That item is not on this list', { itemId });
    await assertBuyable(item, { itemId: item.id });

    const add = {
      productId: item.productId,
      variantId: item.variantId,
      optionValueIds: await cartService.keepVariantOptions(
        item.variantId,
        parseOptions(item.selectedOptionsJson),
      ),
      qty: input.qty,
    };
    // A-066's class: a move the cart refuses for its product or options opens no cart.
    const line = await cartService.resolveLine(add);
    const cart = await cartService.getOrCreate(owner);
    const added = await cartService.addItem(cart, add, line);

    if (input.removeFromList) await takeOff(list.id, item);

    // Both sides changed, so both are returned: the UI must not have to re-fetch to stay honest.
    return {
      wishlist: await this.toDto(await this.owned(owner, list.id)),
      cart: await cartService.toDto(await cartService.reload(cart.id), {
        customerId: owner.customerId,
        afterWrite: { seen: [added.lineId] },
      }),
    };
  },

  /* ------------------------------------------------------------- sharing */

  async share(owner: CartOwner, id: string): Promise<{ shareToken: string }> {
    const list = await this.ownedForWrite(owner, id);
    // A-096's class: a new link is stored only on a list that has none, so two shares at once
    // answer the one link that was stored, never one the other overwrote.
    await wishlistRepository.share(list.id, randomBytes(16).toString('base64url'));

    const shared = await this.owned(owner, list.id);
    return { shareToken: shared.shareToken! };
  },

  async revokeShare(owner: CartOwner, id: string): Promise<void> {
    const list = await this.owned(owner, id);
    await wishlistRepository.update(list.id, {
      shareToken: null,
      isPublic: false,
      version: { increment: 1 },
    });
  },

  /** Public read. Deliberately narrower than the owner view: no ids, no owner, no PII. */
  async bySharedToken(token: string): Promise<SharedWishlistDto> {
    const list = await wishlistRepository.findByToken(token);
    if (!list) throw AppError.notFound('That wishlist is not shared');

    const cards = await this.cardsFor(list);

    return {
      name: list.name,
      itemCount: list.items.length,
      items: list.items.map((item) => ({
        productId: item.productId,
        priority: item.priority as WishlistPriority,
        note: item.note,
        product: cards.get(item.productId) ?? null,
      })),
    };
  },

  /* ---------------------------------------------------------- projection */

  async cardsFor(list: WishlistWithItems) {
    const ids = [...new Set(list.items.map((item) => item.productId))];
    if (ids.length === 0) return new Map<string, ReturnType<typeof toProductCard>>();

    const rows = await storefrontRepository.findCards(ids);
    const [prices, indexed, merchandising, swatchImages] = await Promise.all([
      productQueryService.resolveDisplayPrices(rows, { customerId: null }),
      productQueryService.priceIndex(ids),
      loadMerchandising(),
      publicImageService.swatchesForCards(rows),
    ]);

    return new Map(
      rows.map((row) => [
        row.id,
        toProductCard(
          row,
          {
            pricePaise: prices.get(row.id) ?? row.basePricePaise,
            indexed: indexed.get(row.id) ?? { minPricePaise: null, maxPricePaise: null },
          },
          merchandising,
          swatchImages,
        ),
      ]),
    );
  },

  async toDto(list: WishlistWithItems): Promise<WishlistDto> {
    const cards = await this.cardsFor(list);

    const items: WishlistItemDto[] = list.items.map((item) => {
      const card = cards.get(item.productId) ?? null;
      const current = card?.pricePaise ?? item.lastSeenPricePaise ?? null;
      const drop =
        current !== null && current < item.addedPricePaise ? item.addedPricePaise - current : 0;

      return {
        id: item.id,
        lineKey: item.lineKey,
        productId: item.productId,
        variantId: item.variantId,
        priority: item.priority as WishlistPriority,
        note: item.note,
        position: item.position,
        addedAt: item.addedAt.toISOString(),
        addedPricePaise: item.addedPricePaise,
        currentPricePaise: current,
        hasPriceDrop: drop > 0,
        priceDropPaise: drop,
        product: card,
      };
    });

    return {
      id: list.id,
      name: list.name,
      isDefault: list.isDefault,
      isPublic: list.isPublic,
      shareToken: list.shareToken,
      itemCount: items.length,
      items,
      version: list.version,
    };
  },
};
