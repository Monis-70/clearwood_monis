import { Prisma } from '@prisma/client';

import { runInTransaction, type OutboxTx } from '../../events/outbox';
import { cartRepository } from '../../repositories/cart.repository';
import { AppError } from '../../utils/AppError';

/**
 * A-092 - the cart's version has one writer. Every write to a cart runs here: in its own
 * transaction it first claims the cart (`cartRepository.claim`) - at the version the shopper saw
 * when they named one (`If-Match`, BC-24) - and holds the cart's row to the commit. Two writes to one
 * cart therefore run one after the other (A-096), and of two writes made from one version exactly
 * one lands; the other is 409 CART_CONFLICT with the version to reload, and wrote nothing.
 */
export function writeCart<T>(
  cartId: string,
  expectedVersion: number | null,
  work: (tx: OutboxTx) => Promise<T>,
): Promise<T> {
  return runInTransaction(
    async (tx) => {
      if (!(await cartRepository.claim(cartId, expectedVersion, tx))) {
        throw cartConflict(await cartRepository.currentVersion(cartId, tx));
      }
      return work(tx);
    },
    // What a write reads after its claim is what every write before it committed.
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  );
}

/** The shopper's view of the cart is older than the cart: reload `currentVersion`. */
export function cartConflict(currentVersion: number): AppError {
  return new AppError(409, 'CART_CONFLICT', 'Your cart changed in another tab — reload', {
    currentVersion,
  });
}

/**
 * A-093 - the sign-in merge moves one cart's lines into another in ONE transaction: it first takes
 * the source (ACTIVE to MERGED, a predicated write), then claims the target as any cart write does,
 * both rows held to the commit and always in that order. False, with nothing written, when another
 * merge took the source first; a failure part-way leaves the source ACTIVE and nothing moved.
 */
export function writeCartPair(
  sourceId: string,
  targetId: string,
  work: (tx: OutboxTx) => Promise<void>,
): Promise<boolean> {
  return runInTransaction(
    async (tx) => {
      if (!(await cartRepository.retireInto(sourceId, targetId, tx))) return false;
      if (!(await cartRepository.claim(targetId, null, tx))) {
        throw cartConflict(await cartRepository.currentVersion(targetId, tx));
      }
      await work(tx);
      return true;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  );
}

/** A request that turns out to write nothing still answers a stale `If-Match` as a write would. */
export function assertVersion(cart: { version: number }, expectedVersion: number | null): void {
  if (expectedVersion !== null && expectedVersion !== cart.version) {
    throw cartConflict(cart.version);
  }
}
