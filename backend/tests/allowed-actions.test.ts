import { randomUUID } from 'node:crypto';

import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  NDR_ACTIONS,
  NDR_STATUSES,
  ORDER_ACTIONS,
  ORDER_STATUSES,
  REFUND_ACTIONS,
  REFUND_STATUSES,
  RETURN_ACTIONS,
  SHIPMENT_ACTIONS,
  SHIPMENT_STATUSES,
  type NdrAction,
  type OrderAction,
  type OrderStatus,
  type RefundAction,
  type ReturnAction,
  type ShipmentAction,
  type ShipmentStatus,
} from '@shared/enums';
import { istDateString } from '@shared/time';
import type {
  OrderAllowedAction,
  PaymentAttentionRefundDto,
  RefundAllowedAction,
  RefundDto,
} from '@shared/types/order';
import type {
  NdrAllowedAction,
  NdrRecordDto,
  ReturnAllowedAction,
  ShipmentAllowedAction,
} from '@shared/types/fulfilment';

import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { payment as paymentDriver } from '../src/container';
import type { MockPaymentDriver } from '../src/drivers/payment';
import { passwordService } from '../src/modules/auth/password.service';
import { returnService } from '../src/modules/fulfilment/return.service';
import { checkoutService } from '../src/modules/orders/checkout.service';
import { refundService } from '../src/modules/payments/refund/refund.service';
import { orderRepository } from '../src/repositories/order.repository';
import { refundRepository } from '../src/repositories/payment.repository';
import { returnRepository } from '../src/repositories/return.repository';
import {
  ndrRepository,
  pickupLocationRepository,
  shippingProviderRepository,
} from '../src/repositories/shipment.repository';

import { placeAndPayOrder, placeOnlineOrder, Shopper } from './helpers/paidOrder';
import { setStockForProduct } from './helpers/stock';

/**
 * D10 (UX-03, BC-49): `allowedActions` is exactly what the routes accept.
 *
 * For every entity and every status it can reach, each action the DTO lists is taken through its
 * real route on a fresh record in that status and must succeed, and each action it does not list
 * must be refused with a code. The table is the services' own (S9): the admin never needs a copy.
 */

const app = createApp();
const ADMIN_API = '/api/v1/admin';
const mock = paymentDriver as MockPaymentDriver;
const SLUG = 'konark-storage-bench';
const PASSWORD = 'Rosewood-Teak-2026';
const ADMIN_ACTOR = { actorType: 'ADMIN' as const, actorId: null, actorName: 'Actions test' };
/** Each case builds a fresh record per action it offers: room for that on a loaded machine. */
const WALK_TIMEOUT_MS = 240_000;

interface Session {
  cookie: string;
  csrf: string;
}

let admin: Session;

async function signIn(email: string): Promise<Session> {
  const role = await prisma.role.findUniqueOrThrow({ where: { code: 'SUPER_ADMIN' } });
  const user = await prisma.adminUser.upsert({
    where: { email },
    update: { status: 'ACTIVE', failedLoginCount: 0, lockedUntil: null, deletedAt: null },
    create: {
      email,
      name: 'Allowed actions',
      passwordHash: await passwordService.hash(PASSWORD),
      status: 'ACTIVE',
    },
  });
  await prisma.adminUserRole.upsert({
    where: { adminUserId_roleId: { adminUserId: user.id, roleId: role.id } },
    update: {},
    create: { adminUserId: user.id, roleId: role.id },
  });

  const login = await request(app)
    .post(`${ADMIN_API}/auth/login`)
    .send({ email, password: PASSWORD });
  expect(login.status, JSON.stringify(login.body)).toBe(200);
  const raw = login.headers['set-cookie'];
  const jar = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return {
    cookie: jar.map((cookie) => cookie.split(';')[0]).join('; '),
    csrf:
      jar
        .find((cookie) => cookie.startsWith('cw_adm_csrf='))
        ?.split(';')[0]
        ?.split('=')[1] ?? '',
  };
}

const enc = encodeURIComponent;

function post(path: string, body: Record<string, unknown> = {}, keyed = false) {
  const req = request(app)
    .post(`${ADMIN_API}${path}`)
    .set('Cookie', admin.cookie)
    .set('X-CSRF-Token', admin.csrf);
  return (keyed ? req.set('Idempotency-Key', randomUUID()) : req).send(body);
}

function get(path: string) {
  return request(app).get(`${ADMIN_API}${path}`).set('Cookie', admin.cookie);
}

function expectOk(response: request.Response, what: string): void {
  expect(response.status, `${what}: ${JSON.stringify(response.body)}`).toBeGreaterThanOrEqual(200);
  expect(response.status, `${what}: ${JSON.stringify(response.body)}`).toBeLessThan(300);
}

