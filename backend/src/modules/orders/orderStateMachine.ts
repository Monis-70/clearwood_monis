import type { Prisma } from '@prisma/client';

import type { OrderStatus, PaymentStatus } from '@shared/enums';

import { logger } from '../../config/logger';
import { outbox, runInTransaction, type OutboxTx } from '../../events/outbox';
import { orderRepository, type OrderWithDetail } from '../../repositories/order.repository';
import { AppError } from '../../utils/AppError';
import type { RequestContext } from '../../utils/requestContext';
import { auditService } from '../auth/audit.service';

import { historyMetaJson } from './orderHistory';

/**
 * The order lifecycle, as data.
 *
 * One declarative table plus a handful of guards. Every status change in the system goes through
 * `transition()`, which means there is exactly one place that decides whether a move is legal, one
 * place that writes history, and no way for a service to quietly set `status` to something the
 * business does not allow.
 *
 * 9A drives DRAFT → PENDING_PAYMENT → CONFIRMED / PAYMENT_FAILED / EXPIRED / CANCELLED. The
 * fulfilment edges are declared here now so 9B only has to call the same function.
 */

export const ORDER_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  DRAFT: ['PENDING_PAYMENT', 'CONFIRMED', 'CANCELLED', 'EXPIRED'],
  PENDING_PAYMENT: ['CONFIRMED', 'PAYMENT_FAILED', 'CANCELLED', 'EXPIRED'],
  // A failed attempt is not the end: the shopper can pay again from the same order.
  PAYMENT_FAILED: ['PENDING_PAYMENT', 'CONFIRMED', 'CANCELLED', 'EXPIRED'],
  CONFIRMED: ['PROCESSING', 'READY_TO_SHIP', 'CANCELLED', 'REFUNDED', 'PARTIALLY_REFUNDED'],
  PROCESSING: ['READY_TO_SHIP', 'CANCELLED', 'REFUNDED', 'PARTIALLY_REFUNDED'],
  // A-043 - the edges back (PARCEL_ONLY_EDGES) follow parcels that were cancelled, came back to
  // us, or went back out after a failed attempt.
  READY_TO_SHIP: ['SHIPPED', 'CANCELLED', 'REFUNDED', 'PARTIALLY_REFUNDED', 'PROCESSING'],
  SHIPPED: [
    'OUT_FOR_DELIVERY',
    'DELIVERED',
    'RETURN_REQUESTED',
    'PARTIALLY_REFUNDED',
    'READY_TO_SHIP',
    'PROCESSING',
  ],
  OUT_FOR_DELIVERY: ['DELIVERED', 'RETURN_REQUESTED', 'SHIPPED', 'READY_TO_SHIP', 'PROCESSING'],
  DELIVERED: ['RETURN_REQUESTED', 'PARTIALLY_REFUNDED', 'REFUNDED'],
  RETURN_REQUESTED: ['RETURNED', 'DELIVERED'],
  // A-048 - a further return of an order whose earlier one was completed.
  RETURNED: ['REFUNDED', 'PARTIALLY_REFUNDED', 'RETURN_REQUESTED'],
  // A-078 - refunds no longer set a status, so this is an order from before that; it follows its
  // parcels again from here (it used to be a dead end that no parcel could move).
  PARTIALLY_REFUNDED: [
    'PROCESSING',
    'READY_TO_SHIP',
    'SHIPPED',
    'OUT_FOR_DELIVERY',
    'DELIVERED',
    'RETURN_REQUESTED',
    'REFUNDED',
  ],
  // Terminal.
  CANCELLED: [],
  REFUNDED: [],
  EXPIRED: [],
};

/** Statuses after which stock and coupon holds must no longer exist (L5). */
export const RELEASING_STATUSES: OrderStatus[] = ['PAYMENT_FAILED', 'CANCELLED', 'EXPIRED'];

/**
 * A-030 — statuses the admin's generic status change may not set. Each ends an order or says its
 * money went back, so it is reached only through the path that also moves the stock and the
 * money: cancel (which is also how staff close an unpaid order now) or a refund. A-047 - and the
 * two a return moves an order to: RETURN_REQUESTED when one is raised, RETURNED when the last one
 * open is completed. Set by hand, an order would say "Return requested" with no return behind it.
 */
