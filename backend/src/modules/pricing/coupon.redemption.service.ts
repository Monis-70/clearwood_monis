import { Prisma, type CouponRedemption } from '@prisma/client';

import type { ListQuery } from '@shared/schemas/common';

import { prisma } from '../../config/prisma';
import { adminCustomerRepository } from '../../repositories/adminCustomer.repository';
import {
  buyerHistoryRepository,
  type BuyerContact,
} from '../../repositories/buyerHistory.repository';
import { orderBy, pageResult, skipTake, type PageResult } from '../../repositories/helpers';
import { orderRepository } from '../../repositories/order.repository';
import { AppError } from '../../utils/AppError';
import { rbacService, type ResolvedPermissions } from '../auth/rbac.service';

import { perBuyerLimit } from './buyer';

/** H2 (A-115): what a coupon's redemption list sorts by; otherwise the latest reserved first. */
const REDEMPTION_SORTS = [
  'reservedAt',
  'confirmedAt',
  'releasedAt',
  'amountPaise',
  'status',
] as const;

/** One redemption as the admin reads it: the row, and who and which order it was (BC-50). */
export type CouponRedemptionDto = CouponRedemption & {
  customerName: string | null;
  customerEmail: string | null;
  orderNumber: string | null;
};

/**
 * Two-phase coupon redemption.
 *
 *   reserve  at checkout — takes a slot against `usageLimit` so two shoppers cannot both spend the
 *            last one; the slot is held, not spent.
 *   confirm  on payment success — turns the reservation into a permanent use.
 *   release  on payment failure, abandonment or cancellation — hands the slot back.
 *
 * `Coupon.usedCount` moves ONLY here, and only through a write whose WHERE clause carries the
 * limit, so a burst of parallel checkouts can never oversell a coupon. Prompt 9 calls
 * confirm/release from the order lifecycle.
 *
 * A redemption leaves RESERVED exactly once (A-005): confirm and release are conditional updates on
 * `status = 'RESERVED'`, and the counter moves only when that update matched, in the same
 * transaction. An abandon and a `payment.failed` releasing one reservation together hand back one
 * slot, not two; a late confirm racing a release loses cleanly instead of keeping a use whose slot
 * was handed back.
 */

export interface ReserveInput {
  couponId: string;
  customerId?: string | null;
  /** A guest's checkout contact: how "once per customer" and "first order" recognise them. */
  contact?: BuyerContact | null;
  orderId?: string | null;
  amountPaise: number;
}

function notEligible(
  couponId: string,
  rejectionCode: 'CUSTOMER_LIMIT_REACHED' | 'FIRST_ORDER_ONLY',
  message: string,
): AppError {
  return new AppError(409, 'COUPON_NOT_ELIGIBLE', message, { couponId, rejectionCode });
}

