import type { Prisma } from '@prisma/client';

import { prisma } from '../config/prisma';

/**
 * Who a buyer is, for "first order" and "once per customer" (AUDIT A-005).
 *
 * A signed-in customer is their account plus the email and phone they have PROVEN. A guest is the
 * contact they gave at checkout, plus any account that has proven that email or phone. An
 * unproven identifier on an account never counts: somebody who typed another person's number must
 * not use up that person's first order. A guest's own contact is unverified (AUDIT A-026), so for
 * guests this is a speed bump against casual reuse; the guarantee is for signed-in customers.
 */
export interface BuyerContact {
  email?: string | null;
  phone?: string | null;
}

export interface Buyer {
  customerIds: string[];
  emails: string[];
  phones: string[];
}

type Db = Prisma.TransactionClient | typeof prisma;

/** States in which an order never happened, as far as "first order" is concerned. */
const NOT_AN_ORDER = ['DRAFT', 'PAYMENT_FAILED', 'CANCELLED', 'EXPIRED'];

/** Redemptions that hold a use or have spent one. */
const HOLDING = ['RESERVED', 'CONFIRMED'];

/** Guest orders carry the contact; orders placed signed in carry the account. */
function ordersOf(buyer: Buyer): Prisma.OrderWhereInput[] {
  return [
    ...(buyer.customerIds.length > 0 ? [{ customerId: { in: buyer.customerIds } }] : []),
    ...guestOrdersOf(buyer),
  ];
}

function guestOrdersOf(buyer: Buyer): Prisma.OrderWhereInput[] {
  return [
    ...(buyer.emails.length > 0 ? [{ guestEmail: { in: buyer.emails } }] : []),
    ...(buyer.phones.length > 0 ? [{ guestPhone: { in: buyer.phones } }] : []),
  ];
}

export const buyerHistoryRepository = {
  /** `null` when nothing identifies the buyer yet: a guest whose contact nobody has asked for. */
  async resolve(
    customerId: string | null,
    contact: BuyerContact | null,
    db: Db = prisma,
  ): Promise<Buyer | null> {
    if (customerId) {
      const customer = await db.customer.findUnique({
        where: { id: customerId },
        select: { email: true, emailVerifiedAt: true, phone: true, phoneVerifiedAt: true },
      });

      return {
        customerIds: [customerId],
        emails: customer?.email && customer.emailVerifiedAt ? [customer.email] : [],
        phones: customer?.phone && customer.phoneVerifiedAt ? [customer.phone] : [],
      };
    }

    const email = contact?.email || null;
    const phone = contact?.phone || null;
    if (!email && !phone) return null;

    const owners = await db.customer.findMany({
      where: {
        OR: [
          ...(email ? [{ email, emailVerifiedAt: { not: null } }] : []),
          ...(phone ? [{ phone, phoneVerifiedAt: { not: null } }] : []),
        ],
      },
      select: { id: true },
    });

    return {
      customerIds: owners.map((owner) => owner.id),
      emails: email ? [email] : [],
      phones: phone ? [phone] : [],
    };
  },

  /** Has an order of this buyer, other than `exceptOrderId`, really happened? */
  async hasPriorOrder(
    buyer: Buyer,
    exceptOrderId: string | null = null,
    db: Db = prisma,
  ): Promise<boolean> {
    const branches = ordersOf(buyer);
    if (branches.length === 0) return false;

    const prior = await db.order.findFirst({
      where: {
        status: { notIn: NOT_AN_ORDER },
        ...(exceptOrderId ? { id: { not: exceptOrderId } } : {}),
        OR: branches,
      },
      select: { id: true },
    });

    return prior !== null;
  },

  /** The uses of one coupon this buyer holds or has spent, signed in or as a guest. */
  async countRedemptions(buyer: Buyer, couponId: string, db: Db = prisma): Promise<number> {
    const guestBranches = guestOrdersOf(buyer);
    const guestOrders =
      guestBranches.length > 0
        ? await db.order.findMany({ where: { OR: guestBranches }, select: { id: true } })
        : [];

    const branches: Prisma.CouponRedemptionWhereInput[] = [
      ...(buyer.customerIds.length > 0 ? [{ customerId: { in: buyer.customerIds } }] : []),
      ...(guestOrders.length > 0
        ? [{ orderId: { in: guestOrders.map((order) => order.id) } }]
        : []),
    ];
    if (branches.length === 0) return 0;

    return db.couponRedemption.count({
      where: { couponId, status: { in: HOLDING }, OR: branches },
    });
  },
};