export const ACTION_ONLY_STATUSES: Partial<Record<OrderStatus, 'CANCEL' | 'REFUND' | 'RETURN'>> = {
  CANCELLED: 'CANCEL',
  EXPIRED: 'CANCEL',
  PAYMENT_FAILED: 'CANCEL',
  REFUNDED: 'REFUND',
  PARTIALLY_REFUNDED: 'REFUND',
  RETURN_REQUESTED: 'RETURN',
  RETURNED: 'RETURN',
};

/**
 * A-043 - edges only the order's parcels take (`shipmentService.syncOrderStatus`): back to a status
 * its parcels bear out again, after a booked parcel was cancelled, the goods came back to us, or a
 * parcel out for delivery went back on the road. Nobody sets them by hand: set by hand, SHIPPED →
 * PROCESSING would make an order with goods on a truck cancellable.
 */
export const PARCEL_ONLY_EDGES: Partial<Record<OrderStatus, OrderStatus[]>> = {
  READY_TO_SHIP: ['PROCESSING'],
  SHIPPED: ['READY_TO_SHIP', 'PROCESSING'],
  OUT_FOR_DELIVERY: ['SHIPPED', 'READY_TO_SHIP', 'PROCESSING'],
};

export function isParcelOnlyEdge(from: OrderStatus, to: OrderStatus): boolean {
  return PARCEL_ONLY_EDGES[from]?.includes(to) ?? false;
}

/** Where `POST /admin/orders/{id}/status` may move an order from `from` (A-030, A-043). */
export function adminSettableFrom(from: OrderStatus): OrderStatus[] {
  return (ORDER_TRANSITIONS[from] ?? []).filter(
    (to) => !ACTION_ONLY_STATUSES[to] && !isParcelOnlyEdge(from, to),
  );
}

/** Statuses that mean the order is real and must never be swept. */
export const COMMITTED_STATUSES: OrderStatus[] = [
  'CONFIRMED',
  'PROCESSING',
  'READY_TO_SHIP',
  'SHIPPED',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'RETURN_REQUESTED',
  'RETURNED',
  'REFUNDED',
  'PARTIALLY_REFUNDED',
];

export function isTerminal(status: OrderStatus): boolean {
  return ORDER_TRANSITIONS[status].length === 0;
}

export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  return ORDER_TRANSITIONS[from]?.includes(to) ?? false;
}

/**
 * Extra columns a status change writes with it — cancelledAt, confirmedAt and friends. Never the
 * status itself: only the table decides that (A-077), so a `status` key does not type-check, and
 * one smuggled past the type is overwritten by the target the table checked.
 */
export type TransitionData = Omit<Prisma.OrderUpdateManyMutationInput, 'status'> & {
  status?: never;
};

export interface TransitionContext {
  note?: string | null;
  actorType?: string;
  actorId?: string | null;
  actorName?: string | null;
  /** UX-45 - the staff member's email and the request the change came from, for its audit row. */
  actorEmail?: string | null;
  request?: RequestContext | null;
  isCustomerVisible?: boolean;
  /**
   * A-200 - whether the customer reads `note` (`orderHistory.ts`), kept on the history row.
   * Omitted, it follows who wrote it: the customer's and the shop's own notes, never staff's.
   */
  noteIsCustomerVisible?: boolean;
  meta?: Record<string, unknown> | null;
  /** Extra columns to write in the same update (A-077: never `status`). */
  data?: TransitionData;
  /** Set only by the COD path: confirming an order that is legitimately still unpaid. */
  unpaidConfirmation?: boolean;
  /** Set only by the parcel sync: the order follows its parcels back (A-043, PARCEL_ONLY_EDGES). */
  followsParcels?: boolean;
  /**
   * Extra conditions the compare-and-set must also match. A-016: closing an unpaid order requires
   * `paymentStatus: 'PENDING'`, so a capture that claimed it first keeps its holds.
   */
  expect?: Prisma.OrderWhereInput;
  /**
   * Work that must commit with the status change or not at all (A-039: a cancelled order's sold
   * units). It runs in the compare-and-set's transaction, and only for the caller that wins it.
   */
  within?: (tx: OutboxTx) => Promise<void>;
}

/**
 * A guard is a rule that a legal edge still has to satisfy. Keeping them here rather than inside
 * the services is what stops "confirm an unpaid order" from becoming possible via a new caller.
 */
