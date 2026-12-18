import { randomInt } from 'node:crypto';

import type {
  Coupon,
  CustomerGroup,
  DiscountRule,
  Prisma,
  PriceList,
  PriceListItem,
  ShippingPincode,
  ShippingRate,
  ShippingZone,
  TierPrice,
} from '@prisma/client';

import type {
  CouponBulkGenerateInput,
  CouponCreateInput,
  CouponListQuery,
  CouponUpdateInput,
  CustomerGroupCreateInput,
  CustomerGroupUpdateInput,
  DiscountRuleCreateInput,
  DiscountRuleListQuery,
  DiscountRuleUpdateInput,
  PriceListCreateInput,
  PriceListItemsInput,
  PriceListUpdateInput,
  PricingSettingsUpdateInput,
  ShippingPincodeCreateInput,
  ShippingPincodeListQuery,
  ShippingPincodeRangeCreateInput,
  ShippingPincodeRangeListQuery,
  ShippingPincodeRangeUpdateInput,
  ShippingRateCreateInput,
  ShippingRateListQuery,
  ShippingRateUpdateInput,
  ShippingZoneCreateInput,
  ShippingZoneUpdateInput,
  TierPriceCreateInput,
  TierPriceListQuery,
  TierPriceUpdateInput,
} from '@shared/schemas/pricing';
import type { ListQuery } from '@shared/schemas/common';
import type { CustomerStatus } from '@shared/enums';
import type {
  CustomerGroupMemberDto,
  DiscountAction,
  PricingSettings,
  ShippingPincodeRangeDto,
} from '@shared/types/pricing';

import { env } from '../../config/env';
import { prisma } from '../../config/prisma';
import { catalogOutbox, type Aggregate } from '../../events/catalogOutbox';
import { runInTransaction, type OutboxTx } from '../../events/outbox';
import { adminCustomerRepository } from '../../repositories/adminCustomer.repository';
import { discountRuleRepository } from '../../repositories/discountRule.repository';
import {
  notDeleted,
  orderBy,
  pageResult,
  skipTake,
  type PageResult,
} from '../../repositories/helpers';
import { rowLockRepository } from '../../repositories/rowLock.repository';
import {
  shippingPincodeRangeRepository,
  type PincodeRangeWithZone,
} from '../../repositories/shippingPincodeRange.repository';
import { updateVersioned } from '../../repositories/versioned';
import { withProductLabels, type ProductLabelFields } from '../../services/productLabels.service';
import { settingService } from '../../services/setting.service';
import { AppError } from '../../utils/AppError';
import { jsonColumn } from '../../utils/jsonColumn';
import { isUniqueViolation } from '../../utils/prismaErrors';
import { assertWindow } from '../../utils/ranges';
import { auditService, SYSTEM_ACTOR, type StatusActor } from '../auth/audit.service';
import { catalogCacheService } from '../catalog-admin/catalogCache.service';

import { pricingContextLoader } from './pricingContext.loader';
import { taxService } from './tax.service';

/**
 * Admin CRUD for everything the pricing engine reads. Every write invalidates the pricing cache
 * through the existing catalogCache map, which is why an edit is visible on the very next quote.
 */

const appliesToColumn = jsonColumn<Record<string, unknown>>(undefined, 'Coupon.appliesToJson');

/** H2 (A-106): what each pricing list sorts by; otherwise its order as the engine reads it. */
const GROUP_SORTS = ['code', 'name', 'priority', 'createdAt', 'updatedAt'] as const;
const PRICE_LIST_SORTS = [
  'code',
  'name',
  'priority',
  'startsAt',
  'endsAt',
  'createdAt',
  'updatedAt',
] as const;
const TIER_SORTS = ['minQty', 'pricePaise', 'discountBp', 'createdAt', 'updatedAt'] as const;
const COUPON_SORTS = [
  'code',
  'name',
  'usedCount',
  'startsAt',
  'endsAt',
  'createdAt',
  'updatedAt',
] as const;
/** H2 (A-115): the lists that paged only now; otherwise each keeps the order it had. */
const MEMBER_SORTS = ['assignedAt'] as const;
const ZONE_SORTS = ['code', 'name', 'priority', 'createdAt', 'updatedAt'] as const;
const RATE_SORTS = ['name', 'method', 'priority', 'basePaise', 'createdAt', 'updatedAt'] as const;
const PINCODE_SORTS = ['pincode', 'city', 'state', 'createdAt', 'updatedAt'] as const;

/**
 * Groups, price lists and tiers feed a catalog unit price, so each such write announces one
 * re-price of the whole listing index in its own transaction (`repriceAll`, A-129); the caches
 * drop after the commit.
 */
async function touched(): Promise<void> {
  await catalogCacheService.invalidatePricing();
}

function repriceAll(tx: OutboxTx, aggregate: Aggregate): Promise<void> {
  return catalogOutbox.pricing(tx, aggregate);
}

/**
 * Coupons, discount rules, shipping, pricing settings and group membership never change a
 * catalog unit price (engine steps 1-7, the listing index's basis): caches only, nothing announced.
 */
async function touchedCheckout(): Promise<void> {
  await catalogCacheService.invalidatePricing();
}

/* ------------------------------------------------------- customer groups */

