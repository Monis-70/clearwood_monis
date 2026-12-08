import { Prisma } from '@prisma/client';

import { formatINR } from '@shared/money';
import type { CodCollectedInput } from '@shared/schemas/order';
import type { CodCollectionDto } from '@shared/types/order';

import { logger } from '../../config/logger';
import { prisma } from '../../config/prisma';
import { orderRepository } from '../../repositories/order.repository';
import { paymentRepository } from '../../repositories/payment.repository';
import { AppError } from '../../utils/AppError';

/**
 * A-038 (lead decision D3) - the cash a crew or courier collected on a cash-on-delivery order,
 * recorded once by staff.
 *
 * Its own transaction, never the online capture claim: the COD payment moves PENDING -> CAPTURED
 * and the order's `paidPaise` is set from 0 to the amount that was due, each by a predicated write
 * (M2), so two clicks or two staff record it once. Nothing else moves: no order status, no stock,
 * no Route transfer (COD money never passes through Razorpay), no refund and no
 * capture-on-a-closed-order path. Courier remittance is reconciled with Shiprocket (Phase 4).
 */

/** The order statuses cash is collected in: at the door, or recorded after it. */
export const COD_COLLECTABLE_STATUSES = [
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'RETURN_REQUESTED',
  'RETURNED',
] as const;

function collectedAlready(orderNumber: string, capturedAt: Date | null): AppError {
  return new AppError(
    409,
    'COD_ALREADY_COLLECTED',
    `The cash for order ${orderNumber} is already recorded as collected.`,
    { orderNumber, collectedAt: capturedAt?.toISOString() ?? null },
  );
}

export const codCollectionService = {
  async collect(
    orderId: string,
    input: CodCollectedInput,
    actor: { actorId: string | null },
  ): Promise<CodCollectionDto> {
    const order = await orderRepository.findById(orderId);
    if (!order) throw AppError.notFound('Order not found', { orderId });

    const payment = await paymentRepository.codPaymentFor(order.id);
    if (!payment) {
      throw new AppError(
        409,
        'NOT_A_COD_ORDER',
        `Order ${order.orderNumber} was not placed for cash on delivery: there is no cash to record.`,
        { orderNumber: order.orderNumber },
      );
    }
    if (payment.status === 'CAPTURED')
      throw collectedAlready(order.orderNumber, payment.capturedAt);

    if (!(COD_COLLECTABLE_STATUSES as readonly string[]).includes(order.status)) {
      throw new AppError(
        409,
        'COD_NOT_COLLECTABLE',
        `Cash is collected on delivery, and order ${order.orderNumber} is ${order.status}: record ` +
          'the cash once the order is out for delivery or delivered.',
        { status: order.status, collectable: COD_COLLECTABLE_STATUSES },
      );
    }
    if (order.duePaise <= 0) {
      throw new AppError(
        409,
        'COD_NOTHING_DUE',
        `Nothing is due on order ${order.orderNumber}: there is no cash to record.`,
        { orderNumber: order.orderNumber },
      );
    }
    if (input.amountPaise !== undefined && input.amountPaise !== order.duePaise) {
      throw new AppError(
        422,
        'COD_AMOUNT_MISMATCH',
        `The cash collected is the amount due, ${formatINR(order.duePaise)}. If the crew collected ` +
          'a different sum, settle it with the customer first: only the amount due can be recorded.',
        { duePaise: order.duePaise, amountPaise: input.amountPaise, field: 'amountPaise' },
      );
    }

    const amountPaise = order.duePaise;
    const reference = input.reference ?? null;

    await prisma.$transaction(
      async (tx) => {
        const collected = await paymentRepository.markCodCollected(
          payment.id,
          {
            capturedPaise: amountPaise,
            collectedById: actor.actorId,
            collectionReference: reference,
          },
          tx,
        );
        // Another click or another person recorded it first.
        if (!collected) throw collectedAlready(order.orderNumber, null);

        const booked = await orderRepository.recordCodCollection(
          order.id,
          amountPaise,
          COD_COLLECTABLE_STATUSES,
          tx,
        );
        if (!booked) {
          throw new AppError(
            409,
            'ORDER_CHANGED',
            `Order ${order.orderNumber} changed while the cash was being recorded: open it again ` +
              'and record the cash if it is still due.',
            { orderNumber: order.orderNumber },
          );
        }
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );

    const recorded = await paymentRepository.findById(payment.id);
    logger.info(
      { orderNumber: order.orderNumber, amountPaise, collectedById: actor.actorId },
      'cash on delivery recorded as collected',
    );

    return {
      orderId: order.id,
      orderNumber: order.orderNumber,
      paymentId: payment.id,
      amountPaise,
      collectedAt: (recorded?.capturedAt ?? new Date()).toISOString(),
      collectedById: actor.actorId,
      reference,
    };
  },
};
