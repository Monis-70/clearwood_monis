import { Prisma } from '@prisma/client';

import type {
  OrderStatus,
  ReturnItemCondition,
  ReturnReason,
  ReturnResolution,
  ReturnStatus,
  ShipmentStatus,
} from '@shared/enums';
import { formatINR } from '@shared/money';
import type {
  AdminReturnListQuery,
  ReturnApproveInput,
  ReturnCreateInput,
  ReturnInspectInput,
  ReturnPickupInput,
  ReturnRejectInput,
} from '@shared/schemas/fulfilment';
import type { ReturnRequestDto } from '@shared/types/fulfilment';

import { logger } from '../../config/logger';
import { prisma } from '../../config/prisma';
import { runInTransaction, type OutboxTx } from '../../events/outbox';
import { orderRepository, type OrderWithDetail } from '../../repositories/order.repository';
import { refundRepository } from '../../repositories/payment.repository';
import { returnRepository, type ReturnWithDetail } from '../../repositories/return.repository';
import { shipmentRepository } from '../../repositories/shipment.repository';
import { AppError } from '../../utils/AppError';
import { clock } from '../../utils/clock';
import type { RequestContext } from '../../utils/requestContext';
import { auditService } from '../auth/audit.service';
import { inventoryService } from '../catalog-admin/inventory.service';
import { orderStateMachine } from '../orders/orderStateMachine';
import { refundService } from '../payments/refund/refund.service';
import type { RefundRequestLine } from '../payments/refund/refundCalculator';

import { fulfilmentNumberService } from './fulfilmentNumber.service';
import {
  assertTransition,
  COMPLETION_LEASE_MS,
  PICKUP_EDITABLE_STATUSES,
  RETURN_TRANSITIONS,
  returnAllowedActions,
  returnableUnits,
  returnHoldings,
  returnRefundReference,
  returnWindowClosesAt,
  withinReturnWindow,
} from './returnStateMachine';
import { shippingSettingsService } from './shippingSettings.service';

export { RETURN_TRANSITIONS };

/**
 * Returns: goods coming back, and the money that follows them.
 *
 * FOUR RULES:
 *
 *  1. **Only what was delivered can come back.** A return is checked against the units that
 *     reached the customer, less those other returns hold and those already refunded (A-081), so
 *     the same chair cannot be returned twice and goods still in the warehouse cannot be returned.
 *  2. **The window is real.** Outside the return window (`fulfilment.return_window_days`, the
 *     admin's setting the storefront shows) - whole IST days from the delivery day, dated when the
 *     goods arrived (A-090), never restarted by a rejected return (A-081) - no return is raised,
 *     by a customer or by staff; staff accept a late one only by saying so (`outsideWindow`,
 *     A-047), because goodwill is a business decision made on purpose.
 *  3. **Approval decides quantities, inspection decides condition.** They are separate steps
 *     because they happen at different times and by different people — approving is a promise,
 *     inspecting is what we found in the box.
 *  4. **Only RESELLABLE goods go back on sale**, and only through `inventory.service`. A scratched
 *     sofa put back into stock is a scratched sofa sold to somebody else.
 *
 * Every status write is a compare-and-set on the status the step was decided from, in one
 * transaction with the step's other columns and its audit row (A-041, UX-45): of two admins
 * approving and rejecting one return, one lands and the other is told (409 RETURN_CHANGED).
 *
 * S1 - that transaction opens with the order's row lock (always the first lock, as for parcels
 * and refunds) and ends with the order's move the step causes (`followReturnsIn`), so a return and
 * its order never disagree: the step and the move commit together or not at all. A raise decides
 * what can still come back under that lock too, so two raises at once cannot both take the last
 * unit (A-081).
 */

interface Actor {
  actorType: 'ADMIN' | 'CUSTOMER' | 'SYSTEM';
  actorId?: string | null;
  actorName?: string | null;
  actorEmail?: string | null;
  request?: RequestContext | null;
}