const GUARDS: Partial<
  Record<OrderStatus, (order: OrderWithDetail, context: TransitionContext) => string | null>
> = {
  CONFIRMED: (order, context) => {
    const paymentStatus = order.paymentStatus as PaymentStatus;

    if (paymentStatus === 'CAPTURED') return null;
    if (order.grandTotalPaise === 0) return null;
    // COD is confirmed while still unpaid — that is the whole point of cash on delivery, and only
    // the checkout service is in a position to say so.
    if (context.unpaidConfirmation && paymentStatus === 'PENDING') return null;

    return `an order can only be confirmed once payment is captured (payment is ${paymentStatus})`;
  },
  // A-030 — a refunded status follows the money, whoever asks for it.
  REFUNDED: (order) => {
    if (order.paidPaise <= 0) return 'an order with nothing paid cannot be refunded';
    return order.refundedPaise >= order.paidPaise
      ? null
      : `an order is refunded only once its money went back (${order.refundedPaise} of ${order.paidPaise} paise)`;
  },
  PARTIALLY_REFUNDED: (order) =>
    order.refundedPaise > 0
      ? null
      : 'an order is partly refunded only once some of its money went back',
};

/**
 * D10 - where `POST /admin/orders/{id}/status` would move this order now: the edges staff may set
 * from its status (A-030) whose guard holds as well, so a status the route refuses is never
 * offered.
 */
export function settableNow(order: OrderWithDetail): OrderStatus[] {
  return adminSettableFrom(order.status as OrderStatus).filter((to) => !GUARDS[to]?.(order, {}));
}

/** The table's and the guards' answer for one move: INVALID_ORDER_TRANSITION when it is no. */
function assertMove(order: OrderWithDetail, to: OrderStatus, context: TransitionContext): void {
  const from = order.status as OrderStatus;

  if (!canTransition(from, to)) {
    throw new AppError(
      409,
      'INVALID_ORDER_TRANSITION',
      `An order cannot go from ${from} to ${to}`,
      { from, to, allowed: ORDER_TRANSITIONS[from] ?? [] },
    );
  }

  if (isParcelOnlyEdge(from, to) && !context.followsParcels) {
    throw new AppError(
      409,
      'INVALID_ORDER_TRANSITION',
      `An order goes from ${from} back to ${to} only when its parcels do`,
      { from, to, allowed: adminSettableFrom(from) },
    );
  }

  const guard = GUARDS[to]?.(order, context);
  if (guard) {
    throw new AppError(409, 'INVALID_ORDER_TRANSITION', guard, {
      from,
      to,
      allowed: ORDER_TRANSITIONS[from],
    });
  }
}

