import { beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../src/config/prisma';
import { payment as paymentDriver } from '../src/container';
import type { MockPaymentDriver } from '../src/drivers/payment';
import { ndrSettlementService } from '../src/modules/fulfilment/ndrSettlement.service';
import { shipmentService } from '../src/modules/fulfilment/shipment.service';
import { trackingService } from '../src/modules/fulfilment/tracking.service';
import {
  pickupLocationRepository,
  shippingProviderRepository,
} from '../src/repositories/shipment.repository';

import { placeAndPayOrder } from './helpers/paidOrder';
import { setStockForProduct } from './helpers/stock';

/**
 * `npm run ndr:settle` (A-088): delivery problems that moves made before A-088 left waiting on
 * parcels that had already ended are settled through the function the move itself uses.
 */

const mock = paymentDriver as MockPaymentDriver;
const SLUG = 'konark-storage-bench';
const STAFF = { actorType: 'ADMIN' as const, actorId: null, actorName: 'NDR settle test' };

beforeAll(async () => {
  mock.setScenario('success');
  await setStockForProduct(SLUG, 200);

  if (!(await shippingProviderRepository.findByCode('MANUAL'))) {
    await shippingProviderRepository.create({
      code: 'MANUAL',
      name: 'Own truck',
      driver: 'manual',
      isActive: true,
      isDefault: true,
    });
  }
  if (!(await pickupLocationRepository.findByCode('MAIN'))) {
    await pickupLocationRepository.create({
      code: 'MAIN',
      name: 'Main warehouse',
      contactName: 'Dispatch',
      phone: '919810000010',
      line1: '1 Industrial Estate',
      city: 'Mumbai',
      state: 'Maharashtra',
      stateCode: 'MH',
      pincode: '400001',
      isActive: true,
      isDefault: true,
    });
  }
});

/** A paid order's hand-arranged parcel whose delivery failed: its NDR is OPEN. */
async function undelivered(): Promise<{ id: string; shipmentNumber: string; ndrId: string }> {
  const paid = await placeAndPayOrder({ qty: 1, slug: SLUG });
  const parcel = await shipmentService.create(paid.orderNumber, { manual: true }, STAFF);
  await shipmentService.assignAwb(
    parcel.shipmentNumber,
    { manualAwb: `NDRS-${Date.now()}`, manualCourierName: 'Own truck' },
    STAFF,
  );
  for (const status of ['PICKED_UP', 'OUT_FOR_DELIVERY', 'UNDELIVERED'] as const) {
    await trackingService.setStatus(
      parcel.shipmentNumber,
      { status, isCustomerVisible: true },
      STAFF,
    );
  }
  const ndr = await prisma.ndrRecord.findFirstOrThrow({ where: { shipmentId: parcel.id } });
  expect(ndr.status).toBe('OPEN');
  return { id: parcel.id, shipmentNumber: parcel.shipmentNumber, ndrId: ndr.id };
}

/** What a move made before A-088 left: the parcel ended, its NDR still waiting. */
const endedBeforeA088 = (shipmentId: string, status: 'DELIVERED' | 'LOST') =>
  prisma.shipment.update({ where: { id: shipmentId }, data: { status } });

const statusOf = async (ndrId: string) =>
  (await prisma.ndrRecord.findUniqueOrThrow({ where: { id: ndrId } })).status;

const auditRows = (ndrIds: string[]) =>
  prisma.auditLog.count({ where: { entity: 'NdrRecord', entityId: { in: ndrIds } } });

describe('npm run ndr:settle settles the NDRs moves made before A-088 left waiting (A-088)', () => {
  it('lists them in a dry run without writing, settles them with --apply, and finds none again', async () => {
    const delivered = await undelivered();
    const lost = await undelivered();
    const waiting = await undelivered();
    await endedBeforeA088(delivered.id, 'DELIVERED');
    await endedBeforeA088(lost.id, 'LOST');
    const settledIds = [delivered.ndrId, lost.ndrId];

    const dry = await ndrSettlementService.settleStale({ apply: false });
    expect(dry).toMatchObject({ applied: false, failures: [], more: false });
    expect(dry.settled).toEqual(
      expect.arrayContaining([
        {
          ndrId: delivered.ndrId,
          shipmentNumber: delivered.shipmentNumber,
          shipmentStatus: 'DELIVERED',
          from: 'OPEN',
          to: 'RESOLVED',
        },
        {
          ndrId: lost.ndrId,
          shipmentNumber: lost.shipmentNumber,
          shipmentStatus: 'LOST',
          from: 'OPEN',
          to: 'CLOSED',
        },
      ]),
    );
    expect(dry.settled.map((entry) => entry.ndrId)).not.toContain(waiting.ndrId);
    expect(await statusOf(delivered.ndrId), 'a dry run writes nothing').toBe('OPEN');
    expect(await statusOf(lost.ndrId)).toBe('OPEN');
    expect(await auditRows(settledIds)).toBe(0);

    const applied = await ndrSettlementService.settleStale({ apply: true });
    expect(applied).toMatchObject({ applied: true, failures: [], more: false });
    expect(applied.settled.map((entry) => entry.ndrId)).toEqual(expect.arrayContaining(settledIds));
    expect(await statusOf(delivered.ndrId)).toBe('RESOLVED');
    expect(await statusOf(lost.ndrId)).toBe('CLOSED');
    expect(await statusOf(waiting.ndrId), 'a parcel still waiting keeps its NDR').toBe('OPEN');
    expect(await auditRows(settledIds), 'each settled NDR is in its History').toBe(2);

    const again = await ndrSettlementService.settleStale({ apply: true });
    expect(again).toMatchObject({ applied: true, checked: 0, settled: [], more: false });
    expect(await auditRows(settledIds)).toBe(2);
  });

  it('pages through them, and settles at most `limit` a run, saying when more remain', async () => {
    // One NDR a page: each page starts after the last one seen, which the run has just settled.
    const paged = [await undelivered(), await undelivered()];
    for (const parcel of paged) await endedBeforeA088(parcel.id, 'DELIVERED');
    const all = await ndrSettlementService.settleStale({ apply: true, batch: 1 });
    expect(all).toMatchObject({ checked: 2, failures: [], more: false });
    expect(await Promise.all(paged.map((parcel) => statusOf(parcel.ndrId)))).toEqual([
      'RESOLVED',
      'RESOLVED',
    ]);

    const first = await undelivered();
    const second = await undelivered();
    await endedBeforeA088(first.id, 'DELIVERED');
    await endedBeforeA088(second.id, 'DELIVERED');

    const bounded = await ndrSettlementService.settleStale({ apply: true, limit: 1 });
    expect(bounded).toMatchObject({ checked: 1, more: true });
    expect(bounded.settled).toHaveLength(1);

    const rest = await ndrSettlementService.settleStale({ apply: true, limit: 1 });
    expect(rest).toMatchObject({ checked: 1, more: false });
    expect([await statusOf(first.ndrId), await statusOf(second.ndrId)]).toEqual([
      'RESOLVED',
      'RESOLVED',
    ]);
  });
});