/** What a raise carries: the shopper's form (frozen, §22) or the staff one (A-047). */
export type RaiseInput = Omit<ReturnCreateInput, 'orderNumber' | 'isExchange'> & {
  /** Follows the resolution; the shopper's form still sends it, and it is not read. */
  isExchange?: boolean;
  /** A-047 - staff raise a late return on purpose: the closed window does not refuse it. */
  outsideWindow?: boolean;
};

/** Columns a step writes with the status - never the status itself. */
type ReturnStepData = Omit<Prisma.ReturnRequestUpdateManyMutationInput, 'status'> & {
  status?: never;
};

/**
 * One step of a return, in the caller's transaction: the compare-and-set on the status `request`
 * was read in, then its audit row. A step that lost a race writes nothing and answers 409
 * RETURN_CHANGED with what the return is now; the transaction rolls back with it. Rejections and
 * cancellations are audited as warnings, and so is any step that says `warn` (R-1: a completion
 * whose refund is not what was approved).
 */
async function stepIn(
  tx: Prisma.TransactionClient,
  request: ReturnWithDetail,
  to: ReturnStatus,
  actor: Actor,
  data: ReturnStepData = {},
  audit: Record<string, unknown> = {},
  warn = false,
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
    entityLabel: request.returnNumber,
    from,
    to,
    actor,
    after: audit,
    meta: { returnNumber: request.returnNumber, orderId: request.orderId },
    ...(warn || to === 'REJECTED' || to === 'CANCELLED' ? { severity: 'WARNING' as const } : {}),
  });
}

/**
 * Statuses from which goods can legitimately be sent back. A-048 - RETURNED too: a completed
 * return of one chair leaves the others with the customer.
 */
const RETURNABLE_ORDER_STATUSES = [
  'DELIVERED',
  'RETURN_REQUESTED',
  'RETURNED',
  'PARTIALLY_REFUNDED',
];

/**
 * A return refunds the goods, not the delivery we already paid a courier for: its refund leaves
 * the shipping out, and so does its price (A-186), which is that refund's to the paisa.
 */
const RETURN_REFUNDS_SHIPPING = false;

/**
 * R-1 (A-186) - what the order's returns still open before `returnId` hold, oldest first, read in
 * the caller's transaction (under the order's lock): a return's price, and its refund, count those
 * units as taken (`withHeldReturns`), so two returns of one line are each priced their own units -
 * never the line's top share twice - and the one that takes the order's last units is the one
 * that gives the rounding back, whichever of them completes first. Only a return that will be
 * refunded holds money (an exchange, or one with no resolution, pays nothing back); a return being
 * completed whose refund was raised holds nothing more, its refund does (`withOpenClaims`). A null
 * `returnId` is a raise: after every return open.
 */
async function heldBeforeIn(
  tx: Prisma.TransactionClient,
  orderId: string,
  returnId: string | null,
): Promise<RefundRequestLine[][]> {
  const open = await returnRepository.openForOrder(orderId, tx);
  const at = returnId === null ? -1 : open.findIndex((row) => row.id === returnId);
  const before = (at < 0 ? open : open.slice(0, at)).filter((row) => row.id !== returnId);
  const raised = await refundRepository.referencesIn(
    tx,
    orderId,
    before
      .filter((row) => row.status === 'COMPLETING')
      .map((row) => returnRefundReference(row.returnNumber)),
  );

  return returnHoldings(before, raised)
    .filter((holding) => holding.refunds)
    .map((holding) => holding.lines);
}

/**
 * R-1 (A-186) - why a return's refund is not the amount approved, in words for staff (the refund's
 * note and the completion's audit row), or null when it is. The refund pays what the calculator
 * says for the units that arrived (L2), never a figure kept from before: fewer units arrived than
 * were approved, or the order's other returns or refunds changed after the approval (a return
 * raised before it was cancelled, say), so its units are priced as the order stands now.
 */
function repricedWords(request: ReturnWithDetail, refundPaise: number): string | null {
  if (refundPaise === request.approvedAmountPaise) return null;

  const units = (qty: (item: ReturnWithDetail['items'][number]) => number) =>
    request.items.reduce((total, item) => total + qty(item), 0);
  const approved = units((item) => item.qtyApproved);
  const received = units((item) => item.qtyReceived);
  const amounts = `${formatINR(refundPaise)}, not the ${formatINR(request.approvedAmountPaise)} approved`;

  return received < approved
    ? `Return ${request.returnNumber}: ${received} of the ${approved} approved units arrived, so ` +
        `this refund is ${amounts}.`
    : `Return ${request.returnNumber}: this refund is ${amounts}, because the order's other ` +
        'returns or refunds changed after the approval: its units are priced as the order stands now.';
}