export const orderStateMachine = {
  transitions: ORDER_TRANSITIONS,
  canTransition,
  isTerminal,

  /**
   * The only legal way to change an order's status.
   *
   * The write is a compare-and-set on the CURRENT status, so two concurrent confirmations (a
   * webhook and a verify call, say) cannot both succeed — the loser is told the order already
   * moved, which is exactly the no-op L3 requires.
   */
  async transition(
    order: OrderWithDetail,
    to: OrderStatus,
    context: TransitionContext = {},
  ): Promise<OrderWithDetail> {
    const from = order.status as OrderStatus;

    if (from === to) return order;

    assertMove(order, to, context);

    // The status, the work that must commit with it, its history and audit rows (`moveIn`) and
    // what it announces (a confirmation's counters, A-129): one transaction, so a crash can never
    // leave a status without the rows that say how it got there.
    const won = await runInTransaction(async (tx) => {
      if (!(await orderStateMachine.moveIn(tx, order, to, context))) return false;
      if (to === 'CONFIRMED') await orderStateMachine.announceConfirmedIn(tx, order);
      return true;
    });

    if (!won) {
      const current = await orderRepository.findById(order.id);
      // Somebody else already made this exact move; that is success, not a conflict.
      if (current?.status === to) return current;

      throw new AppError(
        409,
        'ORDER_CHANGED',
        'This order changed while you were working on it — reload and try again',
        { from, to, actual: current?.status ?? null },
      );
    }

    logger.info({ orderId: order.id, from, to }, 'order status changed');
    if (to === 'CONFIRMED') logger.info({ orderId: order.id, to }, 'order confirmed');

    return (await orderRepository.findById(order.id))!;
  },

  /**
   * One move inside the caller's transaction: the compare-and-set on the status `order` had, the
   * status written last (A-077), the work that must commit with it, its history row and its audit
   * row (UX-45) - all or nothing, so a crash can never leave a status without the rows that say
   * how it got there. False when the order no longer had that status: nothing was written. What
   * the move announces (a confirmation's counters, `announceConfirmedIn`) is the caller's.
   */
  async moveIn(
    tx: OutboxTx,
    order: OrderWithDetail,
    to: OrderStatus,
    context: TransitionContext = {},
  ): Promise<boolean> {
    const from = order.status as OrderStatus;
    assertMove(order, to, context);

    const moved = await orderRepository.transitionStatus(
      order.id,
      from,
      { ...(context.data ?? {}), status: to },
      context.expect,
      tx,
    );
    if (!moved) return false;

    if (context.within) await context.within(tx);
    const shown =
      context.noteIsCustomerVisible === undefined
        ? {}
        : { noteIsCustomerVisible: context.noteIsCustomerVisible };
    await orderRepository.recordHistory(
      {
        orderId: order.id,
        fromStatus: from,
        toStatus: to,
        note: context.note ?? null,
        actorType: context.actorType ?? 'SYSTEM',
        actorId: context.actorId ?? null,
        actorName: context.actorName ?? null,
        isCustomerVisible: context.isCustomerVisible ?? true,
        metaJson: historyMetaJson(context.meta, context.noteIsCustomerVisible),
      },
      tx,
    );
    await auditService.recordStatusChangeIn(tx, {
      entity: 'Order',
      entityId: order.id,
      entityLabel: order.orderNumber,
      from,
      to,
      actor: context,
      meta: {
        orderNumber: order.orderNumber,
        note: context.note ?? null,
        ...shown,
        ...context.meta,
      },
      ...(to === 'CANCELLED' ? { severity: 'WARNING' as const } : {}),
    });
    return true;
  },

  /**
   * A-029 - the confirmation's own move, inside the caller's transaction (the one holding the
   * payment's compare-and-set): PENDING_PAYMENT -> CONFIRMED only while the order still waits for
   * its money (payment PENDING, A-016), with the capture's columns and the history row. False when
   * the order no longer waits. The caller announces the confirmation in the same transaction
   * (`announceConfirmedIn`, A-129).
   */
  async confirmCaptureIn(
    tx: Prisma.TransactionClient,
    orderId: string,
    data: Prisma.OrderUpdateManyMutationInput & { paymentStatus: 'CAPTURED' },
    note: string,
  ): Promise<boolean> {
    const moved = await orderRepository.transitionStatus(
      orderId,
      'PENDING_PAYMENT',
      { ...data, status: 'CONFIRMED' },
      { paymentStatus: 'PENDING' },
      tx,
    );
    if (!moved) return false;

    await orderRepository.recordHistory(
      {
        orderId,
        fromStatus: 'PENDING_PAYMENT',
        toStatus: 'CONFIRMED',
        note,
        actorType: 'SYSTEM',
        actorId: null,
        actorName: null,
        isCustomerVisible: true,
        metaJson: null,
      },
      tx,
    );
    // UX-45 - and its audit row, in the same transaction.
    await auditService.recordStatusChangeIn(tx, {
      entity: 'Order',
      entityId: orderId,
      from: 'PENDING_PAYMENT',
      to: 'CONFIRMED',
      actor: { actorType: 'SYSTEM' },
      meta: { note },
    });
    return true;
  },

  /**
   * What a confirmation tells the catalog, in the confirmation's own transaction (A-129): one
   * `order.confirmed` row per line, keyed on the line, so purchaseCount and the product's soldCount
   * move once per line however often the confirmation is announced.
   */
  async announceConfirmedIn(
    tx: OutboxTx,
    order: Pick<OrderWithDetail, 'id' | 'items'>,
  ): Promise<void> {
    if (order.items.length === 0) return;
    // Prompt 7 left ProductStat.purchaseCount at zero on purpose; this is where it starts moving.
    await outbox.enqueue(
      tx,
      ...order.items.map((item) => ({
        topic: 'order.confirmed' as const,
        aggregateType: 'Order',
        aggregateId: order.id,
        payload: { productId: item.productId, variantId: item.variantId, qty: item.qty },
        dedupeKey: `order.confirmed:${item.id}`,
      })),
    );
  },
};
