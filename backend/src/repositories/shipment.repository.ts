import type { Prisma } from '@prisma/client';

import type { AdminShipmentListQuery, NdrListQuery } from '@shared/schemas/fulfilment';

import { prisma } from '../config/prisma';
import { awbSpellings } from '../modules/fulfilment/awbNumber';
import { VOID_STATUSES } from '../modules/fulfilment/shipmentStateMachine';

import { orderBy, pageResult, skipTake, type PageResult } from './helpers';

/** R1 — the shipment side of Prompt 9B reaches Prisma only through this file. */

const withDetail = {
  items: true,
  events: { orderBy: { occurredAt: 'asc' as const } },
  ndrs: { orderBy: { raisedAt: 'desc' as const } },
  // BC-65 - what the admin's `ShipmentDto` names beside the parcel's own columns.
  order: { select: { orderNumber: true } },
  pickupLocation: { select: { code: true } },
} satisfies Prisma.ShipmentInclude;

export type ShipmentWithDetail = Prisma.ShipmentGetPayload<{ include: typeof withDetail }>;

const SHIPMENT_SORTABLE = ['createdAt', 'shippedAt', 'deliveredAt', 'shipmentNumber'] as const;
/** H2 (A-106): what the NDR list sorts by; otherwise the latest raised first. */
const NDR_SORTABLE = ['raisedAt', 'status', 'attemptCount', 'actedAt'] as const;