/**
 * A-081 - each step reads under the order's lock and must see what the lock's previous holder
 * committed (another raise's lines, a refund's units).
 */
const STEP_TRANSACTION = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted };

/** The order statuses its returns move it between (and the ones a return starts from). */
const RETURN_FOLLOWING_STATUSES: OrderStatus[] = [
  'DELIVERED',
  'PARTIALLY_REFUNDED',
  'RETURN_REQUESTED',
  'RETURNED',
];

/** What a step did to its own return, in the words the order's timeline uses (A-048). */
const STEP_WORDS: Partial<Record<ReturnStatus, string>> = {
  REQUESTED: 'raised',
  APPROVED: 'approved',
  RECEIVED: 'received',
  INSPECTED: 'inspected',
  COMPLETED: 'completed',
  REJECTED: 'rejected',
  CANCELLED: 'cancelled',
};

/** The order's moves a shopper reads, each with the one step outcome it means (A-048). */
const SHOWN_MOVES: Partial<Record<OrderStatus, ReturnStatus>> = {
  RETURN_REQUESTED: 'REQUESTED',
  RETURNED: 'COMPLETED',
};

/**
 * A-048 - the order's timeline entry for the move a return step causes says what that step did to
 * its own return ("CWR/… rejected"), never what another return did. The shopper reads it only when
 * the move is that outcome - RETURN_REQUESTED because the return was raised, RETURNED because it
 * was completed. Any other move (a rejection or a cancellation taking the order back to RETURNED,
 * after an earlier return came back, or to DELIVERED) is the team's: the shopper's returns list
 * (`OrderDto.returns`) says what became of that return.
 */
function followEntry(
  step: ReturnStatus,
  to: OrderStatus,
  returnNumber: string,
): { note: string; isCustomerVisible: boolean } {
  return {
    note: `${returnNumber} ${STEP_WORDS[step] ?? step.toLowerCase()}`,
    isCustomerVisible: SHOWN_MOVES[to] === step,
  };
}

/**
 * S1 - the order's move a return step causes, in the step's transaction, under the order lock it
 * took first: RETURN_REQUESTED while any of its returns is open; once none is, RETURNED when one
 * of them was completed (A-048: goods came back), else back to DELIVERED. A step that moves
 * nothing writes nothing. Under the lock nobody else can move the order, so a compare-and-set
 * that misses is a conflict the whole step answers. `step` is the status the step gave its own
 * return, which its timeline entry tells (`followEntry`).
 */
async function followReturnsIn(
  tx: OutboxTx,
  orderId: string,
  actor: Actor,
  returnNumber: string,
  step: ReturnStatus,
): Promise<void> {
  const order = await orderRepository.findById(orderId, tx);
  if (!order) return;

  const from = order.status as OrderStatus;
  if (!RETURN_FOLLOWING_STATUSES.includes(from)) return;

  const { open, completed } = await returnRepository.outcomesIn(tx, orderId);
  const to: OrderStatus =
    open > 0
      ? 'RETURN_REQUESTED'
      : completed > 0
        ? 'RETURNED'
        : from === 'RETURN_REQUESTED'
          ? 'DELIVERED'
          : from;
  if (to === from || !orderStateMachine.canTransition(from, to)) return;

  const entry = followEntry(step, to, returnNumber);
  const moved = await orderStateMachine.moveIn(tx, order, to, {
    ...entry,
    // A-200 - an entry the shopper is shown is the shop's own words (a return's number and what
    // became of it), whoever moved the order; a team entry keeps its note for the team.
    noteIsCustomerVisible: entry.isCustomerVisible,
    actorType: actor.actorType,
    actorId: actor.actorId ?? null,
    actorName: actor.actorName ?? null,
    actorEmail: actor.actorEmail ?? null,
    request: actor.request ?? null,
  });
  if (!moved) {
    throw new AppError(
      409,
      'ORDER_CHANGED',
      'This order changed while you were working on it — reload and try again',
      { from, to, actual: (await orderRepository.findById(orderId, tx))?.status ?? null },
    );
  }
}

