import { beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../src/config/prisma';
import { payment as paymentDriver } from '../src/container';
import type { MockPaymentDriver } from '../src/drivers/payment';
import { orderStateMachine } from '../src/modules/orders/orderStateMachine';
import { orderRepository } from '../src/repositories/order.repository';

import { placeAndPayOrder } from './helpers/paidOrder';
import { setStockForProduct } from './helpers/stock';

/**
 * The transition tables (B1): one table per entity, and every status write a compare-and-set on
 * it, in one transaction with its history and audit rows (S1).
 */

const mock = paymentDriver as MockPaymentDriver;
const SLUG = 'konark-storage-bench';

beforeAll(async () => {
  mock.setScenario('success');
  await setStockForProduct(SLUG, 900);
});

describe('an order status is set by its table and nothing else (A-077)', () => {
  it('writes the status the table checked, whatever the extra columns say', async () => {
    const paid = await placeAndPayOrder({ qty: 1, slug: SLUG });
    const order = (await orderRepository.findById(paid.orderId))!;
    expect(order.status).toBe('CONFIRMED');

    // A caller that smuggles a status into the extra columns (the type refuses it; a cast does not).
    const moved = await orderStateMachine.transition(order, 'PROCESSING', {
      actorType: 'SYSTEM',
      data: { status: 'DELIVERED' } as never,
    });

    expect(moved.status).toBe('PROCESSING');
    expect(
      (await prisma.order.findUniqueOrThrow({ where: { id: order.id }, select: { status: true } }))
        .status,
    ).toBe('PROCESSING');
    const last = await prisma.orderStatusHistory.findFirstOrThrow({
      where: { orderId: order.id },
      orderBy: { createdAt: 'desc' },
    });
    expect(last).toMatchObject({ fromStatus: 'CONFIRMED', toStatus: 'PROCESSING' });
  });
});