export const couponRedemptionService = {
  /**
   * Takes a slot. Throws 409 COUPON_EXHAUSTED when the limit is already reached.
   *
   * The limit is enforced by the WHERE clause of the increment, compared against the row's OWN
   * current `usageLimit` rather than a value read a moment earlier, so there is no snapshot to go
   * stale. One statement means MySQL holds the row lock across both the test and the write:
   * concurrent callers serialise on the row and each either takes a slot or is told the coupon is
   * full. Nobody loses a race they then have to retry.
   *
   * It used to read, then `updateMany` on the value it had read, and retry when that matched
   * nothing. SQLite hid the cost by serialising writers; on MySQL twelve callers against a limit
   * of ten produced five successes and seven COUPON_CONFLICTs - two genuine refusals and five
   * callers that had simply run out of retries.
   *
   * The increment and the redemption row commit together. They used to be two statements with a
   * decrement in a catch block, which leaked a slot permanently if the process died between them.
   *
   * A-005 — the per-buyer terms are decided here too, where the money is committed, and not only
   * when the code was applied: `perCustomerLimit` (once for a first-order coupon) and "first
   * order", for a customer or a guest's contact, answer 409 COUPON_NOT_ELIGIBLE. They are read
   * after the increment, under the coupon's row lock, so two placements by one buyer cannot both
   * pass; READ COMMITTED lets those reads see the redemption a previous lock holder committed.
   */
  async reserve(input: ReserveInput, tx?: Prisma.TransactionClient): Promise<CouponRedemption> {
    if (tx) return this.reserveIn(tx, input);
    return prisma.$transaction((own) => this.reserveIn(own, input), {
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
    });
  },

  /**
   * A-027 - the reservation inside the caller's transaction: checkout takes the slot with the order
   * and its stock holds, so a placement that fails afterwards takes no slot. The caller's
   * transaction must read committed rows (ReadCommitted), as the buyer-history checks rely on it.
   */
  async reserveIn(tx: Prisma.TransactionClient, input: ReserveInput): Promise<CouponRedemption> {
    const now = new Date();

    // A-004 — active and inside its window at the moment money is committed, not merely when
    // the code was applied: a coupon switched off or expired since then takes no slot.
    const { count } = await tx.coupon.updateMany({
      where: {
        id: input.couponId,
        deletedAt: null,
        isActive: true,
        AND: [
          { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
          { OR: [{ endsAt: null }, { endsAt: { gte: now } }] },
          {
            OR: [{ usageLimit: null }, { usedCount: { lt: prisma.coupon.fields.usageLimit } }],
          },
        ],
      },
      data: { usedCount: { increment: 1 } },
    });

    if (count === 0) {
      // Only now is a read worth paying for: it separates "no such coupon", "not usable" and
      // "full".
      const coupon = await tx.coupon.findFirst({
        where: { id: input.couponId, deletedAt: null },
        select: { id: true, usageLimit: true, isActive: true, startsAt: true, endsAt: true },
      });

      if (!coupon) throw AppError.notFound('Coupon not found', { couponId: input.couponId });

      const usable =
        coupon.isActive &&
        (!coupon.startsAt || coupon.startsAt <= now) &&
        (!coupon.endsAt || coupon.endsAt >= now);
      if (!usable) {
        throw new AppError(409, 'COUPON_NOT_ACTIVE', 'This coupon can no longer be used', {
          couponId: coupon.id,
        });
      }

      throw new AppError(409, 'COUPON_EXHAUSTED', 'This coupon has been fully claimed', {
        couponId: coupon.id,
        usageLimit: coupon.usageLimit,
      });
    }

    const terms = await tx.coupon.findUniqueOrThrow({
      where: { id: input.couponId },
      select: { perCustomerLimit: true, firstOrderOnly: true },
    });
    const limit = perBuyerLimit(terms);

    if (limit !== null || terms.firstOrderOnly) {
      const buyer = await buyerHistoryRepository.resolve(
        input.customerId ?? null,
        input.customerId ? null : (input.contact ?? null),
        tx,
      );

      if (buyer) {
        const used =
          limit === null
            ? 0
            : await buyerHistoryRepository.countRedemptions(buyer, input.couponId, tx);
        if (limit !== null && used >= limit) {
          throw notEligible(
            input.couponId,
            'CUSTOMER_LIMIT_REACHED',
            'You have already used this coupon',
          );
        }

        if (
          terms.firstOrderOnly &&
          (await buyerHistoryRepository.hasPriorOrder(buyer, input.orderId ?? null, tx))
        ) {
          throw notEligible(
            input.couponId,
            'FIRST_ORDER_ONLY',
            'This coupon is for first orders only',
          );
        }
      }
    }

    return tx.couponRedemption.create({
      data: {
        couponId: input.couponId,
        customerId: input.customerId ?? null,
        orderId: input.orderId ?? null,
        amountPaise: input.amountPaise,
        status: 'RESERVED',
      },
    });
  },

  /** Idempotent: confirming an already-confirmed reservation changes nothing. */
  async confirm(redemptionId: string, orderId?: string): Promise<CouponRedemption> {
    // The slot was taken at reserve, so confirming moves no counter: one conditional update.
    await prisma.couponRedemption.updateMany({
      where: { id: redemptionId, status: 'RESERVED' },
      data: {
        status: 'CONFIRMED',
        confirmedAt: new Date(),
        ...(orderId ? { orderId } : {}),
      },
    });

    const redemption = await prisma.couponRedemption.findUnique({ where: { id: redemptionId } });
    if (!redemption) throw AppError.notFound('Redemption not found', { redemptionId });

    if (redemption.status === 'RELEASED') {
      throw new AppError(
        409,
        'REDEMPTION_RELEASED',
        'This reservation was already released and cannot be confirmed',
        { redemptionId },
      );
    }

    return redemption;
  },

  /** Idempotent: releasing twice, or twice at once, returns the slot exactly once. */
  async release(redemptionId: string): Promise<CouponRedemption> {
    const redemption = await prisma.couponRedemption.findUnique({ where: { id: redemptionId } });
    if (!redemption) throw AppError.notFound('Redemption not found', { redemptionId });
    if (redemption.status !== 'RESERVED') return redemption;

    await prisma.$transaction(async (tx) => {
      const { count } = await tx.couponRedemption.updateMany({
        where: { id: redemptionId, status: 'RESERVED' },
        data: { status: 'RELEASED', releasedAt: new Date() },
      });

      if (count === 1) {
        await tx.coupon.updateMany({
          where: { id: redemption.couponId, usedCount: { gt: 0 } },
          data: { usedCount: { decrement: 1 } },
        });
      }
    });

    return prisma.couponRedemption.findUniqueOrThrow({ where: { id: redemptionId } });
  },

  /**
   * A-115: a coupon's redemptions, paged (R5), the latest reserved first unless `sort` says
   * otherwise; each names its customer and order beside their ids (BC-50's shape, A-151), read in
   * one query each for the page. A closed account names no one; a guest's has no customer. The
   * Part H sweep (class 5): the customer's name and email go only to a `viewer` who may read
   * customers (`order.customer.read`, A-020's rule); to anyone else they are null.
   */
  async list(
    couponId: string,
    query: ListQuery,
    viewer: Pick<ResolvedPermissions, 'permissions' | 'isSuperAdmin'>,
  ): Promise<PageResult<CouponRedemptionDto>> {
    const where = { couponId };
    const [rows, total] = await Promise.all([
      prisma.couponRedemption.findMany({
        where,
        orderBy: orderBy(query.sort, query.order, REDEMPTION_SORTS, [{ reservedAt: 'desc' }]),
        ...skipTake(query),
      }),
      prisma.couponRedemption.count({ where }),
    ]);
    const idsOf = (pick: (row: CouponRedemption) => string | null): string[] => [
      ...new Set(rows.map(pick).filter((id): id is string => id !== null)),
    ];
    const named = rbacService.can(viewer, 'order.customer.read');
    const [contacts, orderNumbers] = await Promise.all([
      named ? adminCustomerRepository.findContacts(idsOf((row) => row.customerId)) : [],
      orderRepository.numbersFor(idsOf((row) => row.orderId)),
    ]);
    const customers = new Map(contacts.map((customer) => [customer.id, customer]));

    const items = rows.map((row) => {
      const customer = row.customerId ? customers.get(row.customerId) : undefined;
      return {
        ...row,
        customerName: customer?.name ?? null,
        customerEmail: customer?.email ?? null,
        orderNumber: row.orderId ? (orderNumbers.get(row.orderId) ?? null) : null,
      };
    });
    return pageResult(items, total, query);
  },

  async countFor(
    couponId: string,
  ): Promise<{ reserved: number; confirmed: number; released: number }> {
    const grouped = await prisma.couponRedemption.groupBy({
      by: ['status'],
      where: { couponId },
      _count: { _all: true },
    });

    const find = (status: string) => grouped.find((row) => row.status === status)?._count._all ?? 0;

    return {
      reserved: find('RESERVED'),
      confirmed: find('CONFIRMED'),
      released: find('RELEASED'),
    };
  },
};