/**
 * S1 - one return step as one transaction: the order's lock first, then the step's own writes
 * (`work`, which makes the return's compare-and-set to `step` and writes its audit row), then the
 * order's move the step causes. Any failure rolls all of it back.
 */
function inStep<T>(
  request: Pick<ReturnWithDetail, 'orderId' | 'returnNumber'>,
  step: ReturnStatus,
  actor: Actor,
  work: (tx: OutboxTx) => Promise<T>,
): Promise<T> {
  return runInTransaction(async (tx) => {
    await orderRepository.lockForUpdate(request.orderId, tx);
    const result = await work(tx);
    await followReturnsIn(tx, request.orderId, actor, request.returnNumber, step);
    return result;
  }, STEP_TRANSACTION);
}

export const returnService = {
  /* ------------------------------------------------------------ mapping */

  /**
   * BC-65 sibling - the admin view, the shared `ReturnRequestDto` (`returnRequestDtoSchema` in
   * @shared/schemas): every field the type names, and those it keeps optional, as before. Staff
   * read it; a shopper reads `shopperReturn` (D2).
   */
  toDto(request: ReturnWithDetail): ReturnRequestDto {
    const parcel = request.shipments[request.shipments.length - 1] ?? null;
    return {
      id: request.id,
      returnNumber: request.returnNumber,
      orderId: request.orderId,
      orderNumber: request.order.orderNumber,
      customerId: request.customerId,
      status: request.status as ReturnStatus,
      reason: request.reason as ReturnReason,
      reasonNote: request.reasonNote,
      resolution: request.resolution as ReturnResolution,
      isExchange: request.isExchange,
      requestedAmountPaise: request.requestedAmountPaise,
      approvedAmountPaise: request.approvedAmountPaise,
      refundedAmountPaise: request.refundedAmountPaise,
      refundId: request.refundId,
      shipmentId: parcel?.id ?? null,
      shipmentNumber: parcel?.shipmentNumber ?? null,
      requestedByType: request.requestedByType,
      approvedById: request.approvedById,
      rejectedReason: request.rejectedReason,
      createdAt: request.createdAt.toISOString(),
      requestedAt: request.createdAt.toISOString(),
      approvedAt: request.approvedAt?.toISOString() ?? null,
      receivedAt: request.receivedAt?.toISOString() ?? null,
      inspectedAt: request.inspectedAt?.toISOString() ?? null,
      completedAt: request.completedAt?.toISOString() ?? null,
      pickupBy: request.pickupBy,
      pickupAt: request.pickupAt?.toISOString() ?? null,
      version: request.version,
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
        condition: item.condition as ReturnItemCondition,
        inspectionNote: item.inspectionNote,
        refundableAmountPaise: item.refundableAmountPaise,
        refundableTaxPaise: item.refundableTaxPaise,
      })),
      shipments: request.shipments.map((shipment) => ({
        shipmentNumber: shipment.shipmentNumber,
        status: shipment.status as ShipmentStatus,
        awbNumber: shipment.awbNumber,
      })),
    };
  },

  /** The admin's view: the return and what staff can do to it now (D10). */
  toAdminDto(request: ReturnWithDetail): ReturnRequestDto {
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
   * What is still eligible to come back on this order (A-081, `returnableUnits`): delivered units,
   * less what its returns hold and what other refunds already gave back.
   *
   * Derived every time rather than tracked in a column, because a counter that drifts eventually
   * lets somebody return four chairs out of three. Pass the transaction that holds the order's
   * lock to read what the lock's previous holder wrote.
   */
  async returnableQuantities(order: OrderWithDetail, tx: Prisma.TransactionClient = prisma) {
    const units = returnableUnits({
      lines: order.items,
      wasDelivered: order.history.some((entry) => entry.toStatus === 'DELIVERED'),
      parcels: await shipmentRepository.forwardUnits(order.id, tx),
      returns: await returnRepository.unitsForOrder(order.id, tx),
      refunds: await refundRepository.liveUnitsForOrder(order.id, tx),
    });

    return order.items.map((item) => {
      const line = units.get(item.id)!;

      return {
        orderItemId: item.id,
        sku: item.sku,
        productName: item.productName,
        variantName: item.variantName,
        ordered: item.qty,
        delivered: line.delivered,
        returned: line.returned,
        remaining: line.remaining,
        unitPricePaise: item.unitPricePaise,
        lineTotalPaise: item.lineTotalPaise,
        taxPaise: item.taxPaise,
      };
    });
  },

  /**
   * A-090 - when the order's goods reached the customer: the last forward parcel's delivery, dated
   * when it happened (`deliveredAt`); for an order marked delivered without a delivered parcel,
   * its FIRST DELIVERED history entry - a rejected or cancelled return takes the order back to
   * DELIVERED again, and that grants no fresh window (A-081). Null while nothing was delivered.
   */
  async deliveredAt(order: OrderWithDetail): Promise<Date | null> {
    const parcel = await shipmentRepository.lastDeliveredAt(order.id);
    if (parcel) return parcel;

    return order.history.find((entry) => entry.toStatus === 'DELIVERED')?.createdAt ?? null;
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

  /** A-047 - the instant the order's window closes; null while nothing was delivered. */
  async windowClosesAt(order: OrderWithDetail): Promise<Date | null> {
    const deliveredAt = await this.deliveredAt(order);
    return deliveredAt
      ? returnWindowClosesAt(deliveredAt, await shippingSettingsService.returnWindowDays())
      : null;
  },

  /**
   * D10 (A-047) - whether staff can raise a return on this order now, by the rules `create`
   * enforces: a status that takes returns, and delivered units still to come back. Null when they
   * cannot; `outsideWindow` when the window has closed and only a late return is taken.
   */
  async raiseable(order: OrderWithDetail): Promise<{ outsideWindow: boolean } | null> {
    if (!RETURNABLE_ORDER_STATUSES.includes(order.status)) return null;
    const returnable = await this.returnableQuantities(order);
    if (!returnable.some((entry) => entry.remaining > 0)) return null;
    return { outsideWindow: !(await this.isWithinWindow(order)) };
  },

  /* ----------------------------------------------------------- creation */

  /**
   * Raises a return request.
   *
   * Amounts are copied from the FROZEN order lines here and never recomputed — the same law that
   * governs refunds (L2). A customer returning a chair bought in a sale gets the sale price back,
   * not today's price.
   *
   * A-081 / S1 - one transaction under the order's lock: what can still come back is read, the
   * return is written with its audit row and the order moves to RETURN_REQUESTED, together. A
   * raise that waited for the lock reads the lines the one before it wrote.
   *
   * A-047 - the window binds staff as well; staff raise a late return only by saying so
   * (`outsideWindow`), audited as a warning. A customer never can.
   */
  async create(orderNumber: string, input: RaiseInput, actor: Actor): Promise<ReturnWithDetail> {
    const found = await orderRepository.findByNumber(orderNumber);
    if (!found) throw AppError.notFound('Order not found');

    const created = await runInTransaction(async (tx) => {
      await orderRepository.lockForUpdate(found.id, tx);
      const order = (await orderRepository.findById(found.id, tx))!;

      if (!RETURNABLE_ORDER_STATUSES.includes(order.status)) {
        throw new AppError(
          422,
          'ORDER_NOT_RETURNABLE',
          `An order in ${order.status} cannot be returned`,
          { status: order.status },
        );
      }

      // Goodwill is a business decision staff make on purpose, never one the window makes for them.
      const late = !(await this.isWithinWindow(order));
      const goodwill = late && actor.actorType !== 'CUSTOMER' && input.outsideWindow === true;
      if (late && !goodwill) {
        const windowDays = await shippingSettingsService.returnWindowDays();
        throw new AppError(
          422,
          'RETURN_WINDOW_CLOSED',
          `Returns close ${windowDays} days after delivery`,
          {
            windowDays,
            closedAt: (await this.windowClosesAt(order))?.toISOString() ?? null,
          },
        );
      }

      const returnable = await this.returnableQuantities(order, tx);
      // A-081 - a status that takes returns is not enough: something must have reached the
      // customer (an order a refund once moved to PARTIALLY_REFUNDED may never have shipped).
      if (returnable.every((entry) => entry.delivered === 0)) {
        throw new AppError(
          422,
          'ORDER_NOT_RETURNABLE',
          'Nothing on this order has been delivered yet, so nothing can be returned',
          { status: order.status, delivered: 0 },
        );
      }
      const byItem = new Map(returnable.map((entry) => [entry.orderItemId, entry]));
      const itemsById = new Map(order.items.map((item) => [item.id, item]));

      // Validate everything before writing: a half-accepted return is worse than a rejected one.
      for (const [index, line] of input.items.entries()) {
        const entry = byItem.get(line.orderItemId);

        if (!entry || !itemsById.has(line.orderItemId)) {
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
      }

      if (input.items.length === 0) {
        throw new AppError(422, 'RETURN_EMPTY', 'A return must include at least one line');
      }

      // A-186 - priced by the refund calculator, as the return's refund will be: each unit takes
      // its share of what is left of its line, losslessly, never a rounded per-unit figure. R-1 -
      // after what the order's other open returns hold, as its refund will count them.
      const priced = await refundService.priceUnitsIn(
        tx,
        order,
        input.items.map((line) => ({ orderItemId: line.orderItemId, qty: line.qty })),
        {
          includeShipping: RETURN_REFUNDS_SHIPPING,
          field: 'items',
          held: await heldBeforeIn(tx, order.id, null),
        },
      );

      const lines = input.items.map((line, index) => {
        const source = itemsById.get(line.orderItemId)!;
        return {
          orderItemId: line.orderItemId,
          qtyRequested: line.qty,
          unitPricePaise: source.unitPricePaise,
          refundableAmountPaise: priced.lines[index]!.amountPaise,
          refundableTaxPaise: priced.lines[index]!.taxPaise,
          sku: source.sku,
          productName: source.productName,
          variantName: source.variantName,
        };
      });

      const requestedAmountPaise = priced.totalPaise;

      const { number: returnNumber } = await fulfilmentNumberService.return();

      const request = await returnRepository.create(
        {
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
        },
        tx,
      );

      // A-047 - who raised it, and whether as a late return, written with it.
      await auditService.recordActionIn(tx, {
        action: 'CREATE',
        entity: 'ReturnRequest',
        entityId: request.id,
        entityLabel: returnNumber,
        actor,
        ...(goodwill ? { severity: 'WARNING' as const } : {}),
        meta: {
          returnNumber,
          orderNumber: order.orderNumber,
          requestedAmountPaise,
          items: lines.map((line) => ({ orderItemId: line.orderItemId, qty: line.qtyRequested })),
          ...(goodwill ? { outsideWindow: true } : {}),
        },
      });

      // The order reflects that something is coming back, so nobody ships against it meanwhile.
      await followReturnsIn(tx, order.id, actor, returnNumber, 'REQUESTED');
      return request;
    }, STEP_TRANSACTION);

    logger.info(
      {
        returnNumber: created.returnNumber,
        orderNumber,
        requestedAmountPaise: created.requestedAmountPaise,
      },
      'return requested',
    );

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

    // Validated before anything is written: a half-approved return is worse than none.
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

      return { item, qtyApproved };
    });

    const approvedAmountPaise = await inStep(request, 'APPROVED', actor, async (tx) => {
      // A-186 - the approved units priced by the refund calculator, under the order's lock; R-1 -
      // after what the order's returns raised before this one hold.
      const order = (await orderRepository.findById(request.orderId, tx))!;
      const approved = lines.filter((line) => line.qtyApproved > 0);
      const amountPaise =
        approved.length === 0
          ? 0
          : (
              await refundService.priceUnitsIn(
                tx,
                order,
                approved.map((line) => ({
                  orderItemId: line.item.orderItemId,
                  qty: line.qtyApproved,
                })),
                {
                  includeShipping: RETURN_REFUNDS_SHIPPING,
                  field: 'items',
                  held: await heldBeforeIn(tx, request.orderId, request.id),
                },
              )
            ).totalPaise;

      // The status first: of two decisions on one reading, only the one that lands writes lines.
      await stepIn(
        tx,
        request,
        'APPROVED',
        actor,
        {
          approvedAmountPaise: amountPaise,
          approvedById: actor.actorId ?? null,
          approvedAt: new Date(),
          internalNote: input.note ?? request.internalNote,
        },
        { approvedAmountPaise: amountPaise },
      );
      for (const { item, qtyApproved } of lines) {
        await returnRepository.updateItem(item.id, { qtyApproved }, tx);
      }
      return amountPaise;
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

    // With none of its returns open any more, the order goes back to being delivered.
    await inStep(request, 'REJECTED', actor, (tx) =>
      stepIn(
        tx,
        request,
        'REJECTED',
        actor,
        { rejectedReason: input.reason, approvedById: actor.actorId ?? null },
        { rejectedReason: input.reason },
      ),
    );

    return this.getByNumber(returnNumber);
  },

  /** The goods are physically back with us. */
  async markReceived(returnNumber: string, actor: Actor): Promise<ReturnWithDetail> {
    const request = await this.getByNumber(returnNumber);
    assertTransition(returnNumber, request.status as ReturnStatus, 'RECEIVED');

    await inStep(request, 'RECEIVED', actor, (tx) =>
      stepIn(tx, request, 'RECEIVED', actor, { receivedAt: new Date() }),
    );

    return this.getByNumber(returnNumber);
  },

  /**
   * D2 - who collects the goods and when, as staff arranged it outside the system (a courier, or
   * our own van). Changed while the return is open, before its completion is claimed: a change to
   * a return that closed meanwhile writes nothing and answers 409 RETURN_NOT_EDITABLE. Each change
   * is an audit row with what it was, in its transaction. `null` clears a field; an absent one is
   * kept.
   */
  async updatePickup(
    returnNumber: string,
    input: ReturnPickupInput,
    actor: Actor,
  ): Promise<ReturnWithDetail> {
    const request = await this.getByNumber(returnNumber);
    const before = {
      pickupBy: request.pickupBy,
      pickupAt: request.pickupAt?.toISOString() ?? null,
    };
    const data = {
      ...(input.pickupBy === undefined ? {} : { pickupBy: input.pickupBy }),
      ...(input.pickupAt === undefined ? {} : { pickupAt: input.pickupAt }),
    };
    const after = {
      pickupBy: data.pickupBy === undefined ? before.pickupBy : data.pickupBy,
      pickupAt:
        data.pickupAt === undefined ? before.pickupAt : (data.pickupAt?.toISOString() ?? null),
    };

    await runInTransaction(async (tx) => {
      if (!(await returnRepository.updatePickup(request.id, PICKUP_EDITABLE_STATUSES, data, tx))) {
        const status = await returnRepository.statusOf(request.id, tx);
        throw new AppError(
          409,
          'RETURN_NOT_EDITABLE',
          `Return ${returnNumber} is ${status === 'COMPLETING' ? 'being completed' : 'closed'}: its pickup can no longer change`,
          { returnNumber, status },
        );
      }
      await auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity: 'ReturnRequest',
        entityId: request.id,
        entityLabel: returnNumber,
        actor,
        changes: { before, after },
        meta: { returnNumber, orderId: request.orderId },
      });
    });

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

    await inStep(request, 'INSPECTED', actor, async (tx) => {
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
   * needs to go back, and the reconciliation run puts the stock back later (the Part C sweep). The
   * refund is the part that must not be skipped.
   *
   * A-017 — it happens ONCE. The return is claimed (INSPECTED → COMPLETING) before anything moves,
   * so a second click or a retried request answers 409 instead of restocking and refunding again.
   * Each step after the claim is idempotent on its own as well: every line restocks through one
   * predicated `qtyRestocked` update in the same transaction as its ledger row, and the refund
   * carries a reference derived from the return, so a request that died half way can be finished
   * by the next `complete` once its claim has gone stale.
   *
   * R-1 (A-186) - the refund is priced as the return was (after the order's returns still open
   * that were raised before it), so it pays what was approved whichever of them completes first.
   * When it cannot - fewer units arrived than were approved, or the order's other returns or
   * refunds changed since the approval - it is RE-PRICED, never refused and never held to the old
   * figure: it pays what the calculator says is owed now (L2), `refundedAmountPaise` records it
   * beside the `approvedAmountPaise` kept as approved, and the refund's note and the completion's
   * audit row (a warning) say why, in words for staff (`repricedWords`).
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
        entityLabel: returnNumber,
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
    // What that refund pays: the return's own refunded amount (it stayed 0 before A-048).
    let refundedAmountPaise = 0;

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
            includeShipping: RETURN_REFUNDS_SHIPPING,
            // Restock is decided by inspection, above, not by the refund.
            restock: false,
            reversalPolicy: 'PROPORTIONAL',
          },
          actor,
          {
            // One refund per return, whoever gets here: a resumed completion finds this one. Its
            // units came back from the customer, so none is taken off the shipping (A-078).
            clientReference: returnRefundReference(returnNumber),
            returnedGoods: true,
            // R-1 (A-186) - priced as the return was: after the order's returns still open that
            // were raised before it. When that is not what was approved (fewer units arrived, or
            // the order changed since), the refund pays what is owed now and its note says why.
            held: (tx) => heldBeforeIn(tx, claimed.orderId, claimed.id),
            noteFor: (computation) => repricedWords(claimed, computation.totalPaise),
          },
        );

        refundId = refund.id;
        refundedAmountPaise = refund.amountPaise;
      }
    }

    // R-1 - a refund that is not what was approved is re-priced, never held to the old figure:
    // the completion's audit row is a warning with both amounts and the words why.
    const repriced = refundId ? repricedWords(claimed, refundedAmountPaise) : null;

    // COMPLETING -> COMPLETED on the claim this call holds, and the order's move it causes -
    // RETURNED once no other return is open (A-048) - in one transaction (S1); a completion another
    // call finished in the meantime is the same answer.
    const done = refundId ? { refundId, refundedAmountPaise } : {};
    const audit = repriced
      ? { ...done, approvedAmountPaise: claimed.approvedAmountPaise, repriced }
      : done;
    try {
      await inStep(claimed, 'COMPLETED', actor, (tx) =>
        stepIn(
          tx,
          claimed,
          'COMPLETED',
          actor,
          { completedAt: new Date(), ...done },
          audit,
          repriced !== null,
        ),
      );
    } catch (error) {
      if (!(error instanceof AppError && error.code === 'RETURN_CHANGED')) throw error;
      if ((await returnRepository.statusOf(claimed.id)) !== 'COMPLETED') throw error;
    }

    logger.info({ returnNumber, refundId }, 'return completed');
    if (repriced) {
      logger.warn(
        {
          returnNumber,
          refundId,
          approvedAmountPaise: claimed.approvedAmountPaise,
          refundedAmountPaise,
        },
        'return refund re-priced',
      );
    }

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
        // A restock failure must never block the refund the customer is owed. The Part C sweep
        // (class 4) - the reconciliation run puts the line back later (`returnRepository.restockDue`):
        // each line moves once, so do not adjust that stock by hand meanwhile.
        logger.error(
          { returnNumber: request.returnNumber, variantId, err: error },
          'restock failed — return continues; the reconciliation run puts the units back',
        );
      }
    }
  },

  /**
   * D2 - the customer no longer sends the goods: staff cancel the return until it is received (the
   * table's CANCELLED edges). The order goes back to where its other returns leave it, in the same
   * transaction; `note` says why in the return's audit row.
   */
  async cancel(returnNumber: string, actor: Actor, note?: string): Promise<ReturnWithDetail> {
    const request = await this.getByNumber(returnNumber);
    assertTransition(returnNumber, request.status as ReturnStatus, 'CANCELLED');

    await inStep(request, 'CANCELLED', actor, (tx) =>
      stepIn(tx, request, 'CANCELLED', actor, {}, note ? { note } : {}),
    );

    return this.getByNumber(returnNumber);
  },
};
