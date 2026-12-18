import type { Prisma, ProductVariant } from '@prisma/client';

import type { InventoryReason, StockStatus } from '@shared/enums';
import type { InventoryHistoryQuery, LowStockQuery } from '@shared/schemas/catalogAdmin';
import type {
  InventoryLedgerEntryDto,
  InventorySnapshotDto,
  LowStockItemDto,
} from '@shared/types/catalogAdmin';

import { prisma } from '../../config/prisma';
import { catalogOutbox } from '../../events/catalogOutbox';
import { runInTransaction, type OutboxTx } from '../../events/outbox';
import { orderBy, pageResult, skipTake, type PageResult } from '../../repositories/helpers';
import { orderRepository } from '../../repositories/order.repository';
import { AppError } from '../../utils/AppError';
import { auditService, type StatusActor } from '../auth/audit.service';

import { isVariantAvailable } from './availability';

/** H2 (A-106): what a variant's stock history sorts by; otherwise the newest move first. */
const LEDGER_SORTS = ['createdAt', 'delta', 'balanceAfter', 'reason'] as const;
/** ...and the low-stock list; otherwise the lowest stock first. */
const LOW_STOCK_SORTS = ['stockQty', 'reservedQty', 'lowStockThreshold', 'sku', 'name'] as const;

/**
 * Stock movement. `ProductVariant.stockQty` may ONLY change here.
 *
 * Concurrency: the write is a compare-and-set — the current balance is part of the WHERE clause,
 * so two simultaneous adjustments can never lose an update. A losing writer retries with the fresh
 * balance (bounded), and gives up with 409 INVENTORY_CONFLICT rather than guessing. Callers that
 * know the balance they are working from can pass `expectedBalance` to make the check explicit.
 *
 * Invariants (enforced here, not by convention):
 *  - stockQty >= 0 unless the variant allows backorders;
 *  - 0 <= reservedQty <= stockQty unless the variant allows backorders;
 *  - release() can never release more than the active reservation, and repeating it is a no-op;
 *  - every movement writes exactly one ledger row whose balanceAfter is the new stockQty.
 */

export interface AdjustInput {
  delta?: number;
  absolute?: number;
  reason?: InventoryReason;
  note?: string | null;
  refType?: string | null;
  refId?: string | null;
  expectedBalance?: number;
}

export interface Actor {
  actorType: string;
  actorId: string | null;
}

export function stockStatusFor(variant: {
  stockQty: number;
  lowStockThreshold: number;
  allowBackorder: boolean;
  isMadeToOrder?: boolean;
}): StockStatus {
  if (variant.isMadeToOrder) return 'MADE_TO_ORDER';
  if (variant.stockQty <= 0) return variant.allowBackorder ? 'PREORDER' : 'OUT_OF_STOCK';
  if (variant.stockQty <= variant.lowStockThreshold) return 'LOW_STOCK';
  return 'IN_STOCK';
}

export function toSnapshot(variant: ProductVariant): InventorySnapshotDto {
  return {
    variantId: variant.id,
    sku: variant.sku,
    stockQty: variant.stockQty,
    reservedQty: variant.reservedQty,
    availableQty: Math.max(0, variant.stockQty - variant.reservedQty),
    stockStatus: variant.stockStatus,
    lowStockThreshold: variant.lowStockThreshold,
    allowBackorder: variant.allowBackorder,
  };
}

function toLedgerDto(row: {
  id: string;
  variantId: string;
  delta: number;
  balanceAfter: number;
  reason: string;
  refType: string | null;
  refId: string | null;
  note: string | null;
  actorType: string;
  actorId: string | null;
  createdAt: Date;
}): InventoryLedgerEntryDto {
  return {
    id: row.id,
    variantId: row.variantId,
    delta: row.delta,
    balanceAfter: row.balanceAfter,
    reason: row.reason as InventoryReason,
    refType: row.refType,
    refId: row.refId,
    note: row.note,
    actorType: row.actorType,
    actorId: row.actorId,
    createdAt: row.createdAt.toISOString(),
  };
}

/** What one hold did. A-129: a hold that flips availability announces it in its transaction. */
export interface ReserveOutcome {
  variantId: string;
  nextReserved: number;
  productId: string;
  /** The hold took the last unit (or gave it back): the storefront's caches must hear of it. */
  flipped: boolean;
}

