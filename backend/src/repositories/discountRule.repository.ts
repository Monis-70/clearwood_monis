import type { DiscountRule, Prisma } from '@prisma/client';

import type { DiscountRuleStatus } from '@shared/enums';
import type { DiscountRuleListQuery } from '@shared/schemas/pricing';

import { prisma } from '../config/prisma';

import { notDeleted, orderBy, pageResult, skipTake, type PageResult } from './helpers';

/** R1 - automatic discount rules, as the admin lists them (UX-71). */

const SORTABLE = [
  'priority',
  'code',
  'name',
  'startsAt',
  'endsAt',
  'createdAt',
  'updatedAt',
] as const;

/**
 * The admin's own reading of a rule's state at `now` (its schedule badge): switched off, then a
 * window that closed (the end is exclusive, S4), one not open yet, a usage limit reached.
 */
function statusWhere(status: DiscountRuleStatus, now: Date): Prisma.DiscountRuleWhereInput {
  const started: Prisma.DiscountRuleWhereInput = {
    OR: [{ startsAt: null }, { startsAt: { lte: now } }],
  };
  const notEnded: Prisma.DiscountRuleWhereInput = {
    OR: [{ endsAt: null }, { endsAt: { gt: now } }],
  };
  const usedUp: Prisma.DiscountRuleWhereInput = {
    usageLimit: { not: null },
    usedCount: { gte: prisma.discountRule.fields.usageLimit },
  };

  switch (status) {
    case 'OFF':
      return { isActive: false };
    case 'ENDED':
      return { isActive: true, endsAt: { lte: now } };
    case 'SCHEDULED':
      return { isActive: true, startsAt: { gt: now }, AND: [notEnded] };
    case 'USED_UP':
      return { isActive: true, AND: [started, notEnded, usedUp] };
    case 'ACTIVE':
      return { isActive: true, AND: [started, notEnded, { NOT: usedUp }] };
  }
}

export const discountRuleRepository = {
  async list(query: DiscountRuleListQuery, now: Date): Promise<PageResult<DiscountRule>> {
    const where: Prisma.DiscountRuleWhereInput = {
      ...notDeleted,
      ...(query.scope ? { scope: query.scope } : {}),
      AND: [
        ...(query.q
          ? [{ OR: [{ code: { contains: query.q } }, { name: { contains: query.q } }] }]
          : []),
        ...(query.status ? [statusWhere(query.status, now)] : []),
        // Actions are stored as JSON written by the API: `"type":"<TYPE>"` names one.
        ...(query.action ? [{ actionsJson: { contains: `"type":"${query.action}"` } }] : []),
        // The window [startsAt, endsAt) overlaps [activeFrom, activeTo); none overlaps all.
        ...(query.activeFrom
          ? [{ OR: [{ endsAt: null }, { endsAt: { gt: query.activeFrom } }] }]
          : []),
        ...(query.activeTo
          ? [{ OR: [{ startsAt: null }, { startsAt: { lt: query.activeTo } }] }]
          : []),
      ],
    };

    const [items, total] = await Promise.all([
      prisma.discountRule.findMany({
        where,
        ...skipTake(query),
        orderBy: orderBy(query.sort, query.order, SORTABLE, [{ priority: 'asc' }, { code: 'asc' }]),
      }),
      prisma.discountRule.count({ where }),
    ]);
    return pageResult(items, total, query);
  },
};
