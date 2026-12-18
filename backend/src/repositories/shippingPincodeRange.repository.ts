import type { Prisma } from '@prisma/client';

import type { ShippingPincodeRangeListQuery } from '@shared/schemas/pricing';

import { prisma } from '../config/prisma';

import { notDeleted, orderBy, pageResult, skipTake, type PageResult } from './helpers';
import { updateVersioned } from './versioned';

/**
 * A-152 - pincode ranges: the admin's list, edits and deletes, and the precedence serviceability
 * resolves overlapping ranges by. R1: the ranges reach Prisma only through this file.
 */

const withZone = {
  zone: { select: { code: true, name: true, isActive: true, deletedAt: true } },
} satisfies Prisma.ShippingPincodeRangeInclude;

export type PincodeRangeWithZone = Prisma.ShippingPincodeRangeGetPayload<{
  include: typeof withZone;
}>;

const RANGE_SORTABLE = ['fromPincode', 'toPincode', 'createdAt', 'updatedAt'] as const;

/**
 * The precedence when ranges overlap: the narrowest first (it is the more deliberate statement
 * about the pincode), then the newest, then the id, so every reader picks the same range.
 */
export function byPrecedence(a: PincodeRangeWithZone, b: PincodeRangeWithZone): number {
  const width = (row: PincodeRangeWithZone) => Number(row.toPincode) - Number(row.fromPincode);

  return (
    width(a) - width(b) ||
    b.createdAt.getTime() - a.createdAt.getTime() ||
    (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
  );
}

function holding(pincode: string): Prisma.ShippingPincodeRangeWhereInput {
  return { fromPincode: { lte: pincode }, toPincode: { gte: pincode } };
}

export const shippingPincodeRangeRepository = {
  findById(
    id: string,
    client: Prisma.TransactionClient = prisma,
  ): Promise<PincodeRangeWithZone | null> {
    return client.shippingPincodeRange.findUnique({ where: { id }, include: withZone });
  },

  /** The zone a range may name: one that exists and was not deleted. */
  findZone(id: string): Promise<{ id: string } | null> {
    return prisma.shippingZone.findFirst({ where: { id, ...notDeleted }, select: { id: true } });
  },

  /** The ranges of active zones that hold `pincode`, in the order they take precedence. */
  async covering(pincode: string): Promise<PincodeRangeWithZone[]> {
    const rows = await prisma.shippingPincodeRange.findMany({
      where: { ...holding(pincode), zone: { isActive: true, ...notDeleted } },
      include: withZone,
    });
    return rows.sort(byPrecedence);
  },

  async list(query: ShippingPincodeRangeListQuery): Promise<PageResult<PincodeRangeWithZone>> {
    const where: Prisma.ShippingPincodeRangeWhereInput = {
      ...(query.zoneId ? { zoneId: query.zoneId } : {}),
      ...(query.pincode ? holding(query.pincode) : {}),
    };

    // The ranges holding one pincode are few: ordered as serviceability tries them, then paged.
    if (query.pincode && !query.sort) {
      const rows = (await prisma.shippingPincodeRange.findMany({ where, include: withZone })).sort(
        byPrecedence,
      );
      const { skip, take } = skipTake(query);
      return pageResult(rows.slice(skip, skip + take), rows.length, query);
    }

    const [items, total] = await Promise.all([
      prisma.shippingPincodeRange.findMany({
        where,
        include: withZone,
        orderBy: orderBy(query.sort, query.order, RANGE_SORTABLE, [
          { fromPincode: 'asc' },
          { toPincode: 'asc' },
        ]),
        ...skipTake(query),
      }),
      prisma.shippingPincodeRange.count({ where }),
    ]);

    return pageResult(items, total, query);
  },

  /** `client`: the write's own transaction, which also stores its audit row (A-128). */
  create(
    data: Prisma.ShippingPincodeRangeUncheckedCreateInput,
    client: Prisma.TransactionClient = prisma,
  ): Promise<PincodeRangeWithZone> {
    return client.shippingPincodeRange.create({ data, include: withZone });
  },

  /** Optimistic: 409 STALE_RESOURCE when the range moved past `version` (repositories/versioned). */
  async update(
    id: string,
    version: number,
    data: Prisma.ShippingPincodeRangeUncheckedUpdateManyInput,
    client: Prisma.TransactionClient = prisma,
  ): Promise<PincodeRangeWithZone | null> {
    await updateVersioned(client.shippingPincodeRange, 'ShippingPincodeRange', id, version, data);
    return this.findById(id, client);
  },

  /** Hard delete, as for the pincodes beside it; false when the range was already gone. */
  async delete(id: string, client: Prisma.TransactionClient = prisma): Promise<boolean> {
    const { count } = await client.shippingPincodeRange.deleteMany({ where: { id } });
    return count === 1;
  },
};