export const shipmentRepository = {
  findById(id: string, tx: Prisma.TransactionClient = prisma): Promise<ShipmentWithDetail | null> {
    return tx.shipment.findUnique({ where: { id }, include: withDetail });
  },

  findByNumber(shipmentNumber: string): Promise<ShipmentWithDetail | null> {
    return prisma.shipment.findUnique({ where: { shipmentNumber }, include: withDetail });
  },

  /**
   * The parcel a tracking number names, given the spellings it may be stored in (`awbSpellings`).
   * Two parcels can carry one number (a docket typed twice, two couriers' numbering, one docket
   * stored before B4 and again since): the newest answers, the same one every time.
   */
  findByAwb(spellings: readonly string[]): Promise<ShipmentWithDetail | null> {
    return prisma.shipment.findFirst({
      where: { awbNumber: { in: [...spellings] } },
      include: withDetail,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
  },

  /**
   * How an inbound webhook finds its shipment.
   *
   * Providers are inconsistent about which identifier they echo, so all three are tried in
   * descending order of reliability. A webhook that matches nothing is still persisted as an event
   * — it is evidence, not noise — but it cannot be allowed to touch the wrong shipment.
   */
  findByProviderRef(
    providerCode: string,
    ref: {
      providerShipmentId?: string | null;
      awbNumber?: string | null;
      referenceNumber?: string | null;
    },
  ): Promise<ShipmentWithDetail | null> {
    const clauses: Prisma.ShipmentWhereInput[] = [];

    if (ref.providerShipmentId)
      clauses.push({ providerCode, providerShipmentId: ref.providerShipmentId });
    if (ref.awbNumber) clauses.push({ awbNumber: ref.awbNumber });
    if (ref.referenceNumber) clauses.push({ shipmentNumber: ref.referenceNumber });

    if (clauses.length === 0) return Promise.resolve(null);

    return prisma.shipment.findFirst({ where: { OR: clauses }, include: withDetail });
  },

  listForOrder(
    orderId: string,
    tx: Prisma.TransactionClient = prisma,
  ): Promise<ShipmentWithDetail[]> {
    return tx.shipment.findMany({
      where: { orderId },
      include: withDetail,
      orderBy: { createdAt: 'asc' },
    });
  },

  /**
   * A-090 - when the order's last forward parcel was delivered, dated when it happened (a manual
   * step's staff-entered moment). Null when none has been.
   */
  async lastDeliveredAt(orderId: string): Promise<Date | null> {
    const { _max } = await prisma.shipment.aggregate({
      where: { orderId, direction: 'FORWARD', status: 'DELIVERED' },
      _max: { deliveredAt: true },
    });
    return _max.deliveredAt ?? null;
  },

  /** A-081 - every line of the order's forward parcels, with the parcel's status. */
  async forwardUnits(
    orderId: string,
    db: Prisma.TransactionClient = prisma,
  ): Promise<{ orderItemId: string; qty: number; status: string }[]> {
    const rows = await db.shipmentItem.findMany({
      where: { shipment: { orderId, direction: 'FORWARD' } },
      select: { orderItemId: true, qty: true, shipment: { select: { status: true } } },
    });
    return rows.map((row) => ({
      orderItemId: row.orderItemId,
      qty: row.qty,
      status: row.shipment.status,
    }));
  },

  /**
   * B4 - the live parcel that already carries this docket for this courier (the courier's name
   * compared without regard to case), other than `exceptId`. A cancelled parcel released its
   * docket. A LOCKING read, so it sees every commit whatever the caller's transaction read before:
   * the caller holds the provider's lock (`shippingProviderRepository.lockByCodeIn`), which every
   * manual docket write takes, so of two parcels booking one docket the second sees the first.
   */
  async awbHolderIn(
    tx: Prisma.TransactionClient,
    holder: { providerCode: string; courierName: string; awbNumber: string; exceptId: string },
  ): Promise<{ shipmentNumber: string; orderId: string } | null> {
    const rows = await tx.$queryRaw<{ shipmentNumber: string; orderId: string }[]>`
      SELECT shipmentNumber, orderId FROM Shipment
      WHERE awbNumber = ${holder.awbNumber}
        AND providerCode = ${holder.providerCode}
        AND providerCourierName = ${holder.courierName}
        AND status <> 'CANCELLED'
        AND id <> ${holder.exceptId}
      LIMIT 1
      FOR SHARE`;
    return rows[0] ?? null;
  },

  create(
    data: Prisma.ShipmentCreateInput,
    tx: Prisma.TransactionClient = prisma,
  ): Promise<ShipmentWithDetail> {
    return tx.shipment.create({ data, include: withDetail }) as Promise<ShipmentWithDetail>;
  },

  update(
    id: string,
    data: Prisma.ShipmentUpdateInput,
    tx: Prisma.TransactionClient = prisma,
  ): Promise<ShipmentWithDetail> {
    return tx.shipment.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
      include: withDetail,
    }) as Promise<ShipmentWithDetail>;
  },

  /**
   * A-041 - the one status write of a parcel: a compare-and-set on the status the move was decided
   * from (and on any column the move `expect`s still to hold), in the caller's transaction. False
   * when the parcel had moved on: nothing was written.
   */
  async transitionStatus(
    id: string,
    fromStatus: string,
    data: Prisma.ShipmentUpdateManyMutationInput,
    tx: Prisma.TransactionClient = prisma,
    expect: Prisma.ShipmentWhereInput = {},
  ): Promise<boolean> {
    const { count } = await tx.shipment.updateMany({
      where: { ...expect, id, status: fromStatus },
      data: { ...data, version: { increment: 1 } },
    });
    return count === 1;
  },

  /**
   * A-007 — everything that decides how much COD each parcel collects queues on the order's row,
   * taken FIRST in the transaction (before any shipment row) so two callers can never deadlock.
   */
  async lockOrder(orderId: string, tx: Prisma.TransactionClient): Promise<void> {
    await tx.$queryRaw`SELECT id FROM \`Order\` WHERE id = ${orderId} FOR UPDATE`;
  },

  /** A-007 — what the COD allocation reads, under the order lock: oldest parcel first. */
  async codFacts(orderId: string, tx: Prisma.TransactionClient) {
    const order = await tx.order.findUnique({ where: { id: orderId }, select: { duePaise: true } });
    const codPayments = await tx.payment.count({ where: { orderId, provider: 'COD' } });
    const parcels = await tx.shipment.findMany({
      where: { orderId, direction: 'FORWARD' },
      select: { id: true, status: true, codAmountPaise: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });

    return { duePaise: order?.duePaise ?? 0, isCod: codPayments > 0, parcels };
  },

  setCodAmount(id: string, codAmountPaise: number, tx: Prisma.TransactionClient) {
    return tx.shipment.update({
      where: { id },
      data: { codAmountPaise, version: { increment: 1 } },
    });
  },

  /**
   * A-078 - the units of each line a live FORWARD parcel carries: what a refund can no longer take
   * off the shipping, and - the entire defence against over-shipping - what counts against the
   * ordered quantity (`shipmentService.remainingQuantities`). Void parcels are excluded (A-043:
   * cancelled, back with us, or lost), so their quantities return to the pool and can ship again.
   * Return parcels are goods coming back, never units on their way out: counted as shipped, a unit
   * never sent would no longer be owed (the sweep).
   */
  async forwardParcelledByOrderItem(
    orderId: string,
    tx: Prisma.TransactionClient = prisma,
  ): Promise<Map<string, number>> {
    const rows = await tx.shipmentItem.groupBy({
      by: ['orderItemId'],
      where: { shipment: { orderId, direction: 'FORWARD', status: { notIn: VOID_STATUSES } } },
      _sum: { qty: true },
    });

    return new Map(rows.map((row) => [row.orderItemId, row._sum.qty ?? 0]));
  },

  /**
   * The Part C sweep (class 1) - the order's oldest live FORWARD parcel (neither cancelled, back
   * with us nor lost), read in the caller's transaction: while it has one, the order follows its
   * parcels (A-084) and nobody sets its status by hand. Null when none is live.
   */
  liveForwardParcel(orderId: string, db: Prisma.TransactionClient = prisma) {
    return db.shipment.findFirst({
      where: { orderId, direction: 'FORWARD', status: { notIn: VOID_STATUSES } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, shipmentNumber: true, status: true },
    });
  },

  async listForAdmin(query: AdminShipmentListQuery): Promise<PageResult<ShipmentWithDetail>> {
    // A docket typed in any case, or as a docket stored before B4 was stored (`awbSpellings`).
    const awbHolding = (typed: string): Prisma.ShipmentWhereInput[] =>
      awbSpellings(typed).map((spelling) => ({ awbNumber: { contains: spelling } }));

    const where: Prisma.ShipmentWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.direction ? { direction: query.direction } : {}),
      ...(query.providerCode ? { providerCode: query.providerCode } : {}),
      ...(query.courier ? { providerCourierName: { contains: query.courier } } : {}),
      ...(query.orderNumber ? { order: { orderNumber: { contains: query.orderNumber } } } : {}),
      ...(query.from || query.to
        ? {
            createdAt: {
              ...(query.from ? { gte: query.from } : {}),
              // Half-open: `to` is the first instant left out (a date-only day ends there).
              ...(query.to ? { lt: query.to } : {}),
            },
          }
        : {}),
      AND: [
        ...(query.awb ? [{ OR: awbHolding(query.awb) }] : []),
        ...(query.q
          ? [
              {
                OR: [
                  { shipmentNumber: { contains: query.q } },
                  ...awbHolding(query.q),
                  { order: { orderNumber: { contains: query.q } } },
                ],
              },
            ]
          : []),
      ],
    };

    const [items, total] = await Promise.all([
      prisma.shipment.findMany({
        where,
        include: withDetail,
        orderBy: orderBy(query.sort, query.order, SHIPMENT_SORTABLE, [{ createdAt: 'desc' }]),
        ...skipTake(query),
      }),
      prisma.shipment.count({ where }),
    ]);

    return pageResult(items, total, query);
  },

  /** In-flight shipments the poller should refresh, oldest sync first. */
  findStale(before: Date, limit: number): Promise<ShipmentWithDetail[]> {
    return prisma.shipment.findMany({
      where: {
        status: {
          in: [
            'AWB_ASSIGNED',
            'PICKUP_SCHEDULED',
            'PICKED_UP',
            'IN_TRANSIT',
            'OUT_FOR_DELIVERY',
            'UNDELIVERED',
            'RTO_INITIATED',
          ],
        },
        OR: [{ lastSyncedAt: null }, { lastSyncedAt: { lt: before } }],
      },
      include: withDetail,
      orderBy: { lastSyncedAt: 'asc' },
      take: limit,
    });
  },

  async countsByStatus(): Promise<{ status: string; count: number }[]> {
    const rows = await prisma.shipment.groupBy({ by: ['status'], _count: { _all: true } });
    return rows.map((row) => ({ status: row.status, count: row._count._all }));
  },
};

