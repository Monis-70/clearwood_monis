import type { Prisma } from '@prisma/client';

import type { ReturnStatus } from '@shared/enums';
import type {
  AdminReturnListQuery,
  ReturnApproveInput,
  ReturnCreateInput,
  ReturnInspectInput,
  ReturnRejectInput,
} from '@shared/schemas/fulfilment';

import { logger } from '../../config/logger';
import { prisma } from '../../config/prisma';
import { orderRepository, type OrderWithDetail } from '../../repositories/order.repository';
import { returnRepository, type ReturnWithDetail } from '../../repositories/return.repository';
import { shipmentRepository } from '../../repositories/shipment.repository';
import { AppError } from '../../utils/AppError';
import { clock } from '../../utils/clock';
import type { RequestContext } from '../../utils/requestContext';
import { auditService } from '../auth/audit.service';
import { inventoryService } from '../catalog-admin/inventory.service';
import { orderStateMachine } from '../orders/orderStateMachine';
import { refundService } from '../payments/refund/refund.service';

import { fulfilmentNumberService } from './fulfilmentNumber.service';
import {
  assertTransition,
  COMPLETION_LEASE_MS,
  RETURN_TRANSITIONS,
  returnAllowedActions,
  withinReturnWindow,
} from './returnStateMachine';
import { shippingSettingsService } from './shippingSettings.service';

export { RETURN_TRANSITIONS };

/**
 * Returns: goods coming back, and the money that follows them.
 *
 * FOUR RULES:
 *
 *  1. **Only what was delivered can come back.** A return is checked against the frozen order lines
 *     minus anything already returned, so the same chair cannot be returned twice.
 *  2. **The window is real.** Outside the return window (`fulfilment.return_window_days`, the
 *     admin's setting the storefront shows) - whole IST days from the delivery day, dated when the
 *     goods arrived (A-090) - a customer cannot raise one; an admin still can, because goodwill is
 *     a business decision and the system should not forbid it.
 *  3. **Approval decides quantities, inspection decides condition.** They are separate steps
 *     because they happen at different times and by different people — approving is a promise,
 *     inspecting is what we found in the box.
 *  4. **Only RESELLABLE goods go back on sale**, and only through `inventory.service`. A scratched
 *     sofa put back into stock is a scratched sofa sold to somebody else.
 *
 * Every status write is a compare-and-set on the status the step was decided from, in one
 * transaction with the step's other columns and its audit row (A-041, UX-45): of two admins
 * approving and rejecting one return, one lands and the other is told (409 RETURN_CHANGED).
 */

interface Actor {
  actorType: 'ADMIN' | 'CUSTOMER' | 'SYSTEM';
  actorId?: string | null;
  actorName?: string | null;
  actorEmail?: string | null;
  request?: RequestContext | null;
}

/** Columns a step writes with the status - never the status itself. */
type ReturnStepData = Omit<Prisma.ReturnRequestUpdateManyMutationInput, 'status'> & {
  status?: never;
};

/**
 * One step of a return, in the caller's transaction: the compare-and-set on the status `request`
 * was read in, then its audit row. A step that lost a race writes nothing and answers 409
 * RETURN_CHANGED with what the return is now; the transaction rolls back with it.
 */
async function stepIn(
  tx: Prisma.TransactionClient,
  request: ReturnWithDetail,
  to: ReturnStatus,
  actor: Actor,
  data: ReturnStepData = {},
  audit: Record<string, unknown> = {},
): Promise<void> {
  const from = request.status as ReturnStatus;
  assertTransition(request.returnNumber, from, to);

  if (!(await returnRepository.transitionStatus(request.id, from, { ...data, status: to }, tx))) {
    const actual = await returnRepository.statusOf(request.id, tx);
    throw new AppError(
      409,
      'RETURN_CHANGED',
      `Return ${request.returnNumber} changed while you were working on it — reload and try again`,
      { returnNumber: request.returnNumber, from, to, actual },
    );
  }

  await auditService.recordStatusChangeIn(tx, {
    entity: 'ReturnRequest',
    entityId: request.id,
    from,
    to,
    actor,
    after: audit,
    meta: { returnNumber: request.returnNumber, orderId: request.orderId },
    ...(to === 'REJECTED' || to === 'CANCELLED' ? { severity: 'WARNING' as const } : {}),
  });
}

