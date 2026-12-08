import { createHash, randomUUID } from 'node:crypto';

import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { payment as paymentDriver } from '../src/container';
import type { MockPaymentDriver } from '../src/drivers/payment';
import { passwordService } from '../src/modules/auth/password.service';
import { documentRepository, orderNoteRepository } from '../src/repositories/document.repository';

import { placeAndPayOrder, type PaidOrderFixture } from './helpers/paidOrder';
import { setStockForProduct } from './helpers/stock';

/**
 * The order paperwork no route reads yet: a document fetched by id, the stored-key inventory the
 * `documents:privatise` audit walks, documents attached to a shipment, and order notes split into
 * what staff and what the customer may read.
 *
 * Invoices are issued over the admin HTTP API exactly as the admin panel issues them; the records
 * that have no writer yet (shipment labels, order notes) are created through their repository.
 */

const app = createApp();
const ADMIN_API = '/api/v1/admin';
const payments = paymentDriver as MockPaymentDriver;
const SLUG = 'ashoka-nesting-table-set';
const TEST_PASSWORD = 'Rosewood-Teak-2026';

interface Session {
  header: string;
  csrf: string;
}

interface DocumentDto {
  id: string;
  type: string;
  documentNumber: string;
  checksum: string;
}

let admin: Session;

function cookiesOf(response: request.Response): string[] {
  const raw = response.headers['set-cookie'];
  return Array.isArray(raw) ? raw : raw ? [raw] : [];
}

async function signIn(email: string): Promise<Session> {
  const role = await prisma.role.findUniqueOrThrow({ where: { code: 'SUPER_ADMIN' } });
  const user = await prisma.adminUser.upsert({
    where: { email },
    update: { status: 'ACTIVE', failedLoginCount: 0, lockedUntil: null, deletedAt: null },
    create: {
      email,
      name: 'Accounts desk',
      passwordHash: await passwordService.hash(TEST_PASSWORD),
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
    .send({ email, password: TEST_PASSWORD });
  expect(login.status, JSON.stringify(login.body)).toBe(200);

  const jar = cookiesOf(login);
  return {
    header: jar.map((cookie) => cookie.split(';')[0]).join('; '),
    csrf:
      jar
        .find((cookie) => cookie.startsWith('cw_adm_csrf='))
        ?.split(';')[0]
        ?.split('=')[1] ?? '',
  };
}

const enc = (value: string): string => encodeURIComponent(value);

const tag = (): string => Math.random().toString(36).slice(2, 8);

/** A-042: drafting a parcel needs an Idempotency-Key; every call here is a fresh click. */
const DRAFT_ROUTE = /^\/orders\/[^/]+\/shipments$/;

function post(path: string, body: Record<string, unknown> = {}) {
  const req = request(app)
    .post(`${ADMIN_API}${path}`)
    .set('Cookie', admin.header)
    .set('X-CSRF-Token', admin.csrf);
  return (DRAFT_ROUTE.test(path) ? req.set('Idempotency-Key', randomUUID()) : req).send(body);
}

async function issueInvoice(order: PaidOrderFixture): Promise<DocumentDto> {
  const response = await post(`/orders/${enc(order.orderNumber)}/documents/invoice`);
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  expect(response.body.success).toBe(true);
  return response.body.data as DocumentDto;
}

async function manualShipment(order: PaidOrderFixture, qty: number): Promise<string> {
  const response = await post(`/orders/${enc(order.orderNumber)}/shipments`, {
    manual: true,
    items: [{ orderItemId: order.itemId, qty }],
  });
  expect(response.status, JSON.stringify(response.body)).toBe(201);

  const shipment = await prisma.shipment.findUniqueOrThrow({
    where: { shipmentNumber: response.body.data.shipmentNumber as string },
  });
  return shipment.id;
}

beforeAll(async () => {
  payments.setScenario('success');
  admin = await signIn('accounts.desk@clearwood.local');
  await setStockForProduct(SLUG, 300);
});

describe('issued documents', () => {
  it('reads an issued invoice back by id, and lists its key among every stored document, oldest first', async () => {
    const first = await placeAndPayOrder({ qty: 1, slug: SLUG });
    const second = await placeAndPayOrder({ qty: 1, slug: SLUG });

    const earlier = await issueInvoice(first);
    const later = await issueInvoice(second);

    const found = await documentRepository.findById(earlier.id);
    expect(found).toMatchObject({
      id: earlier.id,
      orderId: first.orderId,
      type: 'TAX_INVOICE',
      documentNumber: earlier.documentNumber,
      checksum: earlier.checksum,
    });
    expect(found!.storageKey.length).toBeGreaterThan(0);
    expect(await documentRepository.findById(`missing-${tag()}`)).toBeNull();

    const laterRow = await documentRepository.findById(later.id);
    const keys = await documentRepository.listStorageKeys();

    expect(keys).toContain(found!.storageKey);
    expect(keys).toContain(laterRow!.storageKey);
    expect(keys.indexOf(found!.storageKey)).toBeLessThan(keys.indexOf(laterRow!.storageKey));
    expect(keys).toHaveLength(await prisma.orderDocument.count());
  });

  it('finds the newest document of a type attached to a shipment, and nothing for another', async () => {
    const order = await placeAndPayOrder({ qty: 2, slug: SLUG });
    const labelled = await manualShipment(order, 1);
    const bare = await manualShipment(order, 1);

    const label = (issuedAt: Date, body: string) => {
      const checksum = createHash('sha256').update(body).digest('hex');
      return documentRepository.create({
        orderId: order.orderId,
        shipmentId: labelled,
        type: 'SHIPPING_LABEL',
        storageKey: `test/labels/${tag()}.pdf`,
        sizeBytes: body.length,
        checksum,
        issuedAt,
      });
    };

    const now = Date.now();
    await label(new Date(now - 60 * 60_000), '%PDF-1.4 first label');
    const reprinted = await label(new Date(now), '%PDF-1.4 reprinted label');

    const newest = await documentRepository.findForShipment(labelled, 'SHIPPING_LABEL');
    expect(newest?.id).toBe(reprinted.id);
    expect(newest?.shipmentId).toBe(labelled);

    expect(await documentRepository.findForShipment(labelled, 'MANIFEST')).toBeNull();
    expect(await documentRepository.findForShipment(bare, 'SHIPPING_LABEL')).toBeNull();
  });
});

describe('order notes', () => {
  it('keeps internal notes out of what the customer may read, newest first', async () => {
    const order = await placeAndPayOrder({ qty: 1, slug: SLUG });
    const run = tag();

    const internal = await orderNoteRepository.create({
      orderId: order.orderId,
      body: `Called the carrier about the crate ${run}`,
      isCustomerVisible: false,
      authorType: 'ADMIN',
      authorName: 'Accounts desk',
    });
    const shared = await orderNoteRepository.create({
      orderId: order.orderId,
      body: `Your table ships on Friday ${run}`,
      isCustomerVisible: true,
      authorType: 'ADMIN',
      authorName: 'Accounts desk',
      createdAt: new Date(internal.createdAt.getTime() + 1_000),
    });

    const staffView = await orderNoteRepository.listFor(order.orderId);
    expect(staffView.map((note) => note.id)).toEqual([shared.id, internal.id]);

    const customerView = await orderNoteRepository.listFor(order.orderId, true);
    expect(customerView.map((note) => note.id)).toEqual([shared.id]);

    const otherOrder = await placeAndPayOrder({ qty: 1, slug: SLUG });
    expect(await orderNoteRepository.listFor(otherOrder.orderId)).toEqual([]);
  });
});
