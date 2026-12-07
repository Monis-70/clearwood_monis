import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  // A-083 - this whole file runs the API with the production pool of 8 connections per worker.
  process.env.DATABASE_CONNECTION_LIMIT = '8';
});

import { env } from '../src/config/env';
import { prisma } from '../src/config/prisma';
import { AppError } from '../src/utils/AppError';

import { expectNoInfrastructureFailures, runConcurrently } from './helpers/concurrency';
import { Shopper } from './helpers/paidOrder';
import { setStockForProduct } from './helpers/stock';

/**
 * A-083 - a placement holds ONE connection. Its split is computed from rules and catalog facts
 * before its transaction opens, so a transaction never waits on the pool for a second connection;
 * sixteen placements at once against a pool of eight queue for connections and for the shared
 * variant's row lock, and every one of them places (PROJECT_CONTEXT §34: measured, not assumed).
 */

const SLUG = 'pathshala-study-chair';
const PLACEMENTS = 16;

const ADDRESS = {
  fullName: 'Pool Buyer',
  phone: '919810000777',
  line1: '9 Brigade Road',
  city: 'Bengaluru',
  state: 'Karnataka',
  stateCode: 'KA',
  pincode: '560025',
};

/** A shopper at the last step: a cart of one unit and a checkout session ready to place. */
async function readyToPlace(variant: { productId: string; id: string }, index: number) {
  const shopper = new Shopper();
  const added = await shopper.post('/cart/items', {
    productId: variant.productId,
    variantId: variant.id,
    qty: 1,
  });
  expect(added.status, JSON.stringify(added.body)).toBe(201);

  const init = await shopper.post('/checkout/init', {
    contact: { email: `pool.${index}.${Date.now()}@example.com`, phone: ADDRESS.phone },
    shippingAddress: ADDRESS,
    sameAsShipping: true,
  });
  expect(init.status, JSON.stringify(init.body)).toBe(201);
  return { shopper, sessionId: init.body.data.id as string };
}

describe('placement holds one connection, so a busy minute fits the pool (A-083)', () => {
  it('places sixteen orders at once against connection_limit=8, each with its hold and its split', async () => {
    expect(env.DATABASE_CONNECTION_LIMIT).toBe(8);
    await setStockForProduct(SLUG, 500);
    const product = await prisma.product.findUniqueOrThrow({
      where: { slug: SLUG },
      include: { variants: { where: { deletedAt: null }, take: 1 } },
    });
    const variant = product.variants[0]!;
    const before = variant.reservedQty;

    const ready: Awaited<ReturnType<typeof readyToPlace>>[] = [];
    for (let index = 0; index < PLACEMENTS; index += 1) {
      ready.push(await readyToPlace(variant, index));
    }

    const result = await runConcurrently(PLACEMENTS, async (index) => {
      const { shopper, sessionId } = ready[index]!;
      const response = await shopper.post(`/checkout/${sessionId}/place`, {
        paymentProvider: 'RAZORPAY',
      });
      if (response.status !== 201) {
        const error = (response.body as { error?: { code?: string; message?: string } }).error;
        throw new AppError(response.status, error?.code ?? 'UNKNOWN', error?.message ?? '');
      }
      return response.body.data as { orderId: string };
    });

    expectNoInfrastructureFailures(result);
    expect(result.ok, JSON.stringify(result.reasons)).toBe(PLACEMENTS);

    const orderIds = result.values.map((placed) => placed.orderId);
    expect(
      (await prisma.productVariant.findUniqueOrThrow({ where: { id: variant.id } })).reservedQty,
    ).toBe(before + PLACEMENTS);
    expect(
      await prisma.stockReservation.count({
        where: { orderId: { in: orderIds }, status: 'RESERVED' },
      }),
    ).toBe(PLACEMENTS);
    const splitOrders = await prisma.splitAllocation.groupBy({
      by: ['orderId'],
      where: { orderId: { in: orderIds } },
    });
    expect(splitOrders).toHaveLength(PLACEMENTS);
  }, 90_000);
});