/* ---------------------------------------------------------------- events */

export const shipmentEventRepository = {
  /**
   * Appends a timeline entry, unless this exact provider scan is already on it.
   *
   * The unique `[shipmentId, dedupeKey]` is what makes a replayed webhook harmless: the insert
   * loses the race, we swallow P2002, and the timeline stays correct. Events without a dedupe key
   * are ours (admin actions, system transitions) and always append.
   */
  async append(
    data: Prisma.ShipmentEventUncheckedCreateInput,
    tx: Prisma.TransactionClient = prisma,
  ): Promise<{ created: boolean }> {
    try {
      await tx.shipmentEvent.create({ data });
      return { created: true };
    } catch (error) {
      if ((error as { code?: string }).code === 'P2002') return { created: false };
      throw error;
    }
  },

  /**
   * A timeline entry of ours (no dedupe key), in the caller's transaction: always written, and
   * returned - a parcel's step is known by it (A-085).
   */
  createIn(tx: Prisma.TransactionClient, data: Prisma.ShipmentEventUncheckedCreateInput) {
    return tx.shipmentEvent.create({ data });
  },

  listFor(shipmentId: string, customerVisibleOnly = false) {
    return prisma.shipmentEvent.findMany({
      where: { shipmentId, ...(customerVisibleOnly ? { isCustomerVisible: true } : {}) },
      orderBy: { occurredAt: 'asc' },
    });
  },
};