async function loadVariant(id: string, client: Prisma.TransactionClient | typeof prisma = prisma) {
  const variant = await client.productVariant.findFirst({
    where: { id, deletedAt: null },
    include: { product: { select: { isMadeToOrder: true } } },
  });
  if (!variant) throw AppError.notFound('Variant not found', { variantId: id });
  return variant;
}

/** Did moving `reservedQty` make the variant orderable or unorderable? */
function flips(current: Awaited<ReturnType<typeof loadVariant>>, nextReservedQty: number): boolean {
  return (
    isVariantAvailable(current, current.product) !==
    isVariantAvailable({ ...current, reservedQty: nextReservedQty }, current.product)
  );
}

/*
 * A reservation changes nothing a shopper sees unless it takes the last unit or gives it back, so
 * only that flip is announced: announcing every hold would empty the storefront caches on every
 * checkout. A-129: in the movement's own transaction, as for adjust().
 */
async function announceFlip(
  tx: OutboxTx,
  flipped: boolean,
  productId: string,
  variantId: string,
): Promise<void> {
  if (flipped) await catalogOutbox.inventory(tx, productId, variantId);
}

/** An adjustment moves stock by a delta or to an absolute figure: exactly one of the two. */
function assertOneMovement(input: AdjustInput): void {
  if (input.delta === undefined && input.absolute === undefined) {
    throw AppError.validation('Provide either delta or absolute', { field: 'delta' });
  }
  if (input.delta !== undefined && input.absolute !== undefined) {
    throw AppError.validation('Provide delta or absolute, not both', { field: 'delta' });
  }
}

