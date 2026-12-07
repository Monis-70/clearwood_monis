import request from 'supertest';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app';
import type * as envModule from '../src/config/env';
import { prisma } from '../src/config/prisma';
import { paymentSettingsService } from '../src/modules/payments/paymentSettings.service';

import { setStockForProduct } from './helpers/stock';

/**
 * BC-37 with the shop's switches off: cash on delivery switched off store-wide answers DISABLED
 * (not PINCODE, which a shopper would read as "not at my address"), and online payment that is not
 * available answers ONLINE_UNAVAILABLE. Online payment is forced off for this file alone (it is
 * the server's, an env flag); COD is switched off where the shop switches it, in the payment
 * settings (A-037). One-time codes cannot be delivered here either (A-026): the guest code check
 * cannot be switched on, and its routes are off.
 */
vi.mock('../src/config/env', async (importOriginal) => ({
  ...(await importOriginal<typeof envModule>()),
  onlinePaymentsEnabled: false,
  otpDeliverable: false,
}));

const app = createApp();
const API = '/api/v1';

afterAll(async () => {
  await paymentSettingsService.update({ codEnabled: true });
});

describe('checkout payment methods with the switches off (BC-37)', () => {
  it('answers DISABLED for cash on delivery and ONLINE_UNAVAILABLE for online payment', async () => {
    await paymentSettingsService.update({ codEnabled: false });
    await setStockForProduct('mahseer-counter-stool', 10);
    const product = await prisma.product.findUniqueOrThrow({
      where: { slug: 'mahseer-counter-stool' },
      include: { variants: { where: { deletedAt: null }, orderBy: { sku: 'asc' }, take: 1 } },
    });

    const added = await request(app)
      .post(`${API}/cart/items`)
      .send({ productId: product.id, variantId: product.variants[0]!.id, qty: 1 });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    const cookie = (added.headers['set-cookie'] as unknown as string[])
      .find((value) => value.startsWith('cw_cart='))!
      .split(';')[0]!;

    const init = await request(app)
      .post(`${API}/checkout/init`)
      .set('Cookie', cookie)
      .send({
        contact: { email: 'switches.off@example.com', phone: '919810000456' },
        shippingAddress: {
          fullName: 'Switches Off',
          phone: '919810000456',
          line1: '14 Marine Drive',
          city: 'Mumbai',
          state: 'Maharashtra',
          stateCode: 'MH',
          pincode: '400001',
        },
        sameAsShipping: true,
      });
    expect(init.status, JSON.stringify(init.body)).toBe(201);

    expect(init.body.data.codAvailable).toBe(false);
    const total = init.body.data.breakdown.grandTotalPaise as number;
    expect(init.body.data.methods).toEqual([
      {
        provider: 'RAZORPAY',
        label: 'Card, UPI, netbanking or wallet',
        isAvailable: false,
        unavailableReason: 'Online payment is not available yet',
        unavailableCode: 'ONLINE_UNAVAILABLE',
        feePaise: 0,
        grandTotalPaise: total,
      },
      {
        provider: 'COD',
        label: 'Cash on delivery',
        isAvailable: false,
        unavailableReason: 'Cash on delivery is switched off',
        unavailableCode: 'DISABLED',
        feePaise: 0,
        grandTotalPaise: total,
      },
    ]);

    // A-026: where no code can reach a shopper, the code routes are off...
    const code = await request(app)
      .post(`${API}/checkout/${init.body.data.id as string}/contact/code`)
      .set('Cookie', cookie);
    expect(code.status, JSON.stringify(code.body)).toBe(404);
    expect(code.body.error.code).toBe('CAPABILITY_OFF');
  });

  it('refuses to make guests confirm a number no code can reach (A-026)', async () => {
    await expect(
      paymentSettingsService.update({ codGuestVerification: 'OTP' }),
    ).rejects.toMatchObject({
      statusCode: 422,
      code: 'SETTING_NOT_AVAILABLE',
      details: { field: 'codGuestVerification' },
    });
    expect(await paymentSettingsService.read()).toMatchObject({
      codGuestVerification: 'OFF',
      availability: { otpDelivery: false },
    });
  });
});