/** Statuses from which goods can legitimately be sent back. */
const RETURNABLE_ORDER_STATUSES = ['DELIVERED', 'RETURN_REQUESTED', 'PARTIALLY_REFUNDED'];

export const returnService = {
  /* ------------------------------------------------------------ mapping */

  toDto(request: ReturnWithDetail) {
    return {
      id: request.id,
      returnNumber: request.returnNumber,
      orderId: request.orderId,
      status: request.status,
      reason: request.reason,
      reasonNote: request.reasonNote,
      resolution: request.resolution,
      isExchange: request.isExchange,
      requestedAmountPaise: request.requestedAmountPaise,
      approvedAmountPaise: request.approvedAmountPaise,
      refundedAmountPaise: request.refundedAmountPaise,
      refundId: request.refundId,
      rejectedReason: request.rejectedReason,
      requestedAt: request.createdAt.toISOString(),
      approvedAt: request.approvedAt?.toISOString() ?? null,
      receivedAt: request.receivedAt?.toISOString() ?? null,
      inspectedAt: request.inspectedAt?.toISOString() ?? null,
      completedAt: request.completedAt?.toISOString() ?? null,
      items: request.items.map((item) => ({
        id: item.id,
        orderItemId: item.orderItemId,
        sku: item.sku,
        productName: item.productName,
        variantName: item.variantName,
        qtyRequested: item.qtyRequested,
        qtyApproved: item.qtyApproved,
        qtyReceived: item.qtyReceived,
        qtyRestocked: item.qtyRestocked,
        condition: item.condition,
        inspectionNote: item.inspectionNote,
        refundableAmountPaise: item.refundableAmountPaise,
      })),
      shipments: request.shipments.map((shipment) => ({
        shipmentNumber: shipment.shipmentNumber,
        status: shipment.status,
        awbNumber: shipment.awbNumber,
      })),
    };
  },

  /** The admin's view: the return and what staff can do to it now (D10). */
  toAdminDto(request: ReturnWithDetail) {
    return { ...returnService.toDto(request), allowedActions: returnAllowedActions(request) };
  },

  /* ------------------------------------------------------------ reading */

  async getByNumber(returnNumber: string): Promise<ReturnWithDetail> {
    const found = await returnRepository.findByNumber(returnNumber);
    if (!found) throw AppError.notFound('Return not found');
    return found;
  },

  listForAdmin(query: AdminReturnListQuery) {
    return returnRepository.listForAdmin(query);
  },

  listForOrder(orderId: string) {
    return returnRepository.listForOrder(orderId);
  },

  /**
   * What is still eligible to come back on this order.
   *
   * Derived every time rather than tracked in a column, because a counter that drifts eventually
   * lets somebody return four chairs out of three.
   */
  async returnableQuantities(order: OrderWithDetail) {
    const returned = await returnRepository.returnedQtyByOrderItem(order.id);

    return order.items.map((item) => {
      const already = returned.get(item.id) ?? 0;
      // Cancelled units never shipped, and refunded units are already settled.
      const eligible = Math.max(item.qty - item.cancelledQty - item.refundedQty, 0);

      return {
        orderItemId: item.id,
        sku: item.sku,
        productName: item.productName,
        variantName: item.variantName,
        ordered: item.qty,
        returned: already,
        remaining: Math.max(eligible - already, 0),
        unitPricePaise: item.unitPricePaise,
        lineTotalPaise: item.lineTotalPaise,
        taxPaise: item.taxPaise,
      };
    });
  },

  /**
   * A-090 - when the order's goods reached the customer: the last forward parcel's delivery, dated
   * when it happened (`deliveredAt`); for an order marked delivered without a delivered parcel,
   * its DELIVERED history entry. Null while nothing has been delivered.
   */
  async deliveredAt(order: OrderWithDetail): Promise<Date | null> {
    const parcel = await shipmentRepository.lastDeliveredAt(order.id);
    if (parcel) return parcel;

    return (
      order.history
        .filter((entry) => entry.toStatus === 'DELIVERED')
        .map((entry) => entry.createdAt)
        .at(-1) ?? null
    );
  },

  /**
   * Whether the customer-facing window is still open: whole IST days from the delivery day
   * (A-090, `withinReturnWindow`), never 24-hour periods from when a delivery was recorded.
   */
  async isWithinWindow(order: OrderWithDetail, now = clock.now()): Promise<boolean> {
    return withinReturnWindow(
      await this.deliveredAt(order),
      await shippingSettingsService.returnWindowDays(),
      now,
    );
  },

  /* ----------------------------------------------------------- creation */

  /**
   * Raises a return request.
   *
   * Amounts are copied from the FROZEN order lines here and never recomputed — the same law that
   * governs refunds (L2). A customer returning a chair bought in a sale gets the sale price back,
   * not today's price.
   */
  async create(
    orderNumber: string,
    input: Omit<ReturnCreateInput, 'orderNumber'>,
    actor: Actor,
  ): Promise<ReturnWithDetail> {
    const order = await orderRepository.findByNumber(orderNumber);
    if (!order) throw AppError.notFound('Order not found');

    if (!RETURNABLE_ORDER_STATUSES.includes(order.status)) {
      throw new AppError(
        422,
        'ORDER_NOT_RETURNABLE',
        `An order in ${order.status} cannot be returned`,
        { status: order.status },
      );
    }

    // The window binds customers, not staff: an admin accepting a late return is a business call.
    if (actor.actorType === 'CUSTOMER') {
      const windowDays = await shippingSettingsService.returnWindowDays();

      if (!withinReturnWindow(await this.deliveredAt(order), windowDays, clock.now())) {
        throw new AppError(
          422,
          'RETURN_WINDOW_CLOSED',
          `Returns close ${windowDays} days after delivery`,
          { windowDays },
        );
      }
    }

    const returnable = await this.returnableQuantities(order);
    const byItem = new Map(returnable.map((entry) => [entry.orderItemId, entry]));
    const itemsById = new Map(order.items.map((item) => [item.id, item]));

    // Validate everything before writing: a half-accepted return is worse than a rejected one.
    const lines = input.items.map((line, index) => {
      const entry = byItem.get(line.orderItemId);
      const source = itemsById.get(line.orderItemId);

      if (!entry || !source) {
        throw new AppError(422, 'RETURN_ITEM_INVALID', 'That line is not on this order', {
          orderItemId: line.orderItemId,
          field: `items.${index}.orderItemId`,
        });
      }

      if (line.qty > entry.remaining) {
        throw new AppError(
          422,
          'RETURN_OVER_QUANTITY',
          `Only ${entry.remaining} of ${entry.sku} can still be returned`,
          {
            orderItemId: line.orderItemId,
            requested: line.qty,
            remaining: entry.remaining,
            field: `items.${index}.qty`,
          },
        );
      }

      // Per-unit share of the frozen line total, so the refund maths later has nothing to invent.
      const perUnit = source.qty > 0 ? Math.round(source.lineTotalPaise / source.qty) : 0;
      const perUnitTax = source.qty > 0 ? Math.round(source.taxPaise / source.qty) : 0;

      return {
        orderItemId: line.orderItemId,
        qtyRequested: line.qty,
        unitPricePaise: source.unitPricePaise,
        refundableAmountPaise: perUnit * line.qty,
        refundableTaxPaise: perUnitTax * line.qty,
        sku: source.sku,
        productName: source.productName,
        variantName: source.variantName,
      };
    });

    if (lines.length === 0) {
      throw new AppError(422, 'RETURN_EMPTY', 'A return must include at least one line');
    }

    const requestedAmountPaise = lines.reduce(
      (total, line) => total + line.refundableAmountPaise,
      0,
    );

    const { number: returnNumber } = await fulfilmentNumberService.return();

    const created = await returnRepository.create({
      returnNumber,
      order: { connect: { id: order.id } },
      customerId: order.customerId,
      status: 'REQUESTED',
      reason: input.reason,
      reasonNote: input.reasonNote ?? null,
      resolution: input.resolution,
      isExchange: input.resolution === 'EXCHANGE',
      requestedAmountPaise,
      requestedByType: actor.actorType,
      requestedById: actor.actorId ?? null,
      items: { create: lines },
    });

    // The order reflects that something is coming back, so nobody ships against it meanwhile.
    if (orderStateMachine.canTransition(order.status as never, 'RETURN_REQUESTED' as never)) {
      await orderStateMachine.transition(order, 'RETURN_REQUESTED' as never, {
        note: `${returnNumber} raised`,
        actorType: actor.actorType,
        actorId: actor.actorId ?? null,
        actorName: actor.actorName ?? null,
        actorEmail: actor.actorEmail ?? null,
        request: actor.request ?? null,
        isCustomerVisible: true,
        // A-200 - the shop's own words (the return's number), whoever raised it.
        noteIsCustomerVisible: true,
      });
    }

    logger.info({ returnNumber, orderNumber, requestedAmountPaise }, 'return requested');

    return created;
  },

  /* ---------------------------------------------------------- approval */

  /**
   * Approves a return, possibly for fewer units than were asked for.
   *
   * Partial approval matters: a customer returns three chairs claiming all are damaged, we agree
   * about one. Approving quantities per line rather than the whole request is what makes that
   * expressible without rejecting the lot.
   */
  async approve(
    returnNumber: string,
    input: ReturnApproveInput,
    actor: Actor,
  ): Promise<ReturnWithDetail> {
    const request = await this.getByNumber(returnNumber);
    assertTransition(returnNumber, request.status as ReturnStatus, 'APPROVED');

    const approvals = input.items ?? [];

    // Validated and priced before anything is written: a half-approved return is worse than none.
    const lines = request.items.map((item) => {
      const override = approvals.find((entry) => entry.returnItemId === item.id);
      const qtyApproved = override ? override.qtyApproved : item.qtyRequested;

      if (qtyApproved > item.qtyRequested) {
        throw new AppError(
          422,
          'RETURN_APPROVAL_INVALID',
          'Cannot approve more units than were requested',
          {
            returnItemId: item.id,
            requested: item.qtyRequested,
            approved: qtyApproved,
            // Only an approval the request sent can exceed what was requested.
            field: `items.${approvals.indexOf(override!)}.qtyApproved`,
          },
        );
      }

      const perUnit =
        item.qtyRequested > 0 ? Math.round(item.refundableAmountPaise / item.qtyRequested) : 0;
      return { item, qtyApproved, amountPaise: perUnit * qtyApproved };
    });
    const approvedAmountPaise = lines.reduce((total, line) => total + line.amountPaise, 0);

    await prisma.$transaction(async (tx) => {
      // The status first: of two decisions on one reading, only the one that lands writes lines.
      await stepIn(
        tx,
        request,
        'APPROVED',
        actor,
        {
          approvedAmountPaise,
          approvedById: actor.actorId ?? null,
          approvedAt: new Date(),
          internalNote: input.note ?? request.internalNote,
        },
        { approvedAmountPaise },
      );
      for (const { item, qtyApproved } of lines) {
        await returnRepository.updateItem(item.id, { qtyApproved }, tx);
      }
    });

    logger.info({ returnNumber, approvedAmountPaise }, 'return approved');

    return this.getByNumber(returnNumber);
  },

  async reject(
    returnNumber: string,
    input: ReturnRejectInput,
    actor: Actor,
  ): Promise<ReturnWithDetail> {
    const request = await this.getByNumber(returnNumber);
    assertTransition(returnNumber, request.status as ReturnStatus, 'REJECTED');

    await prisma.$transaction((tx) =>
      stepIn(
        tx,
        request,
        'REJECTED',
        actor,
        { rejectedReason: input.reason, approvedById: actor.actorId ?? null },
        { rejectedReason: input.reason },
      ),
    );

    await this.restoreOrderStatus(request.orderId, actor);

    return this.getByNumber(returnNumber);
  },

  /** The goods are physically back with us. */
  async markReceived(returnNumber: string, actor: Actor): Promise<ReturnWithDetail> {
    const request = await this.getByNumber(returnNumber);
    assertTransition(returnNumber, request.status as ReturnStatus, 'RECEIVED');

    await prisma.$transaction((tx) =>
      stepIn(tx, request, 'RECEIVED', actor, { receivedAt: new Date() }),
    );

    return this.getByNumber(returnNumber);
  },

  /* -------------------------------------------------------- inspection */

  /**
   * Records what was actually in the box, per line.
   *
   * This is where condition is decided, and condition is what decides restock. Approving a return
   * is a promise about money; inspecting it is a statement about goods, and the two genuinely can
   * disagree — we may refund a customer for a sofa we cannot resell.
   */
  async inspect(
    returnNumber: string,
    input: ReturnInspectInput,
    actor: Actor,
  ): Promise<ReturnWithDetail> {
    const request = await this.getByNumber(returnNumber);
    assertTransition(returnNumber, request.status as ReturnStatus, 'INSPECTED');

    // Every line is checked before anything is written.
    const found = [...input.items.entries()].map(([index, entry]) => {
      const item = request.items.find((candidate) => candidate.id === entry.returnItemId);

      if (!item) {
        throw new AppError(422, 'RETURN_ITEM_INVALID', 'That line is not on this return', {
          returnItemId: entry.returnItemId,
          field: `items.${index}.returnItemId`,
        });
      }

      if (entry.qtyReceived > item.qtyApproved) {
        throw new AppError(
          422,
          'RETURN_INSPECTION_INVALID',
          'More units arrived than were approved',
          {
            returnItemId: item.id,
            approved: item.qtyApproved,
            received: entry.qtyReceived,
            field: `items.${index}.qtyReceived`,
          },
        );
      }
      return { item, entry };
    });

    await prisma.$transaction(async (tx) => {
      await stepIn(tx, request, 'INSPECTED', actor, { inspectedAt: new Date() });
      for (const { item, entry } of found) {
        await returnRepository.updateItem(
          item.id,
          {
            qtyReceived: entry.qtyReceived,
            condition: entry.condition,
            inspectionNote: entry.note ?? null,
            restockRequested: entry.restock,
          },
          tx,
        );
      }
    });

    logger.info({ returnNumber }, 'return inspected');

    return this.getByNumber(returnNumber);
  },

  /* ------------------------------------------------------- completion */

  /**
   * Closes the return: restocks what is resellable, then raises the refund.
   *
   * Restock comes first because it cannot fail the customer — if it goes wrong, the money still
   * needs to go back, and stock can be corrected by hand. The refund is the part that must not be
   * skipped.
   *
   * A-017 — it happens ONCE. The return is claimed (INSPECTED → COMPLETING) before anything moves,
   * so a second click or a retried request answers 409 instead of restocking and refunding again.
   * Each step after the claim is idempotent on its own as well: every line restocks through one
   * predicated `qtyRestocked` update in the same transaction as its ledger row, and the refund
   * carries a reference derived from the return, so a request that died half way can be finished
   * by the next `complete` once its claim has gone stale.
   */
  async complete(
    returnNumber: string,
    actor: Actor,
    options: { refund?: boolean } = {},
  ): Promise<ReturnWithDetail> {
    const request = await this.getByNumber(returnNumber);
    const status = request.status as ReturnStatus;
    if (status !== 'COMPLETING') assertTransition(returnNumber, status, 'COMPLETING');

    const order = await orderRepository.findById(request.orderId);
    if (!order) throw AppError.notFound('Order not found');

    const staleBefore = new Date(Date.now() - COMPLETION_LEASE_MS);
    // The claim (INSPECTED, or a stale COMPLETING, -> COMPLETING) and its audit row commit together.
    const claimedNow = await prisma.$transaction(async (tx) => {
      if (!(await returnRepository.claimCompletion(request.id, staleBefore, tx))) return false;
      await auditService.recordStatusChangeIn(tx, {
        entity: 'ReturnRequest',
        entityId: request.id,
        from: status,
        to: 'COMPLETING',
        actor,
        meta: { returnNumber, orderId: request.orderId },
      });
      return true;
    });
    if (!claimedNow) {
      throw new AppError(
        409,
        'RETURN_ALREADY_COMPLETING',
        `Return ${returnNumber} is already being completed`,
        { returnNumber },
      );
    }

    const claimed = await this.getByNumber(returnNumber);
    await this.restock(claimed, actor);

    let refundId: string | null = null;

    // An exchange sends a replacement rather than money back, so there is nothing to refund.
    const wantsRefund = options.refund ?? claimed.resolution === 'REFUND';

    if (wantsRefund) {
      const lines = claimed.items
        .filter((item) => item.qtyReceived > 0)
        .map((item) => ({ orderItemId: item.orderItemId, qty: item.qtyReceived }));

      if (lines.length > 0) {
        const refund = await refundService.request(
          order.orderNumber,
          {
            lines,
            reason: 'CUSTOMER_REQUEST',
            note: `Return ${returnNumber}`,
            // A return refunds the goods, not the delivery we already paid a courier for.
            includeShipping: false,
            // Restock is decided by inspection, above, not by the refund.
            restock: false,
            reversalPolicy: 'PROPORTIONAL',
          },
          actor,
          // One refund per return, whoever gets here: a resumed completion finds this one. Its
          // units came back from the customer, so none is taken off the shipping (A-078).
          { clientReference: `${returnNumber}/REFUND`, returnedGoods: true },
        );

        refundId = refund.id;
      }
    }

    // COMPLETING -> COMPLETED on the claim this call holds; a completion another call finished in
    // the meantime is the same answer.
    try {
      await prisma.$transaction((tx) =>
        stepIn(
          tx,
          claimed,
          'COMPLETED',
          actor,
          { completedAt: new Date(), ...(refundId ? { refundId } : {}) },
          refundId ? { refundId } : {},
        ),
      );
    } catch (error) {
      if (!(error instanceof AppError && error.code === 'RETURN_CHANGED')) throw error;
      if ((await returnRepository.statusOf(claimed.id)) !== 'COMPLETED') throw error;
    }

    logger.info({ returnNumber, refundId }, 'return completed');

    return this.getByNumber(returnNumber);
  },

  /**
   * Puts resellable units back on sale.
   *
   * ONLY `RESELLABLE` condition, and ONLY through `inventory.service` — so the movement is
   * ledgered and auditable rather than a quiet `stockQty` bump. Damaged goods are written off by a
   * human who can look at them. Each line moves once (`inventoryService.restockReturnItem`).
   */
  async restock(request: ReturnWithDetail, actor: Actor): Promise<void> {
    const order = await orderRepository.findById(request.orderId);
    if (!order) return;

    const variantByItem = new Map(order.items.map((item) => [item.id, item.variantId]));

    for (const item of request.items) {
      // BOTH must hold: the goods are fit to sell, and the inspector asked for them back in stock.
      if (item.condition !== 'RESELLABLE') continue;
      if (!item.restockRequested) continue;
      if (item.qtyReceived <= 0) continue;
      if (item.qtyRestocked >= item.qtyReceived) continue;

      const variantId = variantByItem.get(item.orderItemId);
      // A made-to-order piece has no variant stock to return.
      if (!variantId) continue;

      try {
        await inventoryService.restockReturnItem(
          {
            returnItemId: item.id,
            returnRequestId: request.id,
            variantId,
            note: `Restocked from return ${request.returnNumber} (${item.sku})`,
          },
          { actorType: actor.actorType, actorId: actor.actorId ?? null },
        );
      } catch (error) {
        // A restock failure must never block the refund the customer is owed.
        logger.error(
          { returnNumber: request.returnNumber, variantId, err: error },
          'restock failed — return continues, stock left for manual correction',
        );
      }
    }
  },

  async cancel(returnNumber: string, actor: Actor): Promise<ReturnWithDetail> {
    const request = await this.getByNumber(returnNumber);
    assertTransition(returnNumber, request.status as ReturnStatus, 'CANCELLED');

    await prisma.$transaction((tx) => stepIn(tx, request, 'CANCELLED', actor));
    await this.restoreOrderStatus(request.orderId, actor);

    return this.getByNumber(returnNumber);
  },

  /** When no return is outstanding any more, the order goes back to being delivered. */
  async restoreOrderStatus(orderId: string, actor: Actor): Promise<void> {
    const order = await orderRepository.findById(orderId);
    if (!order || order.status !== 'RETURN_REQUESTED') return;

    if ((await returnRepository.countOpen(orderId)) > 0) return;

    if (!orderStateMachine.canTransition('RETURN_REQUESTED' as never, 'DELIVERED' as never)) return;

    await orderStateMachine.transition(order, 'DELIVERED' as never, {
      note: 'No returns outstanding',
      actorType: actor.actorType,
      actorId: actor.actorId ?? null,
      actorName: actor.actorName ?? null,
      actorEmail: actor.actorEmail ?? null,
      request: actor.request ?? null,
      isCustomerVisible: false,
    });
  },
};