function expectRefused(response: request.Response, what: string): void {
  expect(
    [409, 422],
    `${what} is not listed, so it must be refused: ${response.status} ${JSON.stringify(response.body)}`,
  ).toContain(response.status);
  expect(response.body.error?.code, what).toMatch(/^[A-Z][A-Z_]+$/);
}

/** G1: what the walk saw, so a table that offers or refuses nothing fails the run. */
const seen = {
  order: { listed: new Set<string>(), refused: new Set<string>(), statuses: new Set<string>() },
  shipment: { listed: new Set<string>(), refused: new Set<string>(), statuses: new Set<string>() },
  return: { listed: new Set<string>(), refused: new Set<string>(), statuses: new Set<string>() },
  refund: {
    listed: new Set<string>(),
    refused: new Set<string>(),
    statuses: new Set<string>(),
    /** Refunds the attention queue listed too, and said the same of. */
    queued: new Set<string>(),
  },
  ndr: { listed: new Set<string>(), refused: new Set<string>(), statuses: new Set<string>() },
};

beforeAll(async () => {
  mock.setScenario('success');
  await setStockForProduct(SLUG, 2_000);
  admin = await signIn('allowed.actions@clearwood.local');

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

/* ------------------------------------------------------------------ orders */

interface OrderFixture {
  orderId: string;
  orderNumber: string;
  itemId: string;
}

let codSequence = 0;

/** A cash-on-delivery order from a buyer nobody has seen, so no COD cap is near. */
async function codOrder(): Promise<OrderFixture> {
  codSequence += 1;
  const phone = `9196${String(Date.now() % 1_000_000).padStart(6, '0')}${codSequence % 10}${codSequence % 7}`;
  const shopper = new Shopper();
  const product = await prisma.product.findUniqueOrThrow({
    where: { slug: SLUG },
    include: { variants: { where: { deletedAt: null }, take: 1 } },
  });
  const added = await shopper.post('/cart/items', {
    productId: product.id,
    variantId: product.variants[0]!.id,
    qty: 2,
  });
  expect(added.status, JSON.stringify(added.body)).toBe(201);
  const init = await shopper.post('/checkout/init', {
    contact: { email: `d10.${Date.now()}.${codSequence}@example.com`, phone },
    shippingAddress: {
      fullName: 'Cash Buyer',
      phone,
      line1: '9 Marine Drive',
      city: 'Mumbai',
      state: 'Maharashtra',
      stateCode: 'MH',
      pincode: '400001',
    },
    sameAsShipping: true,
  });
  expect(init.status, JSON.stringify(init.body)).toBe(201);
  const placed = await shopper.post(`/checkout/${init.body.data.id}/place`, {
    paymentProvider: 'COD',
  });
  expect(placed.status, JSON.stringify(placed.body)).toBe(201);
  const order = (await orderRepository.findByNumber(placed.body.data.orderNumber as string))!;
  return { orderId: order.id, orderNumber: order.orderNumber, itemId: order.items[0]!.id };
}

async function paid(): Promise<OrderFixture> {
  const order = await placeAndPayOrder({ qty: 2, slug: SLUG });
  return { orderId: order.orderId, orderNumber: order.orderNumber, itemId: order.itemId };
}

async function unpaid(): Promise<OrderFixture> {
  const placed = await placeOnlineOrder({ qty: 2, slug: SLUG });
  const order = (await orderRepository.findById(placed.orderId))!;
  return { orderId: order.id, orderNumber: order.orderNumber, itemId: order.items[0]!.id };
}

async function setOrderStatus(order: OrderFixture, status: OrderStatus): Promise<OrderFixture> {
  expectOk(await post(`/orders/${order.orderId}/status`, { status }), `status ${status}`);
  return order;
}

/** Ships the whole order in one hand-arranged parcel and moves it through `steps`. */
async function shipThrough(
  order: OrderFixture,
  steps: ShipmentStatus[],
  /** When the parcel's last step happened (A-090), as an IST day: default now. */
  occurredAt?: string,
): Promise<OrderFixture> {
  const created = await post(`/orders/${enc(order.orderNumber)}/shipments`, { manual: true }, true);
  expectOk(created, 'ship');
  const shipmentNumber = created.body.data.shipmentNumber as string;
  expectOk(
    await post(`/shipments/${enc(shipmentNumber)}/awb`, {
      manualAwb: `D10-${randomUUID().slice(0, 8)}`,
      manualCourierName: 'Own truck',
    }),
    'awb',
  );
  for (const [index, status] of steps.entries()) {
    const last = index === steps.length - 1;
    expectOk(
      await post(`/shipments/${enc(shipmentNumber)}/status`, {
        status,
        isCustomerVisible: true,
        ...(last && occurredAt ? { occurredAt } : {}),
      }),
      `parcel ${status}`,
    );
  }
  return order;
}

const ORDER_SCENARIOS: [string, () => Promise<OrderFixture>][] = [
  ['PENDING_PAYMENT', unpaid],
  [
    'PAYMENT_FAILED',
    async () => {
      const order = await unpaid();
      await checkoutService.failOrder((await orderRepository.findById(order.orderId))!, 'test');
      return order;
    },
  ],
  [
    'EXPIRED',
    async () => {
      const order = await unpaid();
      const row = (await orderRepository.findById(order.orderId))!;
      await checkoutService.closeUnpaid(row, 'EXPIRED', { actorType: 'SYSTEM', note: 'test' });
      return order;
    },
  ],
  ['CONFIRMED', paid],
  ['PROCESSING', async () => setOrderStatus(await paid(), 'PROCESSING')],
  ['READY_TO_SHIP', async () => shipThrough(await paid(), [])],
  ['SHIPPED', async () => shipThrough(await paid(), ['PICKED_UP'])],
  ['OUT_FOR_DELIVERY', async () => shipThrough(await paid(), ['PICKED_UP', 'OUT_FOR_DELIVERY'])],
  [
    'DELIVERED',
    async () => shipThrough(await paid(), ['PICKED_UP', 'OUT_FOR_DELIVERY', 'DELIVERED']),
  ],
  [
    // A-047 - delivered 30 days ago: only a late return can be raised.
    'DELIVERED (return window closed)',
    async () =>
      shipThrough(
        await paid(),
        ['PICKED_UP', 'OUT_FOR_DELIVERY', 'DELIVERED'],
        istDateString(new Date(Date.now() - 30 * 86_400_000)),
      ),
  ],
  [
    'CANCELLED',
    async () => {
      const order = await paid();
      expectOk(await post(`/orders/${order.orderId}/cancel`, {}), 'cancel');
      return order;
    },
  ],
  [
    'RETURN_REQUESTED',
    async () => {
      const order = await shipThrough(await paid(), ['PICKED_UP', 'OUT_FOR_DELIVERY', 'DELIVERED']);
      await returnService.create(
        order.orderNumber,
        {
          reason: 'DEFECTIVE',
          resolution: 'REFUND',
          isExchange: false,
          items: [{ orderItemId: order.itemId, qty: 1 }],
        },
        ADMIN_ACTOR,
      );
      return order;
    },
  ],
  ['CONFIRMED (cash on delivery)', codOrder],
  [
    'DELIVERED (cash on delivery)',
    async () => shipThrough(await codOrder(), ['PICKED_UP', 'OUT_FOR_DELIVERY', 'DELIVERED']),
  ],
];

function attemptOrder(
  order: OrderFixture,
  action: OrderAction,
  to?: OrderStatus,
  outsideWindow = false,
) {
  switch (action) {
    case 'CHANGE_STATUS':
      return post(`/orders/${order.orderId}/status`, { status: to, isCustomerVisible: true });
    case 'CANCEL':
      return post(`/orders/${order.orderId}/cancel`, { reason: 'CUSTOMER_REQUEST' });
    case 'REFUND':
      return post(`/orders/${enc(order.orderNumber)}/refunds`, {
        lines: [{ orderItemId: order.itemId, qty: 1 }],
        reason: 'CUSTOMER_REQUEST',
      });
    case 'SHIP':
      return post(`/orders/${enc(order.orderNumber)}/shipments`, { manual: true }, true);
    case 'RECORD_COD_COLLECTED':
      return post(`/orders/${order.orderId}/cod-collected`, {}, true);
    case 'ISSUE_INVOICE':
      return post(`/orders/${enc(order.orderNumber)}/documents/invoice`, {}, true);
    case 'RAISE_RETURN':
      return post(
        `/orders/${enc(order.orderNumber)}/returns`,
        {
          reason: 'DEFECTIVE',
          items: [{ orderItemId: order.itemId, qty: 1 }],
          ...(outsideWindow ? { outsideWindow: true } : {}),
        },
        true,
      );
  }
}

async function orderActions(order: OrderFixture) {
  const detail = await get(`/orders/${order.orderId}`);
  expect(detail.status, JSON.stringify(detail.body)).toBe(200);
  return {
    status: detail.body.data.status as OrderStatus,
    actions: detail.body.data.allowedActions as OrderAllowedAction[],
  };
}

describe('an order lists exactly the actions its routes accept (D10)', () => {
  for (const [name, build] of ORDER_SCENARIOS) {
    it(
      `in ${name}`,
      async () => {
        const base = await build();
        const { status, actions } = await orderActions(base);
        expect(Array.isArray(actions), 'allowedActions is a list').toBe(true);
        seen.order.statuses.add(status);
        const listed = new Map(actions.map((entry) => [entry.action, entry]));

        for (const action of ORDER_ACTIONS) {
          const entry = listed.get(action);
          if (action === 'CHANGE_STATUS') {
            const offered = entry?.toStatuses ?? [];
            if (entry)
              expect(offered.length, 'CHANGE_STATUS names its statuses').toBeGreaterThan(0);
            for (const to of offered) {
              seen.order.listed.add(action);
              expectOk(await attemptOrder(await build(), action, to), `${name}: ${action} ${to}`);
            }
            for (const to of ORDER_STATUSES.filter((s) => s !== status && !offered.includes(s))) {
              seen.order.refused.add(action);
              expectRefused(await attemptOrder(base, action, to), `${name}: ${action} ${to}`);
            }
          } else if (entry) {
            seen.order.listed.add(action);
            expectOk(
              await attemptOrder(await build(), action, undefined, entry.outsideWindow === true),
              `${name}: ${action}`,
            );
            if (entry.outsideWindow) {
              // A-047 - offered only as a late return: the plain raise is refused.
              expectRefused(await attemptOrder(base, action), `${name}: ${action} in time`);
            }
          } else {
            seen.order.refused.add(action);
            expectRefused(await attemptOrder(base, action), `${name}: ${action}`);
          }
        }

        // Every refusal left the order where it was.
        expect((await orderActions(base)).status).toBe(status);
      },
      WALK_TIMEOUT_MS,
    );
  }
});

/* --------------------------------------------------------------- shipments */

/** Each scenario's parcels are units of its own paid order, one unit per hand-arranged parcel. */
const SHIPMENT_PATHS: Record<ShipmentStatus, ShipmentStatus[] | 'CANCEL'> = {
  DRAFT: [],
  READY: ['READY'],
  AWB_ASSIGNED: ['AWB_ASSIGNED'],
  PICKUP_SCHEDULED: ['AWB_ASSIGNED', 'PICKUP_SCHEDULED'],
  PICKED_UP: ['AWB_ASSIGNED', 'PICKED_UP'],
  IN_TRANSIT: ['AWB_ASSIGNED', 'PICKED_UP', 'IN_TRANSIT'],
  OUT_FOR_DELIVERY: ['AWB_ASSIGNED', 'PICKED_UP', 'OUT_FOR_DELIVERY'],
  UNDELIVERED: ['AWB_ASSIGNED', 'PICKED_UP', 'OUT_FOR_DELIVERY', 'UNDELIVERED'],
  DELIVERED: ['AWB_ASSIGNED', 'PICKED_UP', 'OUT_FOR_DELIVERY', 'DELIVERED'],
  RTO_INITIATED: ['AWB_ASSIGNED', 'PICKED_UP', 'IN_TRANSIT', 'RTO_INITIATED'],
  RTO_DELIVERED: ['AWB_ASSIGNED', 'PICKED_UP', 'IN_TRANSIT', 'RTO_INITIATED', 'RTO_DELIVERED'],
  CANCELLATION_REQUESTED: ['AWB_ASSIGNED', 'PICKED_UP', 'CANCELLATION_REQUESTED'],
  CANCELLED: 'CANCEL',
  LOST: ['AWB_ASSIGNED', 'PICKED_UP', 'LOST'],
};

async function parcelIn(parcelOrder: OrderFixture, status: ShipmentStatus): Promise<string> {
  const created = await post(
    `/orders/${enc(parcelOrder.orderNumber)}/shipments`,
    { manual: true, items: [{ orderItemId: parcelOrder.itemId, qty: 1 }] },
    true,
  );
  expectOk(created, `parcel for ${status}`);
  const shipmentNumber = created.body.data.shipmentNumber as string;
  const path = SHIPMENT_PATHS[status];

  if (path === 'CANCEL') {
    expectOk(
      await post(`/shipments/${enc(shipmentNumber)}/cancel`, { reason: 'Packed by mistake' }),
      'cancel',
    );
    return shipmentNumber;
  }
  for (const step of path) {
    // A-041 - a docket and a pickup day are set only by their own routes.
    const response =
      step === 'AWB_ASSIGNED'
        ? await post(`/shipments/${enc(shipmentNumber)}/awb`, {
            manualAwb: `D10S-${randomUUID().slice(0, 8)}`,
            manualCourierName: 'Own truck',
          })
        : step === 'PICKUP_SCHEDULED'
          ? await post(`/shipments/${enc(shipmentNumber)}/pickup`, {})
          : await post(`/shipments/${enc(shipmentNumber)}/status`, {
              status: step,
              isCustomerVisible: true,
            });
    expectOk(response, `${status} via ${step}`);
  }
  return shipmentNumber;
}

function attemptShipment(shipmentNumber: string, action: ShipmentAction, to?: ShipmentStatus) {
  switch (action) {
    case 'CHANGE_STATUS':
      return post(`/shipments/${enc(shipmentNumber)}/status`, {
        status: to,
        isCustomerVisible: true,
      });
    case 'ASSIGN_AWB':
      return post(`/shipments/${enc(shipmentNumber)}/awb`, {
        manualAwb: `D10N-${randomUUID().slice(0, 8)}`,
        manualCourierName: 'Own truck',
      });
    case 'SCHEDULE_PICKUP':
      // A booking needs its day: the same booking again is the courier call already journalled.
      return post(`/shipments/${enc(shipmentNumber)}/pickup`, {
        pickupDate: istDateString(new Date(Date.now() + 2 * 86_400_000)),
      });
    case 'CANCEL':
      return post(`/shipments/${enc(shipmentNumber)}/cancel`, { reason: 'Customer asked to stop' });
  }
}

async function shipmentActions(shipmentNumber: string) {
  const detail = await get(`/shipments/${enc(shipmentNumber)}`);
  expect(detail.status, JSON.stringify(detail.body)).toBe(200);
  return {
    status: detail.body.data.status as ShipmentStatus,
    events: (detail.body.data.events as unknown[]).length,
    actions: detail.body.data.allowedActions as ShipmentAllowedAction[],
  };
}

describe('a parcel lists exactly the actions its routes accept (D10)', () => {
  for (const status of SHIPMENT_STATUSES) {
    it(
      `in ${status}`,
      async () => {
        const order = await placeAndPayOrder({ qty: 12, slug: SLUG });
        const units: OrderFixture = {
          orderId: order.orderId,
          orderNumber: order.orderNumber,
          itemId: order.itemId,
        };
        const base = await parcelIn(units, status);
        const before = await shipmentActions(base);
        expect(before.status).toBe(status);
        seen.shipment.statuses.add(status);
        const listed = new Map(before.actions.map((entry) => [entry.action, entry]));

        for (const action of SHIPMENT_ACTIONS) {
          const entry = listed.get(action);
          if (action === 'CHANGE_STATUS') {
            const offered = entry?.toStatuses ?? [];
            for (const to of offered) {
              seen.shipment.listed.add(action);
              expectOk(
                await attemptShipment(await parcelIn(units, status), action, to),
                `${status}: ${action} ${to}`,
              );
            }
            for (const to of SHIPMENT_STATUSES.filter(
              (s) => s !== status && !offered.includes(s),
            )) {
              seen.shipment.refused.add(action);
              expectRefused(await attemptShipment(base, action, to), `${status}: ${action} ${to}`);
            }
          } else if (entry) {
            seen.shipment.listed.add(action);
            expectOk(
              await attemptShipment(await parcelIn(units, status), action),
              `${status}: ${action}`,
            );
          } else if (action === 'CANCEL' && status === 'CANCELLED') {
            // Cancelling a cancelled parcel again is the same answer, and changes nothing.
            expectOk(await attemptShipment(base, action), 'a second cancel');
          } else {
            seen.shipment.refused.add(action);
            expectRefused(await attemptShipment(base, action), `${status}: ${action}`);
          }
        }

        const after = await shipmentActions(base);
        expect(after.status).toBe(status);
        expect(after.events, 'a refusal writes nothing on the timeline').toBe(before.events);
      },
      WALK_TIMEOUT_MS,
    );
  }
});

/* ----------------------------------------------------------------- returns */

let returnOrder: OrderFixture;

type ReturnStep =
  'APPROVE' | 'REJECT' | 'RECEIVE' | 'INSPECT' | 'COMPLETE' | 'CANCEL' | 'CLAIM' | 'STALE';

const RETURN_PATHS: [string, ReturnStep[]][] = [
  ['REQUESTED', []],
  ['APPROVED', ['APPROVE']],
  ['REJECTED', ['REJECT']],
  ['CANCELLED', ['APPROVE', 'CANCEL']],
  ['RECEIVED', ['APPROVE', 'RECEIVE']],
  ['INSPECTED', ['APPROVE', 'RECEIVE', 'INSPECT']],
  ['COMPLETING (in progress)', ['APPROVE', 'RECEIVE', 'INSPECT', 'CLAIM']],
  ['COMPLETING (left by a request that died)', ['APPROVE', 'RECEIVE', 'INSPECT', 'CLAIM', 'STALE']],
  ['COMPLETED', ['APPROVE', 'RECEIVE', 'INSPECT', 'COMPLETE']],
];

function attemptReturn(returnNumber: string, action: ReturnAction, returnItemId: string) {
  const path = `/returns/${enc(returnNumber)}`;
  switch (action) {
    case 'APPROVE':
      return post(`${path}/approve`, {});
    case 'REJECT':
      return post(`${path}/reject`, { reason: 'Not eligible for a return' });
    case 'RECEIVE':
      return post(`${path}/receive`, {});
    case 'INSPECT':
      return post(`${path}/inspect`, {
        items: [{ returnItemId, qtyReceived: 1, condition: 'RESELLABLE', restock: false }],
      });
    case 'COMPLETE':
      return post(`${path}/complete`, {});
    case 'UPDATE_PICKUP':
      return post(`${path}/pickup`, { pickupBy: 'Our van', pickupAt: '2026-12-12' });
    case 'CANCEL':
      return post(`${path}/cancel`, { note: 'The customer keeps it' });
  }
}

async function returnIn(steps: ReturnStep[]): Promise<{ returnNumber: string; itemId: string }> {
  const created = await returnService.create(
    returnOrder.orderNumber,
    {
      reason: 'DEFECTIVE',
      resolution: 'REFUND',
      isExchange: false,
      items: [{ orderItemId: returnOrder.itemId, qty: 1 }],
    },
    ADMIN_ACTOR,
  );
  const itemId = created.items[0]!.id;

  for (const step of steps) {
    if (step === 'CLAIM') {
      expect(await returnRepository.claimCompletion(created.id, new Date(0))).toBe(true);
    } else if (step === 'STALE') {
      await prisma.returnRequest.update({
        where: { id: created.id },
        data: { updatedAt: new Date(Date.now() - 10 * 60_000) },
      });
    } else {
      expectOk(await attemptReturn(created.returnNumber, step, itemId), step);
    }
  }
  return { returnNumber: created.returnNumber, itemId };
}

async function returnActions(returnNumber: string) {
  const detail = await get(`/returns/${enc(returnNumber)}`);
  expect(detail.status, JSON.stringify(detail.body)).toBe(200);
  return {
    status: detail.body.data.status as string,
    actions: detail.body.data.allowedActions as ReturnAllowedAction[],
  };
}

describe('a return lists exactly the actions its routes accept (D10)', () => {
  beforeAll(async () => {
    const order = await placeAndPayOrder({ qty: 20, slug: SLUG });
    returnOrder = await shipThrough(
      { orderId: order.orderId, orderNumber: order.orderNumber, itemId: order.itemId },
      ['PICKED_UP', 'OUT_FOR_DELIVERY', 'DELIVERED'],
    );
  });

  for (const [name, steps] of RETURN_PATHS) {
    it(
      `in ${name}`,
      async () => {
        const base = await returnIn(steps);
        const { status, actions } = await returnActions(base.returnNumber);
        seen.return.statuses.add(status);
        const listed = new Set(actions.map((entry) => entry.action));

        for (const action of RETURN_ACTIONS) {
          if (listed.has(action)) {
            seen.return.listed.add(action);
            const fresh = await returnIn(steps);
            expectOk(
              await attemptReturn(fresh.returnNumber, action, fresh.itemId),
              `${name}: ${action}`,
            );
          } else {
            seen.return.refused.add(action);
            expectRefused(
              await attemptReturn(base.returnNumber, action, base.itemId),
              `${name}: ${action}`,
            );
          }
        }

        expect((await returnActions(base.returnNumber)).status).toBe(status);
      },
      WALK_TIMEOUT_MS,
    );
  }
});

/* ----------------------------------------------------------------- refunds */

/**
 * A-210 - one paid order nothing has shipped from: every refund of the walk takes one of its
 * units (off the shipping, A-078), so the refunds still live never run out of room.
 */
let refundOrder: OrderFixture;

type RefundStep =
  'APPROVE' | 'EXECUTE' | 'CLAIM' | 'AT_RAZORPAY' | 'UNVERIFIED' | 'FAIL' | 'REJECT' | 'CANCEL';

const REFUND_PATHS: [string, RefundStep[]][] = [
  ['REQUESTED', []],
  ['APPROVED', ['APPROVE']],
  ['PROCESSING (being executed)', ['APPROVE', 'CLAIM']],
  ['PROCESSING (pending at Razorpay)', ['APPROVE', 'AT_RAZORPAY']],
  ['PENDING_VERIFICATION', ['APPROVE', 'UNVERIFIED']],
  ['PROCESSED', ['APPROVE', 'EXECUTE']],
  ['FAILED', ['APPROVE', 'FAIL']],
  // No route rejects or cancels a refund yet: the repository's own predicated move.
  ['REJECTED', ['REJECT']],
  ['CANCELLED', ['CANCEL']],
];

function attemptRefund(id: string, action: RefundAction) {
  return action === 'APPROVE'
    ? post(`/refunds/${id}/approve`, {})
    : post(`/refunds/${id}/execute`, {});
}

/** Executes the refund with Razorpay answering as `scenario` says, which fails it. */
async function executeFailing(
  id: string,
  scenario: 'refund-failure' | 'refund-timeout',
  code: string,
): Promise<void> {
  mock.setScenario(scenario);
  try {
    await expect(refundService.execute(id)).rejects.toMatchObject({ code });
  } finally {
    mock.setScenario('success');
  }
}

async function refundIn(steps: RefundStep[]): Promise<string> {
  const raised = await post(`/orders/${enc(refundOrder.orderNumber)}/refunds`, {
    lines: [{ orderItemId: refundOrder.itemId, qty: 1 }],
    reason: 'CUSTOMER_REQUEST',
  });
  expectOk(raised, 'raise a refund');
  const id = raised.body.data.id as string;

  for (const step of steps) {
    if (step === 'APPROVE' || step === 'EXECUTE') {
      expectOk(await attemptRefund(id, step), step);
    } else if (step === 'CLAIM') {
      expect(await refundRepository.claimForExecution(id, 'APPROVED')).toBe(true);
    } else if (step === 'AT_RAZORPAY') {
      // Razorpay answered `pending` (A-013): its id is kept and no lock is held.
      expect(await refundRepository.claimForExecution(id, 'APPROVED')).toBe(true);
      await refundRepository.update(id, {
        providerRefundId: `rfnd_pending_${randomUUID().slice(0, 12)}`,
        executionLockedAt: null,
      });
    } else if (step === 'UNVERIFIED') {
      await executeFailing(id, 'refund-timeout', 'REFUND_PENDING_VERIFICATION');
    } else if (step === 'FAIL') {
      await executeFailing(id, 'refund-failure', 'REFUND_PROVIDER_FAILED');
    } else {
      expect(await refundRepository.advance(id, step === 'REJECT' ? 'REJECTED' : 'CANCELLED')).toBe(
        true,
      );
    }
  }
  return id;
}

/** The refund as the admin's order detail lists it. */
async function refundActions(id: string) {
  const detail = await get(`/orders/${refundOrder.orderId}`);
  expect(detail.status, JSON.stringify(detail.body)).toBe(200);
  const refund = (detail.body.data.refunds as RefundDto[]).find((row) => row.id === id);
  expect(refund, 'the order detail lists the refund').toBeDefined();
  return { status: refund!.status, actions: refund!.allowedActions as RefundAllowedAction[] };
}

/** Approving an approved refund, or executing one Razorpay processed, answers it as it is. */
function answeredAsItIs(status: string, action: RefundAction): boolean {
  return (
    (status === 'APPROVED' && action === 'APPROVE') ||
    (status === 'PROCESSED' && action === 'EXECUTE')
  );
}

/** A-148 (Phase 8): a refund held for verification is still refused with 403. */
function expectRefundRefused(response: request.Response, what: string): void {
  if (response.status === 403) {
    expect(response.body.error?.code, what).toBe('REFUND_AWAITING_VERIFICATION');
    return;
  }
  expectRefused(response, what);
}

describe('a refund lists exactly the actions its routes accept (A-210)', () => {
  beforeAll(async () => {
    const order = await placeAndPayOrder({ qty: 20, slug: SLUG });
    refundOrder = { orderId: order.orderId, orderNumber: order.orderNumber, itemId: order.itemId };
  });

  for (const [name, steps] of REFUND_PATHS) {
    it(
      `in ${name}`,
      async () => {
        const base = await refundIn(steps);
        const before = await refundActions(base);
        expect(Array.isArray(before.actions), 'allowedActions is a list').toBe(true);
        seen.refund.statuses.add(before.status);

        // The attention queue says the same of a refund it lists (held, failed, stuck).
        const queue = await get('/payments/attention');
        expect(queue.status, JSON.stringify(queue.body)).toBe(200);
        const queued = (queue.body.data.refunds as PaymentAttentionRefundDto[]).find(
          (row) => row.id === base,
        );
        if (queued) {
          seen.refund.queued.add(before.status);
          expect(queued.allowedActions, 'the attention queue agrees').toEqual(before.actions);
        }

        const listed = new Set(before.actions.map((entry) => entry.action));
        for (const action of REFUND_ACTIONS) {
          if (listed.has(action)) {
            seen.refund.listed.add(action);
            const fresh = await refundIn(steps);
            const answer = await attemptRefund(fresh, action);
            expectOk(answer, `${name}: ${action}`);
            // The answer says what can be done next, as the order detail then does.
            expect(answer.body.data.allowedActions).toEqual((await refundActions(fresh)).actions);
          } else if (answeredAsItIs(before.status, action)) {
            expectOk(await attemptRefund(base, action), `${name}: ${action} again`);
          } else {
            seen.refund.refused.add(action);
            expectRefundRefused(await attemptRefund(base, action), `${name}: ${action}`);
          }
        }

        expect((await refundActions(base)).status).toBe(before.status);
      },
      WALK_TIMEOUT_MS,
    );
  }
});

/* ---------------------------------------------------------------------- NDR */

type NdrStep =
  'REATTEMPT' | 'RETURN' | 'OUT_FOR_DELIVERY' | 'DELIVERED' | 'RTO_DELIVERED' | 'COURIER_RTO';

const NDR_PATHS: [string, NdrStep[]][] = [
  ['OPEN', []],
  ['ACTION_REQUESTED', ['REATTEMPT']],
  ['ACTION_REQUESTED (out for delivery again)', ['REATTEMPT', 'OUT_FOR_DELIVERY']],
  // A courier that reports the return before our parcel moves: the repository's own write.
  ['RTO (reported, the parcel still undelivered)', ['COURIER_RTO']],
  ['RTO (sent back)', ['RETURN']],
  ['RESOLVED', ['OUT_FOR_DELIVERY', 'DELIVERED']],
  ['CLOSED', ['RETURN', 'RTO_DELIVERED']],
];

function attemptNdr(id: string, action: NdrAction) {
  return post(`/ndr/${id}/action`, { action });
}

/** A one-unit parcel of `order` whose delivery failed, moved on by `steps`: its NDR's id. */
async function ndrIn(order: OrderFixture, steps: NdrStep[]): Promise<string> {
  const shipmentNumber = await parcelIn(order, 'UNDELIVERED');
  const { id } = await prisma.ndrRecord.findFirstOrThrow({
    where: { shipment: { shipmentNumber } },
    select: { id: true },
  });

  for (const step of steps) {
    if (step === 'REATTEMPT' || step === 'RETURN') {
      expectOk(await attemptNdr(id, step), step);
    } else if (step === 'COURIER_RTO') {
      await ndrRepository.update(id, { status: 'RTO' });
    } else {
      expectOk(
        await post(`/shipments/${enc(shipmentNumber)}/status`, {
          status: step,
          isCustomerVisible: true,
        }),
        `parcel ${step}`,
      );
    }
  }
  return id;
}

/** The NDR as the admin's queue lists it. */
async function ndrActions(id: string) {
  const queue = await get('/ndr?limit=100');
  expect(queue.status, JSON.stringify(queue.body)).toBe(200);
  const record = (queue.body.data as NdrRecordDto[]).find((row) => row.id === id);
  expect(record, 'the queue lists the NDR').toBeDefined();
  return { status: record!.status, actions: record!.allowedActions as NdrAllowedAction[] };
}

describe('a failed delivery lists exactly the decisions its route accepts (A-210)', () => {
  for (const [name, steps] of NDR_PATHS) {
    it(
      `in ${name}`,
      async () => {
        const placed = await placeAndPayOrder({ qty: 6, slug: SLUG });
        const order: OrderFixture = {
          orderId: placed.orderId,
          orderNumber: placed.orderNumber,
          itemId: placed.itemId,
        };
        const base = await ndrIn(order, steps);
        const before = await ndrActions(base);
        expect(Array.isArray(before.actions), 'allowedActions is a list').toBe(true);
        seen.ndr.statuses.add(before.status);
        const listed = new Set(before.actions.map((entry) => entry.action));

        for (const action of NDR_ACTIONS) {
          if (listed.has(action)) {
            seen.ndr.listed.add(action);
            const fresh = await ndrIn(order, steps);
            const answer = await attemptNdr(fresh, action);
            expectOk(answer, `${name}: ${action}`);
            // The decision's answer says what can be decided next, as the queue then does.
            expect(answer.body.data.allowedActions).toEqual((await ndrActions(fresh)).actions);
          } else {
            seen.ndr.refused.add(action);
            expectRefused(await attemptNdr(base, action), `${name}: ${action}`);
          }
        }

        expect((await ndrActions(base)).status).toBe(before.status);
      },
      WALK_TIMEOUT_MS,
    );
  }
});

/* ---------------------------------------------------------------------- G1 */

describe('the walk covered the tables (G1)', () => {
  it('offered and refused every action, in every status it reached', () => {
    expect([...seen.order.listed].sort()).toEqual([...ORDER_ACTIONS].sort());
    expect([...seen.order.refused].sort()).toEqual([...ORDER_ACTIONS].sort());
    expect(seen.order.statuses.size).toBeGreaterThanOrEqual(11);

    expect([...seen.shipment.listed].sort()).toEqual([...SHIPMENT_ACTIONS].sort());
    expect([...seen.shipment.refused].sort()).toEqual([...SHIPMENT_ACTIONS].sort());
    expect([...seen.shipment.statuses].sort()).toEqual([...SHIPMENT_STATUSES].sort());

    expect([...seen.return.listed].sort()).toEqual([...RETURN_ACTIONS].sort());
    expect([...seen.return.refused].sort()).toEqual([...RETURN_ACTIONS].sort());
    expect(seen.return.statuses.size).toBeGreaterThanOrEqual(6);
  });

  it('offered and refused every refund and NDR action, in every status (A-210)', () => {
    expect([...seen.refund.listed].sort()).toEqual([...REFUND_ACTIONS].sort());
    expect([...seen.refund.refused].sort()).toEqual([...REFUND_ACTIONS].sort());
    expect([...seen.refund.statuses].sort()).toEqual([...REFUND_STATUSES].sort());
    expect([...seen.refund.queued].sort()).toEqual(['FAILED', 'PENDING_VERIFICATION']);

    expect([...seen.ndr.listed].sort()).toEqual([...NDR_ACTIONS].sort());
    expect([...seen.ndr.refused].sort()).toEqual([...NDR_ACTIONS].sort());
    expect([...seen.ndr.statuses].sort()).toEqual([...NDR_STATUSES].sort());
  });
});