export const inventoryService = {
  stockStatusFor,
  toSnapshot,

  async snapshot(variantId: string): Promise<InventorySnapshotDto> {
    return toSnapshot(await loadVariant(variantId));
  },

  /**
   * Applies a delta (or moves to an absolute figure) and records it. Returns the new snapshot
   * together with the ledger row that was written. `audit`: the staff member a staff adjustment is
   * by (A-128): its audit row is written in the movement's transaction.
   */
  async adjust(
    variantId: string,
    input: AdjustInput,
    actor: Actor = { actorType: 'SYSTEM', actorId: null },
    audit?: StatusActor,
  ): Promise<{ snapshot: InventorySnapshotDto; entry: InventoryLedgerEntryDto }> {
    assertOneMovement(input);
    return runInTransaction((tx) => this.adjustIn(tx, variantId, input, actor, audit));
  },

  /**
   * `adjust` inside the caller's transaction: a CSV import moves the stock of a chunk in the
   * chunk's own transaction, so a chunk that rolls back has moved nothing. The same lock, floor,
   * ledger row and announcement.
   */
  async adjustIn(
    tx: OutboxTx,
    variantId: string,
    input: AdjustInput,
    actor: Actor = { actorType: 'SYSTEM', actorId: null },
    audit?: StatusActor,
  ): Promise<{ snapshot: InventorySnapshotDto; entry: InventoryLedgerEntryDto }> {
    assertOneMovement(input);

    /*
     * One transaction, opened by an explicit row lock.
     *
     * Every check below reads a value it then writes, so the read and the write have to be inside
     * the same lock or two callers can both pass the floor check and both write. It used to read
     * outside a transaction and compare-and-set, retrying MAX_CAS_ATTEMPTS times; on MySQL ten
     * concurrent adjustments exhausted those five attempts and surfaced INVENTORY_CONFLICT to a
     * caller who had done nothing wrong. SELECT ... FOR UPDATE holds the row to commit, so callers
     * queue instead of racing and no retry is needed.
     *
     * The balance and its ledger row commit together, which is what makes `balanceAfter` a true
     * running total rather than a guess. A-129: so does the announcement of the movement.
     */
    await tx.$queryRaw`SELECT id FROM ProductVariant WHERE id = ${variantId} FOR UPDATE`;

    const current = await loadVariant(variantId, tx);

    if (input.expectedBalance !== undefined && input.expectedBalance !== current.stockQty) {
      throw new AppError(
        409,
        'INVENTORY_CONFLICT',
        'Stock changed since you loaded it — reload and try again',
        {
          variantId,
          expectedBalance: input.expectedBalance,
          currentBalance: current.stockQty,
        },
      );
    }

    const delta =
      input.absolute === undefined ? (input.delta ?? 0) : input.absolute - current.stockQty;
    const nextBalance = current.stockQty + delta;
    // The field the request moved stock with, which a refusal below names (UX-58).
    const field = input.absolute === undefined ? 'delta' : 'absolute';

    // The floor. Inside the lock, so a passing check cannot be invalidated by a sibling.
    if (nextBalance < 0 && !current.allowBackorder) {
      throw new AppError(
        409,
        'INSUFFICIENT_STOCK',
        `Only ${current.stockQty} in stock; backorders are disabled for this variant`,
        { variantId, stockQty: current.stockQty, requested: delta, field },
      );
    }
    if (nextBalance < current.reservedQty && !current.allowBackorder) {
      throw new AppError(
        409,
        'STOCK_BELOW_RESERVED',
        `${current.reservedQty} units are reserved; stock cannot drop below that`,
        { variantId, reservedQty: current.reservedQty, attemptedBalance: nextBalance, field },
      );
    }

    const stockStatus = stockStatusFor({
      stockQty: nextBalance,
      lowStockThreshold: current.lowStockThreshold,
      allowBackorder: current.allowBackorder,
      isMadeToOrder: current.product.isMadeToOrder,
    });

    const variant = await tx.productVariant.update({
      where: { id: variantId },
      data: { stockQty: nextBalance, stockStatus },
    });

    const entry = await tx.inventoryLedger.create({
      data: {
        variantId,
        delta,
        balanceAfter: nextBalance,
        reason: input.reason ?? 'MANUAL_ADJUSTMENT',
        refType: input.refType ?? null,
        refId: input.refId ?? null,
        note: input.note ?? null,
        actorType: actor.actorType,
        actorId: actor.actorId,
      },
    });

    // A-128: a staff adjustment commits with its audit row, named for the variant's SKU.
    if (audit) {
      await auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity: 'InventoryLedger',
        entityId: entry.id,
        entityLabel: current.sku,
        actor: audit,
        changes: auditService.diff({ stockQty: current.stockQty }, { stockQty: nextBalance }),
        meta: { variantId, delta, balanceAfter: nextBalance, reason: entry.reason },
      });
    }

    // Stock flips `inStock` in the search index, which the availability facet reads.
    await catalogOutbox.inventory(tx, current.productId, variantId);

    return { snapshot: toSnapshot(variant), entry: toLedgerDto(entry) };
  },

  setAbsolute(
    variantId: string,
    absolute: number,
    input: Omit<AdjustInput, 'delta' | 'absolute'> = {},
    actor?: Actor,
  ): Promise<{ snapshot: InventorySnapshotDto; entry: InventoryLedgerEntryDto }> {
    return this.adjust(variantId, { ...input, absolute }, actor);
  },

  /**
   * Holds stock for an order (Prompt 9 calls this).
   *
   * Same shape as `adjust`: the availability test and the write happen under one row lock, so two
   * checkouts cannot both pass the check and both reserve the same unit. It used to read outside a
   * transaction and compare-and-set, which made a lost race look like INVENTORY_CONFLICT to a
   * caller who had stock available.
   */
  async reserve(
    variantId: string,
    qty: number,
    ref?: { type: string; id: string },
  ): Promise<number> {
    void ref;
    const outcome = await runInTransaction((tx) => this.reserveIn(tx, variantId, qty));
    return outcome.nextReserved;
  },

  /**
   * A-027 - `reserve` inside the caller's transaction: checkout places an order, its holds and
   * their reservation rows in one transaction, so they commit together or not at all and a
   * failure leaves nothing held. A-129: a hold that flips availability is announced in it too.
   */
  async reserveIn(tx: OutboxTx, variantId: string, qty: number): Promise<ReserveOutcome> {
    if (qty <= 0) throw AppError.validation('Reservation quantity must be positive', { qty });

    await tx.$queryRaw`SELECT id FROM ProductVariant WHERE id = ${variantId} FOR UPDATE`;

    const current = await loadVariant(variantId, tx);
    const nextReserved = current.reservedQty + qty;

    if (nextReserved > current.stockQty && !current.allowBackorder) {
      throw new AppError(
        409,
        'INSUFFICIENT_STOCK',
        `Only ${Math.max(0, current.stockQty - current.reservedQty)} units are available`,
        {
          variantId,
          stockQty: current.stockQty,
          reservedQty: current.reservedQty,
          requested: qty,
        },
      );
    }

    await tx.productVariant.update({
      where: { id: variantId },
      data: { reservedQty: nextReserved },
    });

    const flipped = flips(current, nextReserved);
    await announceFlip(tx, flipped, current.productId, variantId);

    return { variantId, nextReserved, productId: current.productId, flipped };
  },

  /**
   * Gives stock back. Idempotent: it releases at most the active reservation, so a duplicate
   * release (a retried webhook, a double-cancelled order) is a harmless no-op returning 0.
   */
  async release(
    variantId: string,
    qty: number,
    ref?: { type: string; id: string },
  ): Promise<number> {
    if (qty <= 0) throw AppError.validation('Release quantity must be positive', { qty });

    return runInTransaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM ProductVariant WHERE id = ${variantId} FOR UPDATE`;

      const current = await loadVariant(variantId, tx);
      const releasable = Math.min(qty, current.reservedQty);
      if (releasable === 0) return releasable;

      await tx.productVariant.update({
        where: { id: variantId },
        data: { reservedQty: current.reservedQty - releasable },
      });

      void ref;
      await announceFlip(
        tx,
        flips(current, current.reservedQty - releasable),
        current.productId,
        variantId,
      );
      return releasable;
    });
  },

  /**
   * Gives a reservation's held units back (L5), the way `consume` sells them (A-010): the hold is
   * settled and `reservedQty` comes down in ONE transaction under the variant's row lock. It used
   * to settle the hold, then give the units back in a second transaction and swallow a failure -
   * a RELEASED hold whose units stayed held, unsellable for good. A failure now leaves both as
   * they were: the hold RESERVED on its closed order, which reconciliation releases (the Phase 3
   * sweep). Null when the hold is no longer RESERVED, so releasing twice moves nothing.
   */
  async releaseHold(
    reservation: { id: string; variantId: string; qty: number },
    outcome: 'RELEASED' | 'EXPIRED',
    releaseReason: string,
  ): Promise<number | null> {
    const { variantId } = reservation;

    return runInTransaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM ProductVariant WHERE id = ${variantId} FOR UPDATE`;

      const { count } = await tx.stockReservation.updateMany({
        where: { id: reservation.id, status: 'RESERVED' },
        data: { status: outcome, releasedAt: new Date(), releaseReason },
      });
      if (count === 0) return null;

      const current = await loadVariant(variantId, tx);
      const releasable = Math.min(reservation.qty, current.reservedQty);
      if (releasable > 0) {
        await tx.productVariant.update({
          where: { id: variantId },
          data: { reservedQty: current.reservedQty - releasable },
        });
      }
      await announceFlip(
        tx,
        flips(current, current.reservedQty - releasable),
        current.productId,
        variantId,
      );
      return releasable;
    });
  },

  /**
   * Turns an order's held units into a sale (AUDIT A-010).
   *
   * ONE transaction under the variant's row lock: the reservation is settled, `stockQty` and
   * `reservedQty` drop together and the ORDER_FULFILLED ledger row is written, so there is no
   * moment at which the unit is neither held nor sold for another checkout to reserve. It used to
   * free the reservation, then decrement in a second transaction, and swallow a decrement that
   * failed - one piece, two confirmed orders. A failure now rolls all of it back: the reservation
   * stays RESERVED on a confirmed order, which the ledger check and the needs-attention queue
   * report and the reconciliation sweep retries.
   *
   * Returns `null` when the reservation is no longer RESERVED (already consumed or released), so
   * consuming twice moves stock once.
   */
  async consume(
    reservation: { id: string; variantId: string; qty: number },
    ref: { refType: string; refId: string; note?: string | null },
    actor: Actor = { actorType: 'SYSTEM', actorId: null },
  ): Promise<{ snapshot: InventorySnapshotDto; entry: InventoryLedgerEntryDto } | null> {
    const { variantId, qty } = reservation;
    if (qty <= 0) throw AppError.validation('Consumed quantity must be positive', { qty });

    const result = await runInTransaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM ProductVariant WHERE id = ${variantId} FOR UPDATE`;

      // Settled inside the lock: of two confirmations racing, one consumes and one finds nothing.
      const { count } = await tx.stockReservation.updateMany({
        where: { id: reservation.id, status: 'RESERVED' },
        data: { status: 'CONSUMED', consumedAt: new Date() },
      });
      if (count === 0) return null;

      const current = await loadVariant(variantId, tx);
      const nextBalance = current.stockQty - qty;
      // The held units leave both columns at once, so what others may reserve never moves.
      const nextReserved = Math.max(0, current.reservedQty - qty);

      if (nextBalance < 0 && !current.allowBackorder) {
        throw new AppError(
          409,
          'INSUFFICIENT_STOCK',
          `Only ${current.stockQty} in stock; backorders are disabled for this variant`,
          { variantId, stockQty: current.stockQty, requested: qty },
        );
      }

      const stockStatus = stockStatusFor({
        stockQty: nextBalance,
        lowStockThreshold: current.lowStockThreshold,
        allowBackorder: current.allowBackorder,
        isMadeToOrder: current.product.isMadeToOrder,
      });

      const variant = await tx.productVariant.update({
        where: { id: variantId },
        data: { stockQty: nextBalance, reservedQty: nextReserved, stockStatus },
      });

      const entry = await tx.inventoryLedger.create({
        data: {
          variantId,
          delta: -qty,
          balanceAfter: nextBalance,
          reason: 'ORDER_FULFILLED',
          refType: ref.refType,
          refId: ref.refId,
          note: ref.note ?? null,
          actorType: actor.actorType,
          actorId: actor.actorId,
        },
      });

      await tx.stockReservation.update({
        where: { id: reservation.id },
        data: { inventoryLedgerIdOnConsume: entry.id },
      });

      await catalogOutbox.inventory(tx, current.productId, variantId);

      return {
        snapshot: toSnapshot(variant),
        entry: toLedgerDto(entry),
      };
    });

    if (!result) return null;
    return { snapshot: result.snapshot, entry: result.entry };
  },

  /**
   * Puts a cancelled order's SOLD units back on sale (AUDIT A-039), inside the caller's
   * transaction - the cancel's compare-and-set - so the status and the stock commit together or
   * not at all, and only the cancel that won the status moves anything.
   *
   * Per CONSUMED hold, under its variant's row lock (variants in id order, so two cancels sharing
   * variants cannot deadlock): CONSUMED → RETURNED through a predicated update, `stockQty` up by
   * its quantity and one CANCELLATION ledger row naming the order. A hold settled already moves
   * nothing. Returns what moved, each announced in the same transaction (A-129).
   */
  async returnSold(
    tx: OutboxTx,
    orderId: string,
    ref: { refType: string; refId: string; note?: string | null },
    actor: Actor = { actorType: 'SYSTEM', actorId: null },
  ): Promise<{ productId: string; variantId: string; qty: number }[]> {
    const sold = await tx.stockReservation.findMany({
      where: { orderId, status: 'CONSUMED' },
      orderBy: [{ variantId: 'asc' }, { id: 'asc' }],
    });

    const moved: { productId: string; variantId: string; qty: number }[] = [];
    for (const reservation of sold) {
      const { variantId, qty } = reservation;
      await tx.$queryRaw`SELECT id FROM ProductVariant WHERE id = ${variantId} FOR UPDATE`;

      const { count } = await tx.stockReservation.updateMany({
        where: { id: reservation.id, status: 'CONSUMED' },
        data: { status: 'RETURNED', releasedAt: new Date(), releaseReason: 'CANCELLED' },
      });
      if (count === 0) continue;

      // Not `loadVariant`: a variant archived since the sale still takes its units back.
      const current = await tx.productVariant.findUniqueOrThrow({
        where: { id: variantId },
        include: { product: { select: { isMadeToOrder: true } } },
      });
      const nextBalance = current.stockQty + qty;

      await tx.productVariant.update({
        where: { id: variantId },
        data: {
          stockQty: nextBalance,
          stockStatus: stockStatusFor({
            stockQty: nextBalance,
            lowStockThreshold: current.lowStockThreshold,
            allowBackorder: current.allowBackorder,
            isMadeToOrder: current.product.isMadeToOrder,
          }),
        },
      });

      await tx.inventoryLedger.create({
        data: {
          variantId,
          delta: qty,
          balanceAfter: nextBalance,
          reason: 'CANCELLATION',
          refType: ref.refType,
          refId: ref.refId,
          note: ref.note ?? null,
          actorType: actor.actorType,
          actorId: actor.actorId,
        },
      });

      await catalogOutbox.inventory(tx, current.productId, variantId);
      moved.push({ productId: current.productId, variantId, qty });
    }

    return moved;
  },

  /**
   * Puts a returned line back on sale exactly once (AUDIT A-017).
   *
   * The line's `qtyRestocked` moves to `qtyReceived` through a predicated update in the SAME
   * transaction, under the variant's row lock, as the stock and its RETURN ledger row: of two
   * completions racing, one restocks and the other finds nothing left to do. It used to adjust and
   * then write `qtyRestocked` from a stale copy, so a double "Complete" added the units twice.
   *
   * Returns `null` when nothing was left to restock.
   */
  async restockReturnItem(
    input: { returnItemId: string; returnRequestId: string; variantId: string; note: string },
    actor: Actor = { actorType: 'SYSTEM', actorId: null },
  ): Promise<{ snapshot: InventorySnapshotDto; entry: InventoryLedgerEntryDto } | null> {
    const { variantId } = input;

    const result = await runInTransaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM ProductVariant WHERE id = ${variantId} FOR UPDATE`;

      const item = await tx.returnItem.findUnique({
        where: { id: input.returnItemId },
        select: { qtyReceived: true, qtyRestocked: true },
      });
      const qty = item ? item.qtyReceived - item.qtyRestocked : 0;
      if (!item || qty <= 0) return null;

      // The row's own columns decide, so a zero here can only mean "nothing left to restock".
      const { count } = await tx.returnItem.updateMany({
        where: {
          id: input.returnItemId,
          qtyRestocked: { lt: prisma.returnItem.fields.qtyReceived },
        },
        data: { qtyRestocked: item.qtyReceived },
      });
      if (count === 0) return null;

      const current = await loadVariant(variantId, tx);
      const nextBalance = current.stockQty + qty;

      const variant = await tx.productVariant.update({
        where: { id: variantId },
        data: {
          stockQty: nextBalance,
          stockStatus: stockStatusFor({
            stockQty: nextBalance,
            lowStockThreshold: current.lowStockThreshold,
            allowBackorder: current.allowBackorder,
            isMadeToOrder: current.product.isMadeToOrder,
          }),
        },
      });

      const entry = await tx.inventoryLedger.create({
        data: {
          variantId,
          delta: qty,
          balanceAfter: nextBalance,
          reason: 'RETURN',
          refType: 'ReturnRequest',
          refId: input.returnRequestId,
          note: input.note,
          actorType: actor.actorType,
          actorId: actor.actorId,
        },
      });

      await catalogOutbox.inventory(tx, current.productId, variantId);

      return {
        snapshot: toSnapshot(variant),
        entry: toLedgerDto(entry),
      };
    });

    if (!result) return null;
    return { snapshot: result.snapshot, entry: result.entry };
  },

  /**
   * A-165 - puts a refunded line's units back on sale exactly once, as `restockReturnItem` does for
   * a return's: the refund item's `restockedQty` moves to its `qty` through a predicated update in
   * the SAME transaction, under the variant's row lock, as the stock and its RETURN ledger row. A
   * line that fails changes nothing (its refund stays unrestocked, for the attention queue); one
   * already back is not put back again. Returns `null` when nothing was left to restock.
   */
  async restockRefundItem(
    input: { refundItemId: string; refundId: string; variantId: string; note: string },
    actor: Actor = { actorType: 'SYSTEM', actorId: null },
  ): Promise<{ snapshot: InventorySnapshotDto; entry: InventoryLedgerEntryDto } | null> {
    const { variantId } = input;

    const result = await runInTransaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM ProductVariant WHERE id = ${variantId} FOR UPDATE`;

      const item = await tx.refundItem.findUnique({
        where: { id: input.refundItemId },
        select: { qty: true, restockedQty: true },
      });
      const qty = item ? item.qty - item.restockedQty : 0;
      if (!item || qty <= 0) return null;

      // The row's own columns decide, so a zero here can only mean "nothing left to restock".
      const { count } = await tx.refundItem.updateMany({
        where: {
          id: input.refundItemId,
          restockedQty: { lt: prisma.refundItem.fields.qty },
        },
        data: { restockedQty: item.qty },
      });
      if (count === 0) return null;

      const current = await loadVariant(variantId, tx);
      const nextBalance = current.stockQty + qty;

      const variant = await tx.productVariant.update({
        where: { id: variantId },
        data: {
          stockQty: nextBalance,
          stockStatus: stockStatusFor({
            stockQty: nextBalance,
            lowStockThreshold: current.lowStockThreshold,
            allowBackorder: current.allowBackorder,
            isMadeToOrder: current.product.isMadeToOrder,
          }),
        },
      });

      const entry = await tx.inventoryLedger.create({
        data: {
          variantId,
          delta: qty,
          balanceAfter: nextBalance,
          reason: 'RETURN',
          refType: 'Refund',
          refId: input.refundId,
          note: input.note,
          actorType: actor.actorType,
          actorId: actor.actorId,
        },
      });

      await catalogOutbox.inventory(tx, current.productId, variantId);

      return {
        snapshot: toSnapshot(variant),
        entry: toLedgerDto(entry),
      };
    });

    if (!result) return null;
    return { snapshot: result.snapshot, entry: result.entry };
  },

  async bulkAdjust(
    items: { variantId: string; delta?: number; absolute?: number; note?: string | null }[],
    reason: InventoryReason,
    actor: Actor,
    audit?: StatusActor,
  ): Promise<
    { variantId: string; ok: boolean; code: string | null; balanceAfter: number | null }[]
  > {
    const results = [];

    for (const item of items) {
      try {
        const { snapshot } = await this.adjust(
          item.variantId,
          {
            ...(item.delta === undefined ? {} : { delta: item.delta }),
            ...(item.absolute === undefined ? {} : { absolute: item.absolute }),
            reason,
            note: item.note ?? null,
          },
          actor,
          audit,
        );
        results.push({
          variantId: item.variantId,
          ok: true,
          code: null,
          balanceAfter: snapshot.stockQty,
        });
      } catch (error) {
        results.push({
          variantId: item.variantId,
          ok: false,
          code: error instanceof AppError ? error.code : 'UNEXPECTED_ERROR',
          balanceAfter: null,
        });
      }
    }

    return results;
  },

  async history(
    variantId: string,
    query: InventoryHistoryQuery,
  ): Promise<PageResult<InventoryLedgerEntryDto>> {
    const args = {
      where: { variantId, ...(query.reason ? { reason: query.reason } : {}) },
    };

    const [items, total] = await Promise.all([
      prisma.inventoryLedger.findMany({
        ...args,
        ...skipTake(query),
        orderBy: orderBy(query.sort, query.order, LEDGER_SORTS, [
          { createdAt: 'desc' },
          { id: 'desc' },
        ]),
      }),
      prisma.inventoryLedger.count(args),
    ]);

    // UX-54: a move about an order (its own, or its return's or refund's) names the order.
    const orders = await orderRepository.ordersForRefs(items);
    return pageResult(
      items.map((row) => {
        const order = orders.get(`${row.refType}:${row.refId}`);
        return {
          ...toLedgerDto(row),
          orderId: order?.orderId ?? null,
          orderNumber: order?.orderNumber ?? null,
        };
      }),
      total,
      query,
    );
  },

  async lowStock(query: LowStockQuery): Promise<PageResult<LowStockItemDto>> {
    const where: Prisma.ProductVariantWhereInput = {
      deletedAt: null,
      isActive: true,
      ...(query.includeBackorder ? {} : { allowBackorder: false }),
      // A made-to-order product is built per order, so its stock count is no risk (stockStatusFor).
      // A product in the trash is not sold at all, so neither are its variants.
      product: { isMadeToOrder: false, deletedAt: null },
      stockQty: { lte: query.threshold ?? prisma.productVariant.fields.lowStockThreshold },
    };

    const [rows, total] = await Promise.all([
      prisma.productVariant.findMany({
        where,
        include: { product: { select: { id: true, name: true } } },
        orderBy: orderBy(query.sort, query.order, LOW_STOCK_SORTS, [{ stockQty: 'asc' }]),
        ...skipTake(query),
      }),
      prisma.productVariant.count({ where }),
    ]);

    const items = rows.map(({ product, ...variant }) => ({
      ...toSnapshot(variant),
      productId: product.id,
      productName: product.name,
      variantName: variant.name,
    }));
    return pageResult(items, total, query);
  },
};