/* ------------------------------------------------------------------- NDR */

/**
 * A-088 - a delivery problem still waiting on an outcome: open, decided, or sent back. A-210 - the
 * NDRs a decision is accepted on (with its parcel UNDELIVERED): `ndrService` reads it too.
 */
export const NDR_WAITING_STATUSES = ['OPEN', 'ACTION_REQUESTED', 'RTO'] as const;

/**
 * BC-66 - what the admin's `NdrRecordDto` names of the parcel and its order. A-210 - and the
 * parcel's status, which decides the decisions it still takes (`allowedActions`).
 */
const withNdrParcel = {
  shipment: {
    select: {
      shipmentNumber: true,
      awbNumber: true,
      status: true,
      orderId: true,
      order: { select: { orderNumber: true } },
    },
  },
} satisfies Prisma.NdrRecordInclude;

export type NdrWithParcel = Prisma.NdrRecordGetPayload<{ include: typeof withNdrParcel }>;

export const ndrRepository = {
  findById(id: string, client: Prisma.TransactionClient = prisma) {
    return client.ndrRecord.findUnique({ where: { id }, include: { shipment: true } });
  },

  /** Idempotent on `[shipmentId, providerNdrId]`, so a re-polled NDR updates rather than doubles. */
  async upsertFromProvider(
    shipmentId: string,
    providerNdrId: string,
    data: Omit<Prisma.NdrRecordUncheckedCreateInput, 'shipmentId' | 'providerNdrId'>,
  ) {
    return prisma.ndrRecord.upsert({
      where: { shipmentId_providerNdrId: { shipmentId, providerNdrId } },
      create: { ...data, shipmentId, providerNdrId },
      update: { attemptCount: data.attemptCount ?? 1, reason: data.reason },
    });
  },

  create(data: Prisma.NdrRecordUncheckedCreateInput, tx: Prisma.TransactionClient = prisma) {
    return tx.ndrRecord.create({ data });
  },

  update(id: string, data: Prisma.NdrRecordUpdateInput, tx: Prisma.TransactionClient = prisma) {
    return tx.ndrRecord.update({ where: { id }, data });
  },

  /**
   * A-088 - records a decision on a delivery problem still waiting on one: a compare-and-set on
   * its status (open, decided, or sent back) in the caller's transaction. Null when it was settled
   * meanwhile (its parcel delivered, back with us, cancelled or lost): nothing was written. BC-66:
   * the record decided is read back with its parcel, for the admin's answer.
   */
  async decideIn(
    tx: Prisma.TransactionClient,
    id: string,
    data: Prisma.NdrRecordUpdateManyMutationInput,
  ): Promise<NdrWithParcel | null> {
    const { count } = await tx.ndrRecord.updateMany({
      where: { id, status: { in: [...NDR_WAITING_STATUSES] } },
      data,
    });
    return count === 1
      ? tx.ndrRecord.findUniqueOrThrow({ where: { id }, include: withNdrParcel })
      : null;
  },

  openFor(shipmentId: string, tx: Prisma.TransactionClient = prisma) {
    return tx.ndrRecord.findFirst({
      where: { shipmentId, status: { in: ['OPEN', 'ACTION_REQUESTED'] } },
      orderBy: { raisedAt: 'desc' },
    });
  },

  /**
   * A-088 - the delivery problems of a parcel still waiting on an outcome (open, decided, or sent
   * back), read in the caller's transaction.
   */
  waitingFor(shipmentId: string, tx: Prisma.TransactionClient) {
    return tx.ndrRecord.findMany({
      where: { shipmentId, status: { in: [...NDR_WAITING_STATUSES] } },
      orderBy: { raisedAt: 'asc' },
      select: { id: true, status: true },
    });
  },

  /**
   * A-088 - settles one delivery problem by compare-and-set on a status still waiting on an
   * outcome: false when it was settled already, and then nothing is written.
   */
  async settleIn(
    tx: Prisma.TransactionClient,
    id: string,
    status: 'RESOLVED' | 'CLOSED',
  ): Promise<boolean> {
    const { count } = await tx.ndrRecord.updateMany({
      where: { id, status: { in: [...NDR_WAITING_STATUSES] } },
      data: { status },
    });
    return count === 1;
  },

  /**
   * A-088 - a page of delivery problems still waiting on an outcome whose parcel already ended
   * (`endedStatuses`): what `ndr:settle` repairs. Keyset on the id, strictly after `after` (never a
   * Prisma cursor: the row it would stand on has just been settled and left the filter).
   */
  listUnsettled(endedStatuses: readonly string[], take: number, after?: string) {
    return prisma.ndrRecord.findMany({
      where: {
        status: { in: [...NDR_WAITING_STATUSES] },
        shipment: { status: { in: [...endedStatuses] } },
        ...(after ? { id: { gt: after } } : {}),
      },
      select: {
        id: true,
        status: true,
        shipment: { select: { id: true, shipmentNumber: true, status: true, orderId: true } },
      },
      orderBy: { id: 'asc' },
      take,
    });
  },

  async list(query: NdrListQuery): Promise<PageResult<NdrWithParcel>> {
    const where: Prisma.NdrRecordWhereInput = query.status ? { status: query.status } : {};

    const [items, total] = await Promise.all([
      prisma.ndrRecord.findMany({
        where,
        include: withNdrParcel,
        // A-115: two problems raised in one millisecond keep one order, page after page.
        orderBy: orderBy(query.sort, query.order, NDR_SORTABLE, [
          { raisedAt: 'desc' },
          { id: 'desc' },
        ]),
        ...skipTake(query),
      }),
      prisma.ndrRecord.count({ where }),
    ]);

    return pageResult(items, total, query);
  },
};