export const customerGroupService = {
  async list(query: ListQuery): Promise<PageResult<CustomerGroup>> {
    const args = { where: notDeleted };
    const [items, total] = await Promise.all([
      prisma.customerGroup.findMany({
        ...args,
        ...skipTake(query),
        orderBy: orderBy(query.sort, query.order, GROUP_SORTS, [
          { priority: 'desc' },
          { code: 'asc' },
        ]),
      }),
      prisma.customerGroup.count(args),
    ]);
    return pageResult(items, total, query);
  },

  async get(id: string): Promise<CustomerGroup> {
    const group = await prisma.customerGroup.findFirst({ where: { id, ...notDeleted } });
    if (!group) throw AppError.notFound('Customer group not found', { id });
    return group;
  },

  async create(
    input: CustomerGroupCreateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<CustomerGroup> {
    const clash = await prisma.customerGroup.count({ where: { code: input.code } });
    if (clash > 0) {
      throw AppError.conflict('That group code is already in use', {
        code: input.code,
        field: 'code',
      });
    }

    const group = await runInTransaction(async (tx) => {
      const created = await tx.customerGroup.create({
        data: {
          ...input,
          description: input.description ?? null,
          discountBp: input.discountBp ?? null,
        },
      });
      if (created.isDefault) await demoteOtherDefaultGroups(created.id, tx);
      // A-128: the group commits with its audit row.
      await auditService.recordActionIn(tx, {
        action: 'CREATE',
        entity: 'CustomerGroup',
        entityId: created.id,
        entityLabel: created.name,
        actor,
        meta: { code: created.code },
      });
      await repriceAll(tx, { type: 'CustomerGroup', id: created.id });
      return created;
    });

    await touched();
    return group;
  },

  async update(
    id: string,
    input: CustomerGroupUpdateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<CustomerGroup> {
    const current = await this.get(id);
    // The Part F sweep (class 3, A-273's) - a customer in no group is priced as the default group:
    // switched off in place, or off altogether, it would leave them none, as its delete would
    // (refused below). Making another group the default moves the flag instead.
    const off =
      input.isDefault === false ? 'isDefault' : input.isActive === false ? 'isActive' : null;
    if (current.isDefault && off) {
      throw new AppError(
        409,
        'GROUP_IS_DEFAULT',
        'Customers in no group are priced as this group. Make another group the default first.',
        { id, code: current.code, name: current.name, field: off },
      );
    }
    const { version, ...rest } = input;

    const data: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rest)) {
      if (value !== undefined) data[key] = value;
    }

    const updated = await runInTransaction(async (tx) => {
      // A-128: the group as this transaction found it (the version makes it the one replaced).
      const before = await tx.customerGroup.findUniqueOrThrow({ where: { id } });
      await updateVersioned(tx.customerGroup, 'CustomerGroup', id, version, data);
      const group = await tx.customerGroup.findFirstOrThrow({ where: { id, ...notDeleted } });
      if (group.isDefault) await demoteOtherDefaultGroups(id, tx);
      await auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity: 'CustomerGroup',
        entityId: id,
        entityLabel: group.name,
        actor,
        changes: auditService.recordChanges(before, group),
      });
      await repriceAll(tx, { type: 'CustomerGroup', id });
      return group;
    });

    await touched();
    return updated;
  },

  async remove(id: string, actor: StatusActor = SYSTEM_ACTOR): Promise<void> {
    const group = await this.get(id);
    if (group.isDefault) {
      throw new AppError(409, 'GROUP_IS_DEFAULT', 'The default customer group cannot be removed', {
        id,
      });
    }

    await runInTransaction(async (tx) => {
      await tx.customerGroup.update({
        where: { id },
        data: { deletedAt: new Date(), isActive: false },
      });
      await auditService.recordActionIn(tx, {
        action: 'DELETE',
        entity: 'CustomerGroup',
        entityId: id,
        entityLabel: group.name,
        severity: 'WARNING',
        actor,
        meta: { code: group.code },
      });
      await repriceAll(tx, { type: 'CustomerGroup', id });
    });
    await touched();
  },

  /** A-128: the members it adds and the group's audit row naming them commit together. */
  async addMembers(
    groupId: string,
    customerIds: string[],
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<number> {
    const group = await this.get(groupId);

    const added = await runInTransaction(async (tx) => {
      const joined: string[] = [];
      for (const customerId of customerIds) {
        const existing = await tx.customerGroupMember.findUnique({
          where: { customerId_groupId: { customerId, groupId } },
        });
        if (existing) continue;

        await tx.customerGroupMember.create({ data: { customerId, groupId } });
        joined.push(customerId);
      }
      if (joined.length > 0) {
        await auditService.recordActionIn(tx, {
          action: 'UPDATE',
          entity: 'CustomerGroup',
          entityId: groupId,
          entityLabel: group.name,
          actor,
          meta: { addedMembers: joined.length, customerIds: joined },
        });
      }
      return joined.length;
    });

    await touchedCheckout();
    return added;
  },

  /**
   * A-128 (Appendix E): the members it removes and the group's audit row naming them commit
   * together (removing members wrote no row at all).
   */
  async removeMembers(
    groupId: string,
    customerIds: string[],
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<number> {
    const count = await runInTransaction(async (tx) => {
      const leaving = await tx.customerGroupMember.findMany({
        where: { groupId, customerId: { in: customerIds } },
        select: { customerId: true },
      });
      const { count: removed } = await tx.customerGroupMember.deleteMany({
        where: { groupId, customerId: { in: customerIds } },
      });
      if (removed > 0) {
        const group = await tx.customerGroup.findUnique({
          where: { id: groupId },
          select: { name: true },
        });
        await auditService.recordActionIn(tx, {
          action: 'UPDATE',
          entity: 'CustomerGroup',
          entityId: groupId,
          entityLabel: group?.name ?? null,
          actor,
          meta: { removedMembers: removed, customerIds: leaving.map((row) => row.customerId) },
        });
      }
      return removed;
    });
    await touchedCheckout();
    return count;
  },

  /**
   * A-115: a group's members, paged (R5), the newest first unless `sort` says otherwise, each with
   * who it is (BC-50): the names come in one query for the page, never one per member.
   */
  async members(groupId: string, query: ListQuery): Promise<PageResult<CustomerGroupMemberDto>> {
    const where = { groupId };
    const [rows, total] = await Promise.all([
      prisma.customerGroupMember.findMany({
        where,
        orderBy: orderBy(query.sort, query.order, MEMBER_SORTS, [{ assignedAt: 'desc' }]),
        ...skipTake(query),
      }),
      prisma.customerGroupMember.count({ where }),
    ]);
    const contacts = new Map(
      (await adminCustomerRepository.findContacts(rows.map((row) => row.customerId))).map(
        (customer) => [customer.id, customer],
      ),
    );

    const items = rows.map((row) => {
      const customer = contacts.get(row.customerId);
      return {
        id: row.id,
        customerId: row.customerId,
        groupId: row.groupId,
        assignedAt: row.assignedAt.toISOString(),
        name: customer?.name ?? null,
        email: customer?.email ?? null,
        phone: customer?.phone ?? null,
        status: (customer?.status as CustomerStatus | undefined) ?? null,
      };
    });
    return pageResult(items, total, query);
  },
};

async function demoteOtherDefaultGroups(
  keepId: string,
  client: Prisma.TransactionClient = prisma,
): Promise<void> {
  await client.customerGroup.updateMany({
    where: { id: { not: keepId }, isDefault: true },
    data: { isDefault: false },
  });
}

/* ------------------------------------------------------------ price lists */

export const priceListService = {
  async list(query: ListQuery): Promise<PageResult<PriceList>> {
    const args = { where: notDeleted };
    const [items, total] = await Promise.all([
      prisma.priceList.findMany({
        ...args,
        ...skipTake(query),
        orderBy: orderBy(query.sort, query.order, PRICE_LIST_SORTS, [
          { priority: 'desc' },
          { code: 'asc' },
        ]),
      }),
      prisma.priceList.count(args),
    ]);
    return pageResult(items, total, query);
  },

  async get(id: string): Promise<PriceList> {
    const list = await prisma.priceList.findFirst({ where: { id, ...notDeleted } });
    if (!list) throw AppError.notFound('Price list not found', { id });
    return list;
  },

  async create(input: PriceListCreateInput, actor: StatusActor = SYSTEM_ACTOR): Promise<PriceList> {
    assertWindow(input);
    const clash = await prisma.priceList.count({ where: { code: input.code } });
    if (clash > 0) {
      throw AppError.conflict('That price list code is in use', {
        code: input.code,
        field: 'code',
      });
    }

    const list = await runInTransaction(async (tx) => {
      const created = await tx.priceList.create({
        data: {
          ...input,
          customerGroupId: input.customerGroupId ?? null,
          startsAt: input.startsAt ?? null,
          endsAt: input.endsAt ?? null,
        },
      });
      // A-128: the list commits with its audit row.
      await auditService.recordActionIn(tx, {
        action: 'CREATE',
        entity: 'PriceList',
        entityId: created.id,
        entityLabel: created.name,
        actor,
        meta: { code: created.code },
      });
      await repriceAll(tx, { type: 'PriceList', id: created.id });
      return created;
    });
    await touched();
    return list;
  },

  async update(
    id: string,
    input: PriceListUpdateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<PriceList> {
    assertWindow(input, await this.get(id));
    const { version, ...rest } = input;

    const data: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rest)) {
      if (value !== undefined) data[key] = value;
    }

    await runInTransaction(async (tx) => {
      // A-128: the list as this transaction found it (the version makes it the one replaced).
      const before = await tx.priceList.findUniqueOrThrow({ where: { id } });
      await updateVersioned(tx.priceList, 'PriceList', id, version, data);
      const after = await tx.priceList.findUniqueOrThrow({ where: { id } });
      await auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity: 'PriceList',
        entityId: id,
        entityLabel: after.name,
        actor,
        changes: auditService.recordChanges(before, after),
      });
      await repriceAll(tx, { type: 'PriceList', id });
    });
    await touched();
    return this.get(id);
  },

  async remove(id: string, actor: StatusActor = SYSTEM_ACTOR): Promise<void> {
    const list = await this.get(id);
    await runInTransaction(async (tx) => {
      await tx.priceList.update({
        where: { id },
        data: { deletedAt: new Date(), isActive: false },
      });
      await auditService.recordActionIn(tx, {
        action: 'DELETE',
        entity: 'PriceList',
        entityId: id,
        entityLabel: list.name,
        severity: 'WARNING',
        actor,
        meta: { code: list.code },
      });
      await repriceAll(tx, { type: 'PriceList', id });
    });
    await touched();
  },

  /** UX-71: each item names its product (and a variant item its SKU) beside the ids. */
  async items(priceListId: string): Promise<(PriceListItem & ProductLabelFields)[]> {
    return withProductLabels(
      await prisma.priceListItem.findMany({ where: { priceListId }, take: 2_000 }),
    );
  },

  /**
   * Replaces the whole item set in one transaction — a partial upload never half-applies. The Part
   * F sweep (class 5, b732497's): under the list's row lock and READ COMMITTED, so the delete takes
   * no gap locks. Under REPEATABLE READ two saves of neighbouring lists at once each locked the gap
   * the other inserted into, deadlocked, and one answered 409 WRITE_CONFLICT; two saves of one list
   * now queue on its row, and the later one's items are the list's.
   */
  async setItems(
    priceListId: string,
    input: PriceListItemsInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<number> {
    const list = await this.get(priceListId);

    await runInTransaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM PriceList WHERE id = ${priceListId} FOR UPDATE`;
        const replaced = await tx.priceListItem.count({ where: { priceListId } });
        await tx.priceListItem.deleteMany({ where: { priceListId } });
        for (const item of input.items) {
          await tx.priceListItem.create({
            data: {
              priceListId,
              productId: item.productId ?? null,
              variantId: item.variantId ?? null,
              minQty: item.minQty,
              pricePaise: item.pricePaise,
            },
          });
        }
        // A-128: the items (money) commit with the list's audit row.
        await auditService.recordActionIn(tx, {
          action: 'UPDATE',
          entity: 'PriceList',
          entityId: priceListId,
          entityLabel: list.name,
          severity: 'NOTICE',
          actor,
          changes: auditService.diff({ items: replaced }, { items: input.items.length }),
          meta: { items: input.items.length },
        });
        await repriceAll(tx, { type: 'PriceList', id: priceListId });
      },
      { isolationLevel: 'ReadCommitted' },
    );

    await touched();
    return input.items.length;
  },
};

/* ------------------------------------------------------------ tier prices */

export const tierPriceService = {
  /** UX-71: each tier names its product (and a variant tier its SKU) beside the ids. */
  async list(query: TierPriceListQuery): Promise<PageResult<TierPrice & ProductLabelFields>> {
    const args = {
      where: {
        ...notDeleted,
        ...(query.productId ? { productId: query.productId } : {}),
        ...(query.variantId ? { variantId: query.variantId } : {}),
        ...(query.customerGroupId ? { customerGroupId: query.customerGroupId } : {}),
      },
    };

    const [items, total] = await Promise.all([
      prisma.tierPrice.findMany({
        ...args,
        ...skipTake(query),
        orderBy: orderBy(query.sort, query.order, TIER_SORTS, [{ minQty: 'asc' }]),
      }),
      prisma.tierPrice.count(args),
    ]);
    return pageResult(await withProductLabels(items), total, query);
  },

  async create(input: TierPriceCreateInput, actor: StatusActor = SYSTEM_ACTOR): Promise<TierPrice> {
    const tier = await runInTransaction(async (tx) => {
      const created = await tx.tierPrice.create({
        data: {
          productId: input.productId ?? null,
          variantId: input.variantId ?? null,
          customerGroupId: input.customerGroupId ?? null,
          minQty: input.minQty,
          pricePaise: input.pricePaise ?? null,
          discountBp: input.discountBp ?? null,
          isActive: input.isActive,
        },
      });
      // A-128: the tier (money) commits with its audit row.
      await auditService.recordActionIn(tx, {
        action: 'CREATE',
        entity: 'TierPrice',
        entityId: created.id,
        entityLabel: await tierLabel(tx, created),
        actor,
      });
      await repriceAll(tx, { type: 'TierPrice', id: created.id });
      return created;
    });
    await touched();
    return tier;
  },

  async update(
    id: string,
    input: TierPriceUpdateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<TierPrice> {
    const existing = await prisma.tierPrice.findFirst({ where: { id, ...notDeleted } });
    if (!existing) throw AppError.notFound('Tier price not found', { id });
    const { version, ...rest } = input;

    // F6 - a tier replaces the price or discounts it, never both and never neither: judged on the
    // row the change leaves, as the create's body is.
    const price = rest.pricePaise === undefined ? existing.pricePaise : rest.pricePaise;
    const discount = rest.discountBp === undefined ? existing.discountBp : rest.discountBp;
    if ((price === null) === (discount === null)) {
      throw AppError.validation('Provide exactly one of pricePaise or discountBp', {
        field: 'pricePaise',
      });
    }

    const data: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rest)) {
      if (value !== undefined) data[key] = value;
    }

    const updated = await runInTransaction(async (tx) => {
      // A-128: the tier as this transaction found it, under its row's lock when no version guards
      // the change, so the audit row records what it replaced.
      if (version === undefined) await rowLockRepository.lock(tx, 'TierPrice', id);
      const before = await tx.tierPrice.findUniqueOrThrow({ where: { id } });
      // F6 - a change that carries the version it read is refused when another came first.
      if (version === undefined) {
        await tx.tierPrice.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
      } else {
        await updateVersioned(tx.tierPrice, 'TierPrice', id, version, data);
      }
      const after = await tx.tierPrice.findUniqueOrThrow({ where: { id } });
      await auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity: 'TierPrice',
        entityId: id,
        entityLabel: await tierLabel(tx, after),
        actor,
        changes: auditService.recordChanges(before, after),
      });
      await repriceAll(tx, { type: 'TierPrice', id });
      return after;
    });
    await touched();
    return updated;
  },

  async remove(id: string, actor: StatusActor = SYSTEM_ACTOR): Promise<void> {
    await runInTransaction(async (tx) => {
      const removed = await tx.tierPrice.update({
        where: { id },
        data: { deletedAt: new Date(), isActive: false },
      });
      await auditService.recordActionIn(tx, {
        action: 'DELETE',
        entity: 'TierPrice',
        entityId: id,
        entityLabel: await tierLabel(tx, removed),
        severity: 'WARNING',
        actor,
      });
      await repriceAll(tx, { type: 'TierPrice', id });
    });
    await touched();
  },
};

/**
 * UX-76 - a tier price has no name of its own: it is its product's (or its variant's SKU) from a
 * quantity, as the admin's tier list shows it.
 */
async function tierLabel(
  tx: Prisma.TransactionClient,
  tier: { productId: string | null; variantId: string | null; minQty: number },
): Promise<string> {
  const target = tier.variantId
    ? (await tx.productVariant.findUnique({ where: { id: tier.variantId }, select: { sku: true } }))
        ?.sku
    : tier.productId
      ? (await tx.product.findUnique({ where: { id: tier.productId }, select: { name: true } }))
          ?.name
      : null;
  return `${target ?? 'Every product'}, from ${tier.minQty}`;
}

/* ---------------------------------------------------------------- coupons */

/** A-182: what generated codes are written in - no 0/O or 1/I to misread off a voucher. */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
/**
 * A-182: draws one code of a batch may take before the batch gives up. With the default length a
 * second clash is about one in 10^15; only a short COUPON_CODE_LENGTH whose space is nearly full
 * of one prefix's codes ever reaches the limit.
 */
const CODE_ATTEMPTS = 5;
/** Bounds the batch's one transaction (500 codes at most), below the request deadline. */
const BATCH_TRANSACTION_MS = 20_000;

/** Every character from the CSPRNG: holding one code of a batch tells nothing about the others. */
function drawCouponCode(prefix: string): string {
  let suffix = '';
  for (let i = 0; i < env.COUPON_CODE_LENGTH; i += 1) {
    suffix += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  }
  return `${prefix}${suffix}`.toUpperCase();
}

/** A code for `slot` that no other slot of the batch holds. */
function drawFor(codes: string[], slot: number, prefix: string): string {
  for (;;) {
    const code = drawCouponCode(prefix);
    if (!codes.some((other, index) => index !== slot && other === code)) return code;
  }
}

/**
 * The create's value rule (`couponCreateSchema`), judged on the coupon a write leaves (A-275's
 * class): a PERCENT coupon without `valueBp`, or a FIXED one without `valuePaise`, saves, shows as
 * active and takes nothing off. On a change, `stored` is the row, so a value the change leaves out
 * is the stored one. 422 with `details.field`.
 */
function assertCouponValue(
  type: string,
  input: { valueBp?: number | null; valuePaise?: number | null },
  stored: { valueBp: number | null; valuePaise: number | null } = {
    valueBp: null,
    valuePaise: null,
  },
): void {
  const valueBp = input.valueBp === undefined ? stored.valueBp : input.valueBp;
  const valuePaise = input.valuePaise === undefined ? stored.valuePaise : input.valuePaise;
  if (type === 'PERCENT' && valueBp === null) {
    throw AppError.validation('PERCENT needs valueBp', { field: 'valueBp' });
  }
  if (type === 'FIXED' && valuePaise === null) {
    throw AppError.validation('FIXED needs valuePaise', { field: 'valuePaise' });
  }
}

export const couponAdminService = {
  async list(query: CouponListQuery): Promise<PageResult<Coupon>> {
    const now = new Date();
    const args = {
      where: {
        ...notDeleted,
        ...(query.type ? { type: query.type } : {}),
        ...(query.isActive === undefined ? {} : { isActive: query.isActive }),
        ...(query.q
          ? { OR: [{ code: { contains: query.q.toUpperCase() } }, { name: { contains: query.q } }] }
          : {}),
        ...(query.activeOnly
          ? {
              isActive: true,
              AND: [
                { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
                { OR: [{ endsAt: null }, { endsAt: { gte: now } }] },
              ],
            }
          : {}),
      },
    };

    const [items, total] = await Promise.all([
      prisma.coupon.findMany({
        ...args,
        ...skipTake(query),
        orderBy: orderBy(query.sort, query.order, COUPON_SORTS, [
          { createdAt: 'desc' },
          { id: 'desc' },
        ]),
      }),
      prisma.coupon.count(args),
    ]);
    return pageResult(items, total, query);
  },

  async get(id: string): Promise<Coupon> {
    const coupon = await prisma.coupon.findFirst({ where: { id, ...notDeleted } });
    if (!coupon) throw AppError.notFound('Coupon not found', { id });
    return coupon;
  },

  async create(input: CouponCreateInput, actor: StatusActor = SYSTEM_ACTOR): Promise<Coupon> {
    const code = input.code.trim().toUpperCase();
    const clash = await prisma.coupon.count({ where: { code } });
    if (clash > 0)
      throw AppError.conflict('That coupon code already exists', { code, field: 'code' });

    const { appliesTo, ...rest } = input;
    // A-128: the coupon (money) commits with its audit row.
    const coupon = await runInTransaction(async (tx) => {
      const created = await tx.coupon.create({
        data: {
          ...rest,
          code,
          valueBp: input.valueBp ?? null,
          valuePaise: input.valuePaise ?? null,
          minSubtotalPaise: input.minSubtotalPaise ?? null,
          maxDiscountPaise: input.maxDiscountPaise ?? null,
          usageLimit: input.usageLimit ?? null,
          perCustomerLimit: input.perCustomerLimit ?? null,
          startsAt: input.startsAt ?? null,
          endsAt: input.endsAt ?? null,
          appliesToJson: appliesToColumn.serialize(appliesTo ?? null),
          description: input.description ?? null,
          termsText: input.termsText ?? null,
        },
      });
      await auditService.recordActionIn(tx, {
        action: 'CREATE',
        entity: 'Coupon',
        entityId: created.id,
        entityLabel: created.code,
        severity: 'NOTICE',
        actor,
        meta: { code: created.code },
      });
      return created;
    });

    await touchedCheckout();
    return coupon;
  },

  async update(
    id: string,
    input: CouponUpdateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<Coupon> {
    const stored = await this.get(id);
    assertWindow(input, stored);
    assertCouponValue(stored.type, input, stored);
    const { version, appliesTo, ...rest } = input;

    const data: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rest)) {
      if (value !== undefined) data[key] = value;
    }
    if (appliesTo !== undefined) data.appliesToJson = appliesToColumn.serialize(appliesTo ?? null);

    // A-128: the coupon as this transaction found it (the version makes it the one replaced).
    await runInTransaction(async (tx) => {
      const before = await tx.coupon.findUniqueOrThrow({ where: { id } });
      await updateVersioned(tx.coupon, 'Coupon', id, version, data);
      const after = await tx.coupon.findUniqueOrThrow({ where: { id } });
      await auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity: 'Coupon',
        entityId: id,
        entityLabel: after.code,
        severity: 'NOTICE',
        actor,
        changes: auditService.recordChanges(before, after),
      });
    });
    await touchedCheckout();
    return this.get(id);
  },

  async remove(id: string, actor: StatusActor = SYSTEM_ACTOR): Promise<void> {
    const coupon = await this.get(id);
    await runInTransaction(async (tx) => {
      await tx.coupon.update({ where: { id }, data: { deletedAt: new Date(), isActive: false } });
      await auditService.recordActionIn(tx, {
        action: 'DELETE',
        entity: 'Coupon',
        entityId: id,
        entityLabel: coupon.code,
        severity: 'WARNING',
        actor,
      });
    });
    await touchedCheckout();
  },

  /**
   * Generates unique single-use style codes from a template, e.g. DIWALI-7F3K9QX2.
   *
   * A-182: every character comes from `crypto.randomInt`, and the batch is ONE transaction - all
   * its codes or none, so it never stops half-way. The unique index decides a clash, not a read
   * before the insert: a code that is taken (by an older coupon, or by a batch committing beside
   * this one) is drawn again, up to CODE_ATTEMPTS times; past that the batch answers 409
   * `COUPON_CODES_EXHAUSTED` and stores nothing. The codes are drawn as the call starts and written
   * in index order: a batch waiting on another's uncommitted code holds a gap lock below it, and
   * the other's later codes all sort above it, so two batches queue instead of deadlocking.
   */
  async bulkGenerate(
    input: CouponBulkGenerateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<string[]> {
    // The template is the create shape without its refinement: its window and value are judged
    // here.
    assertWindow(input.template);
    assertCouponValue(input.template.type, input.template);
    const codes: string[] = [];
    while (codes.length < input.count) codes.push(drawFor(codes, codes.length, input.prefix));
    codes.sort();

    const { appliesTo, ...template } = input.template;
    const row = {
      ...template,
      valueBp: input.template.valueBp ?? null,
      valuePaise: input.template.valuePaise ?? null,
      minSubtotalPaise: input.template.minSubtotalPaise ?? null,
      maxDiscountPaise: input.template.maxDiscountPaise ?? null,
      usageLimit: input.template.usageLimit ?? null,
      perCustomerLimit: input.template.perCustomerLimit ?? null,
      startsAt: input.template.startsAt ?? null,
      endsAt: input.template.endsAt ?? null,
      appliesToJson: appliesToColumn.serialize(appliesTo ?? null),
      description: input.template.description ?? null,
      termsText: input.template.termsText ?? null,
    };

    await prisma.$transaction(
      async (tx) => {
        for (let slot = 0; slot < codes.length; slot += 1) {
          for (let attempt = 1; ; attempt += 1) {
            try {
              // One INSERT, no read-back; a clash fails this statement only, never the batch.
              await tx.coupon.createMany({ data: [{ ...row, code: codes[slot]! }] });
              break;
            } catch (error) {
              if (!isUniqueViolation(error, 'code')) throw error;
              if (attempt === CODE_ATTEMPTS) {
                throw new AppError(
                  409,
                  'COUPON_CODES_EXHAUSTED',
                  'Too many codes like these are taken already - choose another prefix',
                  { field: 'prefix', prefix: input.prefix },
                );
              }
              codes[slot] = drawFor(codes, slot, input.prefix);
            }
          }
        }
        // A-128: every code the batch makes commits with its own audit row (its History).
        const created = await tx.coupon.findMany({
          where: { code: { in: codes } },
          select: { id: true, code: true },
        });
        for (const coupon of created) {
          await auditService.recordActionIn(tx, {
            action: 'CREATE',
            entity: 'Coupon',
            entityId: coupon.id,
            entityLabel: coupon.code,
            severity: 'NOTICE',
            actor,
            meta: { batch: { prefix: input.prefix, count: codes.length } },
          });
        }
      },
      { timeout: BATCH_TRANSACTION_MS },
    );

    await touchedCheckout();
    return codes;
  },
};

/* --------------------------------------------------------- discount rules */

const ruleActionsColumn = jsonColumn<DiscountAction[]>(undefined, 'DiscountRule.actionsJson');

/**
 * A-167 (lead decision D6) - never store a rule the engine cannot apply. Free delivery is the whole
 * order's (step 9), so only a CART rule can give it: a LINE rule with a FREE_SHIPPING action would
 * save, show as active and change nothing.
 */
function assertApplicable(rule: { scope: string; actions: readonly DiscountAction[] }): void {
  if (rule.scope === 'LINE' && rule.actions.some((action) => action.type === 'FREE_SHIPPING')) {
    throw new AppError(
      422,
      'DISCOUNT_RULE_UNSUPPORTED',
      'Free delivery is for the whole order: choose "the whole cart", or remove the free delivery.',
      { field: 'scope', scope: rule.scope, action: 'FREE_SHIPPING' },
    );
  }
}

export const discountRuleService = {
  /** UX-71 (BC-62): filtered by text, status, scope, action and active window; paged, sorted. */
  list(query: DiscountRuleListQuery): Promise<PageResult<DiscountRule>> {
    return discountRuleRepository.list(query, new Date());
  },

  async get(id: string): Promise<DiscountRule> {
    const rule = await prisma.discountRule.findFirst({ where: { id, ...notDeleted } });
    if (!rule) throw AppError.notFound('Discount rule not found', { id });
    return rule;
  },

  async create(
    input: DiscountRuleCreateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<DiscountRule> {
    assertApplicable(input);
    assertWindow(input);
    const clash = await prisma.discountRule.count({ where: { code: input.code } });
    if (clash > 0) {
      throw AppError.conflict('That rule code is already in use', {
        code: input.code,
        field: 'code',
      });
    }

    // A-128: the rule (money) commits with its audit row.
    const rule = await runInTransaction(async (tx) => {
      const created = await tx.discountRule.create({
        data: {
          code: input.code,
          name: input.name,
          scope: input.scope,
          priority: input.priority,
          stopFurtherRules: input.stopFurtherRules,
          conditionsJson: JSON.stringify(input.conditions),
          actionsJson: JSON.stringify(input.actions),
          startsAt: input.startsAt ?? null,
          endsAt: input.endsAt ?? null,
          isActive: input.isActive,
          usageLimit: input.usageLimit ?? null,
        },
      });
      await auditService.recordActionIn(tx, {
        action: 'CREATE',
        entity: 'DiscountRule',
        entityId: created.id,
        entityLabel: created.name,
        severity: 'NOTICE',
        actor,
        meta: { code: created.code },
      });
      return created;
    });

    await touchedCheckout();
    return rule;
  },

  async update(
    id: string,
    input: DiscountRuleUpdateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<DiscountRule> {
    const stored = await this.get(id);
    const { version, conditions, actions, ...rest } = input;

    // The combination being stored: a change that touches neither keeps the one stored.
    if (input.scope !== undefined || actions !== undefined) {
      assertApplicable({
        scope: input.scope ?? stored.scope,
        actions: actions ?? ruleActionsColumn.parse(stored.actionsJson, []),
      });
    }
    assertWindow(input, stored);

    const data: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rest)) {
      if (value !== undefined) data[key] = value;
    }
    if (conditions !== undefined) data.conditionsJson = JSON.stringify(conditions);
    if (actions !== undefined) data.actionsJson = JSON.stringify(actions);

    // A-128: the rule as this transaction found it (the version makes it the one replaced).
    await runInTransaction(async (tx) => {
      const before = await tx.discountRule.findUniqueOrThrow({ where: { id } });
      await updateVersioned(tx.discountRule, 'DiscountRule', id, version, data);
      const after = await tx.discountRule.findUniqueOrThrow({ where: { id } });
      await auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity: 'DiscountRule',
        entityId: id,
        entityLabel: after.name,
        severity: 'NOTICE',
        actor,
        changes: auditService.recordChanges(before, after),
      });
    });
    await touchedCheckout();
    return this.get(id);
  },

  async remove(id: string, actor: StatusActor = SYSTEM_ACTOR): Promise<void> {
    const rule = await this.get(id);
    await runInTransaction(async (tx) => {
      await tx.discountRule.update({
        where: { id },
        data: { deletedAt: new Date(), isActive: false },
      });
      await auditService.recordActionIn(tx, {
        action: 'DELETE',
        entity: 'DiscountRule',
        entityId: id,
        entityLabel: rule.name,
        severity: 'WARNING',
        actor,
        meta: { code: rule.code },
      });
    });
    await touchedCheckout();
  },
};

/* --------------------------------------------------------------- shipping */

function toRangeDto(row: PincodeRangeWithZone): ShippingPincodeRangeDto {
  return {
    id: row.id,
    zoneId: row.zoneId,
    zoneCode: row.zone.code,
    zoneName: row.zone.name,
    fromPincode: row.fromPincode,
    toPincode: row.toPincode,
    stateCode: row.stateCode,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** UX-76 - a range is named by the pincodes it holds and its zone, as the admin's list shows it. */
function rangeLabel(row: PincodeRangeWithZone): string {
  return `${row.fromPincode}-${row.toPincode} (${row.zone.name})`;
}

/** A range belongs to a zone that exists: a deleted one would hold it where nothing reads it. */
async function assertRangeZone(zoneId: string): Promise<void> {
  if (!(await shippingPincodeRangeRepository.findZone(zoneId))) {
    throw new AppError(422, 'SHIPPING_ZONE_UNKNOWN', 'There is no such shipping zone', {
      field: 'zoneId',
      zoneId,
    });
  }
}

/**
 * The create's band rule (`shippingRateCreateSchema`), judged on the rate a change leaves (A-275's
 * class): a band that ends below where it starts matches no cart, so the rate saves, shows as active
 * and is never offered. A bound sent alone is judged against the other one as stored; 422 with
 * `details.field` naming the bound that was sent (`maxValue` when both were).
 */
function assertRateBand(
  input: { minValue?: number | null; maxValue?: number | null },
  stored: { minValue: number | null; maxValue: number | null },
): void {
  const minValue = input.minValue === undefined ? stored.minValue : input.minValue;
  const maxValue = input.maxValue === undefined ? stored.maxValue : input.maxValue;
  if (minValue !== null && maxValue !== null && maxValue < minValue) {
    throw AppError.validation('maxValue must be greater than or equal to minValue', {
      field: input.maxValue === undefined ? 'minValue' : 'maxValue',
    });
  }
}

export const shippingAdminService = {
  /**
   * A-115: the zones, paged (R5), by priority unless `sort` says otherwise; two of one priority
   * keep one order by their code, then their id (display only: serviceability does not read it).
   */
  async zones(query: ListQuery): Promise<PageResult<ShippingZone>> {
    const [items, total] = await Promise.all([
      prisma.shippingZone.findMany({
        where: notDeleted,
        orderBy: orderBy(query.sort, query.order, ZONE_SORTS, [
          { priority: 'asc' },
          { code: 'asc' },
        ]),
        ...skipTake(query),
      }),
      prisma.shippingZone.count({ where: notDeleted }),
    ]);
    return pageResult(items, total, query);
  },

  /** A-128: each delivery write (money) commits with its audit row, in one transaction. */
  async createZone(
    input: ShippingZoneCreateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<ShippingZone> {
    const clash = await prisma.shippingZone.count({ where: { code: input.code } });
    if (clash > 0) {
      throw AppError.conflict('That zone code is already in use', {
        code: input.code,
        field: 'code',
      });
    }

    const zone = await runInTransaction(async (tx) => {
      const created = await tx.shippingZone.create({ data: input });
      await auditService.recordActionIn(tx, {
        action: 'CREATE',
        entity: 'ShippingZone',
        entityId: created.id,
        entityLabel: created.name,
        actor,
        meta: { code: created.code },
      });
      return created;
    });
    await touchedCheckout();
    return zone;
  },

  async updateZone(
    id: string,
    input: ShippingZoneUpdateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<ShippingZone> {
    const { version, ...rest } = input;

    const data: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rest)) {
      if (value !== undefined) data[key] = value;
    }

    const zone = await runInTransaction(async (tx) => {
      // The zone as this transaction found it (the version makes it the one replaced).
      const before = await tx.shippingZone.findUnique({ where: { id } });
      await updateVersioned(tx.shippingZone, 'ShippingZone', id, version, data);
      const after = await tx.shippingZone.findUniqueOrThrow({ where: { id } });
      await auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity: 'ShippingZone',
        entityId: id,
        entityLabel: after.name,
        actor,
        changes: before ? auditService.recordChanges(before, after) : null,
      });
      return after;
    });
    await touchedCheckout();
    return zone;
  },

  /** A-128 (Appendix E): a zone's delete wrote no audit row at all. */
  async removeZone(id: string, actor: StatusActor = SYSTEM_ACTOR): Promise<void> {
    await runInTransaction(async (tx) => {
      const zone = await tx.shippingZone.update({
        where: { id },
        data: { deletedAt: new Date(), isActive: false },
      });
      await auditService.recordActionIn(tx, {
        action: 'DELETE',
        entity: 'ShippingZone',
        entityId: id,
        entityLabel: zone.name,
        severity: 'WARNING',
        actor,
        meta: { code: zone.code },
      });
    });
    await touchedCheckout();
  },

  /** A-115: the rates, one zone's with `zoneId`, paged (R5), by zone then priority by default. */
  async rates(query: ShippingRateListQuery): Promise<PageResult<ShippingRate>> {
    const where = { ...notDeleted, ...(query.zoneId ? { zoneId: query.zoneId } : {}) };
    const [items, total] = await Promise.all([
      prisma.shippingRate.findMany({
        where,
        orderBy: orderBy<(typeof RATE_SORTS)[number] | 'zoneId'>(
          query.sort,
          query.order,
          RATE_SORTS,
          [{ zoneId: 'asc' }, { priority: 'asc' }],
        ),
        ...skipTake(query),
      }),
      prisma.shippingRate.count({ where }),
    ]);
    return pageResult(items, total, query);
  },

  async createRate(
    input: ShippingRateCreateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<ShippingRate> {
    const rate = await runInTransaction(async (tx) => {
      const created = await tx.shippingRate.create({
        data: {
          ...input,
          minValue: input.minValue ?? null,
          maxValue: input.maxValue ?? null,
          perUnitPaise: input.perUnitPaise ?? null,
          freeAbovePaise: input.freeAbovePaise ?? null,
          etaMinDays: input.etaMinDays ?? null,
          etaMaxDays: input.etaMaxDays ?? null,
        },
      });
      await auditService.recordActionIn(tx, {
        action: 'CREATE',
        entity: 'ShippingRate',
        entityId: created.id,
        entityLabel: created.name,
        actor,
        meta: { zoneId: created.zoneId, method: created.method, basePaise: created.basePaise },
      });
      return created;
    });
    await touchedCheckout();
    return rate;
  },

  async updateRate(
    id: string,
    input: ShippingRateUpdateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<ShippingRate> {
    const stored = await prisma.shippingRate.findFirst({ where: { id, ...notDeleted } });
    if (!stored) throw AppError.notFound('Shipping rate not found', { id });
    assertRateBand(input, stored);
    const { version, ...rest } = input;

    const data: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rest)) {
      if (value !== undefined) data[key] = value;
    }

    const rate = await runInTransaction(async (tx) => {
      // The rate as this transaction found it (the version makes it the one replaced).
      const before = await tx.shippingRate.findUniqueOrThrow({ where: { id } });
      await updateVersioned(tx.shippingRate, 'ShippingRate', id, version, data);
      const after = await tx.shippingRate.findUniqueOrThrow({ where: { id } });
      await auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity: 'ShippingRate',
        entityId: id,
        entityLabel: after.name,
        actor,
        changes: auditService.recordChanges(before, after),
      });
      return after;
    });
    await touchedCheckout();
    return rate;
  },

  /** A-128 (Appendix E): a rate's delete wrote no audit row at all. */
  async removeRate(id: string, actor: StatusActor = SYSTEM_ACTOR): Promise<void> {
    await runInTransaction(async (tx) => {
      const rate = await tx.shippingRate.update({
        where: { id },
        data: { deletedAt: new Date(), isActive: false },
      });
      await auditService.recordActionIn(tx, {
        action: 'DELETE',
        entity: 'ShippingRate',
        entityId: id,
        entityLabel: rate.name,
        severity: 'WARNING',
        actor,
        meta: { zoneId: rate.zoneId, method: rate.method },
      });
    });
    await touchedCheckout();
  },

  /**
   * A-115: the pincodes, one zone's with `zoneId`, paged (R5) by pincode unless `sort` says
   * otherwise - every one reachable, where the first 1,000 were before.
   */
  async pincodes(query: ShippingPincodeListQuery): Promise<PageResult<ShippingPincode>> {
    const where = query.zoneId ? { zoneId: query.zoneId } : {};
    const [items, total] = await Promise.all([
      prisma.shippingPincode.findMany({
        where,
        orderBy: orderBy(query.sort, query.order, PINCODE_SORTS, [{ pincode: 'asc' }]),
        ...skipTake(query),
      }),
      prisma.shippingPincode.count({ where }),
    ]);
    return pageResult(items, total, query);
  },

  /** A-128 (Appendix E): a pincode's mapping wrote no audit row at all. */
  async createPincode(input: ShippingPincodeCreateInput, actor: StatusActor = SYSTEM_ACTOR) {
    const row = await runInTransaction(async (tx) => {
      const before = await tx.shippingPincode.findUnique({ where: { pincode: input.pincode } });
      const written = await tx.shippingPincode.upsert({
        where: { pincode: input.pincode },
        update: {
          zoneId: input.zoneId,
          city: input.city ?? null,
          state: input.state ?? null,
          stateCode: input.stateCode ?? null,
          isServiceable: input.isServiceable,
          codAvailable: input.codAvailable,
          etaMinDays: input.etaMinDays ?? null,
          etaMaxDays: input.etaMaxDays ?? null,
        },
        create: {
          ...input,
          city: input.city ?? null,
          state: input.state ?? null,
          stateCode: input.stateCode ?? null,
          etaMinDays: input.etaMinDays ?? null,
          etaMaxDays: input.etaMaxDays ?? null,
        },
      });
      await auditService.recordActionIn(tx, {
        action: before ? 'UPDATE' : 'CREATE',
        entity: 'ShippingPincode',
        entityId: written.id,
        entityLabel: written.pincode,
        actor,
        changes: before ? auditService.recordChanges(before, written) : null,
        meta: { zoneId: written.zoneId },
      });
      return written;
    });
    await touchedCheckout();
    return row;
  },

  /** A-128 (Appendix E): a pincode's removal wrote no audit row at all. */
  async removePincode(id: string, actor: StatusActor = SYSTEM_ACTOR): Promise<void> {
    await runInTransaction(async (tx) => {
      const removed = await tx.shippingPincode.delete({ where: { id } });
      await auditService.recordActionIn(tx, {
        action: 'DELETE',
        entity: 'ShippingPincode',
        entityId: id,
        entityLabel: removed.pincode,
        severity: 'WARNING',
        actor,
        meta: { zoneId: removed.zoneId },
      });
    });
    await touchedCheckout();
  },

  async createRange(
    input: ShippingPincodeRangeCreateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<ShippingPincodeRangeDto> {
    await assertRangeZone(input.zoneId);

    const row = await runInTransaction(async (tx) => {
      const created = await shippingPincodeRangeRepository.create(
        { ...input, stateCode: input.stateCode ?? null },
        tx,
      );
      await auditService.recordActionIn(tx, {
        action: 'CREATE',
        entity: 'ShippingPincodeRange',
        entityId: created.id,
        entityLabel: rangeLabel(created),
        actor,
        meta: {
          zoneCode: created.zone.code,
          fromPincode: created.fromPincode,
          toPincode: created.toPincode,
        },
      });
      return created;
    });
    await touchedCheckout();
    return toRangeDto(row);
  },

  /** A-152: the admin's list, by zone, by a pincode the ranges hold, paged (R5). */
  async ranges(query: ShippingPincodeRangeListQuery): Promise<PageResult<ShippingPincodeRangeDto>> {
    const page = await shippingPincodeRangeRepository.list(query);
    return { ...page, items: page.items.map(toRangeDto) };
  },

  /**
   * A-152: an edit names the version it was made from. A bound sent alone is checked against the
   * other one as stored; a zone must exist.
   */
  async updateRange(
    id: string,
    input: ShippingPincodeRangeUpdateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<{ before: ShippingPincodeRangeDto; after: ShippingPincodeRangeDto }> {
    const current = await shippingPincodeRangeRepository.findById(id);
    if (!current) throw AppError.notFound('Pincode range not found', { id });

    const fromPincode = input.fromPincode ?? current.fromPincode;
    const toPincode = input.toPincode ?? current.toPincode;
    if (Number(toPincode) < Number(fromPincode)) {
      const field = input.toPincode === undefined ? 'fromPincode' : 'toPincode';
      throw AppError.validation('The range would end before it starts', {
        field,
        fromPincode,
        toPincode,
      });
    }
    if (input.zoneId !== undefined) await assertRangeZone(input.zoneId);

    const { version, ...rest } = input;
    const data: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rest)) {
      if (value !== undefined) data[key] = value;
    }

    const { replaced, updated } = await runInTransaction(async (tx) => {
      // A-128: the range as this transaction found it (the version makes it the one replaced).
      const found = await shippingPincodeRangeRepository.findById(id, tx);
      const after = await shippingPincodeRangeRepository.update(id, version, data, tx);
      if (!found || !after) throw AppError.notFound('Pincode range not found', { id });
      const strip = (row: ShippingPincodeRangeDto) => ({
        ...row,
        updatedAt: undefined,
        version: undefined,
      });
      await auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity: 'ShippingPincodeRange',
        entityId: id,
        entityLabel: rangeLabel(after),
        actor,
        changes: auditService.diff(strip(toRangeDto(found)), strip(toRangeDto(after))),
      });
      return { replaced: found, updated: after };
    });

    await touchedCheckout();
    return { before: toRangeDto(replaced), after: toRangeDto(updated) };
  },

  /** A-152: hard-deleted, as pincodes are; the answer is the range as it was. */
  async removeRange(
    id: string,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<ShippingPincodeRangeDto> {
    const current = await runInTransaction(async (tx) => {
      const found = await shippingPincodeRangeRepository.findById(id, tx);
      if (!found || !(await shippingPincodeRangeRepository.delete(id, tx))) {
        throw AppError.notFound('Pincode range not found', { id });
      }
      await auditService.recordActionIn(tx, {
        action: 'DELETE',
        entity: 'ShippingPincodeRange',
        entityId: id,
        entityLabel: rangeLabel(found),
        severity: 'WARNING',
        actor,
        meta: {
          zoneCode: found.zone.code,
          fromPincode: found.fromPincode,
          toPincode: found.toPincode,
          stateCode: found.stateCode,
        },
      });
      return found;
    });

    await touchedCheckout();
    return toRangeDto(current);
  },

  /**
   * CSV import: `pincode,city,state,stateCode,isServiceable,codAvailable,etaMinDays,etaMaxDays`.
   * A-128: the file is one transaction with the zone's IMPORT row, so it lands whole with its row
   * or not at all.
   */
  async importPincodes(
    zoneId: string,
    csv: string,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<{ imported: number; skipped: number }> {
    const lines = csv.split(/\r?\n/).filter((line) => line.trim().length > 0);
    const header =
      lines
        .shift()
        ?.split(',')
        .map((column) => column.trim()) ?? [];
    const index = (name: string) => header.indexOf(name);

    let imported = 0;
    let skipped = 0;

    await runInTransaction(async (tx) => {
      for (const line of lines) {
        const cells = line.split(',').map((cell) => cell.trim());
        const pincode = cells[index('pincode')] ?? '';

        if (!/^[1-9][0-9]{5}$/.test(pincode)) {
          skipped += 1;
          continue;
        }

        await tx.shippingPincode.upsert({
          where: { pincode },
          update: { zoneId },
          create: {
            zoneId,
            pincode,
            city: cells[index('city')] || null,
            state: cells[index('state')] || null,
            stateCode: cells[index('stateCode')] || null,
            isServiceable: cells[index('isServiceable')] !== 'false',
            codAvailable: cells[index('codAvailable')] === 'true',
            etaMinDays: Number(cells[index('etaMinDays')]) || null,
            etaMaxDays: Number(cells[index('etaMaxDays')]) || null,
          },
        });
        imported += 1;
      }
      const zone = await tx.shippingZone.findUnique({
        where: { id: zoneId },
        select: { name: true },
      });
      await auditService.recordActionIn(tx, {
        action: 'IMPORT',
        entity: 'ShippingPincode',
        entityId: zoneId,
        entityLabel: zone?.name ?? null,
        severity: 'WARNING',
        actor,
        meta: { imported, skipped },
      });
    });

    await touchedCheckout();
    return { imported, skipped };
  },
};

/* --------------------------------------------------------------- settings */

const SETTING_KEYS: Record<keyof PricingSettingsUpdateInput, { key: string; type: string }> = {
  pricesIncludeTax: { key: 'pricing.prices_include_tax', type: 'boolean' },
  sellerStateCode: { key: 'pricing.seller_state_code', type: 'string' },
  defaultPlaceOfSupply: { key: 'pricing.default_place_of_supply', type: 'string' },
  shippingTaxable: { key: 'pricing.shipping_taxable', type: 'boolean' },
  shippingTaxClassCode: { key: 'pricing.shipping_tax_class_code', type: 'string' },
  roundTotalToRupee: { key: 'pricing.round_total_to_rupee', type: 'boolean' },
  freeShippingThresholdPaise: { key: 'pricing.free_shipping_threshold_paise', type: 'number' },
  showSavingsBadge: { key: 'pricing.show_savings_badge', type: 'boolean' },
  minOrderValuePaise: { key: 'pricing.min_order_value_paise', type: 'number' },
};

/** A-128: the audit row names each setting as the pricing screen does. */
const SETTING_FIELDS: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(SETTING_KEYS).map(([field, { key }]) => [key, field]),
);

export const pricingSettingsService = {
  read(): Promise<PricingSettings> {
    return pricingContextLoader.readAdminSettings();
  },

  /** A-128: the change commits with its audit row (the stored values before and after). */
  async update(
    input: PricingSettingsUpdateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<PricingSettings> {
    // Checked before anything is written: a class that does not exist would tax shipping at a
    // fallback rate no admin chose.
    if (
      input.shippingTaxClassCode !== undefined &&
      !(await taxService.findByCode(input.shippingTaxClassCode))
    ) {
      throw new AppError(
        422,
        'TAX_CLASS_UNKNOWN',
        'No tax class has that code. Choose one of the tax classes.',
        { field: 'shippingTaxClassCode', code: input.shippingTaxClassCode },
      );
    }

    const rows = Object.entries(input).flatMap(([field, value]) => {
      const mapping = SETTING_KEYS[field as keyof PricingSettingsUpdateInput];
      if (value === undefined || !mapping) return [];
      return [
        {
          key: mapping.key,
          value: String(value),
          group: 'pricing',
          valueType: mapping.type,
          isPublic: PUBLIC_SETTING_KEYS.has(mapping.key),
        },
      ];
    });

    // A-146: together, with the outbox row that drops the public settings and tells the storefront.
    await settingService.write('pricing', rows, [], [], {
      actor,
      entity: 'PricingSettings',
      entityId: 'pricing',
      entityLabel: 'Pricing settings',
      fields: SETTING_FIELDS,
    });
    await touchedCheckout();
    return this.read();
  },
};

const PUBLIC_SETTING_KEYS = new Set([
  'pricing.prices_include_tax',
  'pricing.round_total_to_rupee',
  'pricing.free_shipping_threshold_paise',
  'pricing.show_savings_badge',
  'pricing.min_order_value_paise',
]);

/* ---------------------------------------------------------------- explain */

export interface ProductPricingExplanation {
  productId: string;
  sku: string;
  name: string;
  basePricePaise: number;
  taxClassCode: string | null;
  categoryIds: string[];
  adjustments: { id: string; name: string; scope: string; type: string; active: boolean }[];
  tiers: { id: string; minQty: number; pricePaise: number | null; discountBp: number | null }[];
  priceListItems: { id: string; priceListCode: string; pricePaise: number; minQty: number }[];
  coupons: { id: string; code: string; type: string; scopeNote: string }[];
  discountRules: { id: string; code: string; scope: string; priority: number }[];
}

/** Every rule that could ever touch this product — the "why is it this price?" answer. */
export async function explainProduct(productId: string): Promise<ProductPricingExplanation> {
  const product = await prisma.product.findFirst({
    where: { id: productId, ...notDeleted },
    include: {
      taxClass: true,
      categories: { select: { categoryId: true } },
      variants: { where: notDeleted, select: { id: true } },
    },
  });
  if (!product) throw AppError.notFound('Product not found', { productId });

  const categoryIds = product.categories.map((row) => row.categoryId);
  const variantIds = product.variants.map((row) => row.id);

  const [adjustments, tiers, priceListItems, coupons, discountRules] = await Promise.all([
    prisma.priceAdjustment.findMany({
      where: {
        ...notDeleted,
        OR: [
          { scope: 'GLOBAL' },
          { productId },
          { variantId: { in: variantIds } },
          { categoryId: { in: categoryIds } },
        ],
      },
      orderBy: [{ priority: 'asc' }],
    }),
    prisma.tierPrice.findMany({
      where: { ...notDeleted, OR: [{ productId }, { variantId: { in: variantIds } }] },
      orderBy: { minQty: 'asc' },
    }),
    prisma.priceListItem.findMany({
      where: { OR: [{ productId }, { variantId: { in: variantIds } }] },
      include: { priceList: { select: { code: true } } },
    }),
    prisma.coupon.findMany({ where: { ...notDeleted, isActive: true }, take: 200 }),
    prisma.discountRule.findMany({ where: { ...notDeleted, isActive: true }, take: 200 }),
  ]);

  return {
    productId,
    sku: product.sku,
    name: product.name,
    basePricePaise: product.basePricePaise,
    taxClassCode: product.taxClass?.code ?? null,
    categoryIds,
    adjustments: adjustments.map((row) => ({
      id: row.id,
      name: row.name,
      scope: row.scope,
      type: row.adjustmentType,
      active: row.isActive,
    })),
    tiers: tiers.map((row) => ({
      id: row.id,
      minQty: row.minQty,
      pricePaise: row.pricePaise,
      discountBp: row.discountBp,
    })),
    priceListItems: priceListItems.map((row) => ({
      id: row.id,
      priceListCode: row.priceList.code,
      pricePaise: row.pricePaise,
      minQty: row.minQty,
    })),
    coupons: coupons
      .map((coupon) => {
        const appliesTo = appliesToColumn.parseOrNull(coupon.appliesToJson) as {
          productIds?: string[];
          categoryIds?: string[];
          excludeProductIds?: string[];
        } | null;

        if (appliesTo?.excludeProductIds?.includes(productId)) return null;

        const targeted =
          !appliesTo ||
          (!appliesTo.productIds?.length && !appliesTo.categoryIds?.length) ||
          appliesTo.productIds?.includes(productId) ||
          appliesTo.categoryIds?.some((id) => categoryIds.includes(id));

        return targeted
          ? {
              id: coupon.id,
              code: coupon.code,
              type: coupon.type,
              scopeNote: appliesTo ? 'targeted' : 'applies to everything',
            }
          : null;
      })
      .filter((row): row is NonNullable<typeof row> => row !== null),
    discountRules: discountRules.map((rule) => ({
      id: rule.id,
      code: rule.code,
      scope: rule.scope,
      priority: rule.priority,
    })),
  };
}