/* -------------------------------------------------------------- providers */

const withConfigs = { configs: true } satisfies Prisma.ShippingProviderInclude;
export type ProviderWithConfigs = Prisma.ShippingProviderGetPayload<{
  include: typeof withConfigs;
}>;

export const shippingProviderRepository = {
  findByCode(code: string): Promise<ProviderWithConfigs | null> {
    return prisma.shippingProvider.findUnique({ where: { code }, include: withConfigs });
  },

  /**
   * B4 - takes the provider's row lock for the rest of the caller's transaction: every manual
   * docket written for its parcels queues on it, after the order's lock (always first).
   */
  async lockByCodeIn(tx: Prisma.TransactionClient, code: string): Promise<void> {
    await tx.$queryRaw`SELECT id FROM ShippingProvider WHERE code = ${code} FOR UPDATE`;
  },

  findById(id: string): Promise<ProviderWithConfigs | null> {
    return prisma.shippingProvider.findUnique({ where: { id }, include: withConfigs });
  },

  list(): Promise<ProviderWithConfigs[]> {
    return prisma.shippingProvider.findMany({ include: withConfigs, orderBy: { code: 'asc' } });
  },

  listActive(): Promise<ProviderWithConfigs[]> {
    return prisma.shippingProvider.findMany({
      where: { isActive: true },
      include: withConfigs,
      orderBy: { code: 'asc' },
    });
  },

  findDefault(): Promise<ProviderWithConfigs | null> {
    return prisma.shippingProvider.findFirst({
      where: { isActive: true, isDefault: true },
      include: withConfigs,
    });
  },

  create(data: Prisma.ShippingProviderCreateInput): Promise<ProviderWithConfigs> {
    return prisma.shippingProvider.create({
      data,
      include: withConfigs,
    }) as Promise<ProviderWithConfigs>;
  },

  update(id: string, data: Prisma.ShippingProviderUpdateInput): Promise<ProviderWithConfigs> {
    return prisma.shippingProvider.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
      include: withConfigs,
    }) as Promise<ProviderWithConfigs>;
  },

  /** Exactly one default, enforced by demoting the others in the same transaction. */
  async setDefault(id: string): Promise<void> {
    await prisma.$transaction([
      prisma.shippingProvider.updateMany({
        where: { id: { not: id } },
        data: { isDefault: false },
      }),
      prisma.shippingProvider.update({ where: { id }, data: { isDefault: true } }),
    ]);
  },

  /** Secrets are written key by key so one can be rotated without resubmitting the rest. */
  async putConfig(providerId: string, key: string, value: string, isSecret: boolean) {
    return prisma.shippingProviderConfig.upsert({
      where: { providerId_key: { providerId, key } },
      create: { providerId, key, value, isSecret },
      update: { value, isSecret },
    });
  },

  deleteConfig(providerId: string, key: string) {
    return prisma.shippingProviderConfig.deleteMany({ where: { providerId, key } });
  },

  recordHealth(id: string, healthy: boolean, error: string | null) {
    return prisma.shippingProvider.update({
      where: { id },
      data: healthy
        ? { lastHealthyAt: new Date(), lastError: null }
        : { lastErrorAt: new Date(), lastError: error },
    });
  },
};

/* -------------------------------------------------------- pickup locations */

export const pickupLocationRepository = {
  findById(id: string) {
    return prisma.pickupLocation.findUnique({ where: { id } });
  },

  findByCode(code: string) {
    return prisma.pickupLocation.findUnique({ where: { code } });
  },

  findDefault() {
    return prisma.pickupLocation.findFirst({ where: { isActive: true, isDefault: true } });
  },

  list(activeOnly = false) {
    return prisma.pickupLocation.findMany({
      where: activeOnly ? { isActive: true } : {},
      orderBy: [{ isDefault: 'desc' }, { name: 'asc' }],
    });
  },

  create(data: Prisma.PickupLocationUncheckedCreateInput) {
    return prisma.pickupLocation.create({ data });
  },

  update(id: string, data: Prisma.PickupLocationUpdateInput) {
    return prisma.pickupLocation.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
    });
  },

  async setDefault(id: string): Promise<void> {
    await prisma.$transaction([
      prisma.pickupLocation.updateMany({ where: { id: { not: id } }, data: { isDefault: false } }),
      prisma.pickupLocation.update({ where: { id }, data: { isDefault: true } }),
    ]);
  },
};

/* ----------------------------------------------------- provider operations */

export const providerOperationRepository = {
  findByKey(idempotencyKey: string) {
    return prisma.providerOperation.findUnique({ where: { idempotencyKey } });
  },

  /**
   * Claims an operation key.
   *
   * Returns null when the key already exists — which is the signal that this exact provider call
   * has already been attempted and must be reconciled rather than repeated. Creating a second
   * shipment at the courier is not an error we can refund our way out of.
   */
  async claim(data: Prisma.ProviderOperationUncheckedCreateInput) {
    try {
      return await prisma.providerOperation.create({ data });
    } catch (error) {
      if ((error as { code?: string }).code === 'P2002') return null;
      throw error;
    }
  },

  finish(
    id: string,
    status: string,
    detail: {
      failureKind?: string | null;
      errorMessage?: string | null;
      responseJson?: string | null;
    } = {},
  ) {
    return prisma.providerOperation.update({
      where: { id },
      data: {
        status,
        finishedAt: new Date(),
        failureKind: detail.failureKind ?? null,
        errorMessage: detail.errorMessage ?? null,
        responseJson: detail.responseJson ?? null,
      },
    });
  },

  bumpAttempt(id: string) {
    return prisma.providerOperation.update({
      where: { id },
      data: { attempt: { increment: 1 }, status: 'RETRYING' },
    });
  },

  listFor(entityType: string, entityId: string) {
    return prisma.providerOperation.findMany({
      where: { entityType, entityId },
      orderBy: { startedAt: 'desc' },
    });
  },

  /** Operations that started and never finished — the reconciliation sweep's input. */
  findUnfinished(before: Date, limit: number) {
    return prisma.providerOperation.findMany({
      where: { status: { in: ['PENDING', 'RETRYING'] }, startedAt: { lt: before } },
      orderBy: { startedAt: 'asc' },
      take: limit,
    });
  },
};
