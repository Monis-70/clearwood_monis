import { randomUUID } from 'node:crypto';
import { promises as fs, readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { S3Client } from '@aws-sdk/client-s3';
import PDFDocument from 'pdfkit';
import request from 'supertest';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { OrderDocumentDto } from '@shared/types/fulfilment';

import { createApp } from '../src/app';
import { env, type Env } from '../src/config/env';
import { prisma } from '../src/config/prisma';
import { payment as paymentDriver, privateStorage, storage } from '../src/container';
import type { MockPaymentDriver } from '../src/drivers/payment';
import {
  createPrivateStorage,
  LocalStorageDriver,
  PrivateStorage,
  privateLocalDir,
  privateS3Prefix,
  type PrivateStorageDriver,
} from '../src/drivers/storage';
import { outbox } from '../src/events/outbox';
import { deliver } from '../src/events/outboxDelivery';
import { passwordService } from '../src/modules/auth/password.service';
import { amountInWords } from '../src/modules/documents/amountInWords';
import { privatiseDocuments } from '../src/modules/documents/documentStorage';
import { invoiceService } from '../src/modules/documents/invoice.service';
import {
  checksumOf,
  renderInvoicePdf,
  type InvoiceDocumentData,
} from '../src/modules/documents/pdf.renderer';
import { ledgerIntegrityService } from '../src/modules/orders/ledgerIntegrity.service';
import { orderService } from '../src/modules/orders/order.service';
import { refundService } from '../src/modules/payments/refund/refund.service';
import { orderRepository } from '../src/repositories/order.repository';
import {
  documentRepository,
  documentSequenceRepository,
} from '../src/repositories/document.repository';
import { resetClock, setClock } from '../src/utils/clock';

import { placeAndPayOrder, type PaidOrderFixture } from './helpers/paidOrder';
import { expectLedgerOk } from './helpers/ledger';
import { setStockForProduct } from './helpers/stock';

/** SHA-256 of nothing. Any checksum equal to this means the thing under test produced no bytes. */
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

/**
 * Slice B - GST tax invoices and credit notes.
 *
 * A tax invoice is a legal document, so the properties under test are legal ones: the numbering is
 * gapless, the figures equal the frozen order, it is issued exactly once, and the stored bytes are
 * provably the ones we produced.
 */

const app = createApp();
const API = '/api/v1';
const ADMIN_API = `${API}/admin`;
const mock = paymentDriver as MockPaymentDriver;
const SLUG = 'ashoka-nesting-table-set';
const TEST_PASSWORD = 'Rosewood-Teak-2026';

interface Session {
  header: string;
  csrf: string;
}

function cookiesOf(response: request.Response): string[] {
  const raw = response.headers['set-cookie'];
  return Array.isArray(raw) ? raw : raw ? [raw] : [];
}

function enc(value: string): string {
  return encodeURIComponent(value);
}

async function admin(email: string, roleCode: string): Promise<Session> {
  const role = await prisma.role.findUniqueOrThrow({ where: { code: roleCode } });

  const user = await prisma.adminUser.upsert({
    where: { email },
    update: { status: 'ACTIVE', failedLoginCount: 0, lockedUntil: null, deletedAt: null },
    create: {
      email,
      name: `Docs ${roleCode}`,
      passwordHash: await passwordService.hash(TEST_PASSWORD),
      status: 'ACTIVE',
    },
  });

  await prisma.adminUserRole.upsert({
    where: { adminUserId_roleId: { adminUserId: user.id, roleId: role.id } },
    update: {},
    create: { adminUserId: user.id, roleId: role.id },
  });

  const response = await request(app)
    .post(`${ADMIN_API}/auth/login`)
    .send({ email, password: TEST_PASSWORD });

  const jar = cookiesOf(response);
  return {
    header: jar.map((cookie) => cookie.split(';')[0]).join('; '),
    csrf:
      jar
        .find((cookie) => cookie.startsWith('cw_adm_csrf='))
        ?.split(';')[0]
        ?.split('=')[1] ?? '',
  };
}

function post(session: Session, path: string, body: Record<string, unknown> = {}) {
  return request(app)
    .post(`${ADMIN_API}${path}`)
    .set('Cookie', session.header)
    .set('X-CSRF-Token', session.csrf)
    .send(body);
}

function get(session: Session, path: string) {
  return request(app).get(`${ADMIN_API}${path}`).set('Cookie', session.header);
}

let superAdmin: Session;

async function invoicedOrder(
  qty = 2,
): Promise<{ order: PaidOrderFixture; documentNumber: string }> {
  const order = await placeAndPayOrder({ qty, slug: SLUG });

  const response = await post(superAdmin, `/orders/${enc(order.orderNumber)}/documents/invoice`);
  expect(response.status, JSON.stringify(response.body)).toBe(201);

  return { order, documentNumber: response.body.data.documentNumber as string };
}

/** Makes the demo shopper the owner of an order and signs them in: their session's cookie. */
async function ownerCookie(orderId: string): Promise<string> {
  const owner = await prisma.customer.findUniqueOrThrow({
    where: { email: 'aarav.mehta@example.com' },
  });
  await prisma.order.update({ where: { id: orderId }, data: { customerId: owner.id } });

  const login = await request(app)
    .post(`${API}/auth/login`)
    .send({ identifier: 'aarav.mehta@example.com', password: 'CustomerDemo@2026' });
  expect(login.status, JSON.stringify(login.body)).toBe(200);
  return cookiesOf(login)
    .map((entry) => entry.split(';')[0])
    .join('; ');
}

/** A processed refund of `qty` units of the order's line, so a credit note can follow it. */
async function processRefund(order: PaidOrderFixture, qty = 1) {
  const refund = await refundService.request(
    order.orderNumber,
    {
      lines: [{ orderItemId: order.itemId, qty }],
      reason: 'CUSTOMER_REQUEST',
      restock: false,
      reversalPolicy: 'PROPORTIONAL',
    },
    { actorType: 'ADMIN', actorId: null },
  );
  await refundService.approve(refund.id, { actorType: 'ADMIN' });
  await refundService.execute(refund.id);
  return refund;
}

beforeAll(async () => {
  mock.setScenario('success');
  mock.setReversesTransfersWithRefund(false);

  superAdmin = await admin('docs.super@clearwood.local', 'SUPER_ADMIN');
  await setStockForProduct(SLUG, 400);
});

/* -------------------------------------------------------- amount in words */

describe('amountInWords', () => {
  it('uses the Indian numbering system', () => {
    expect(amountInWords(120_000_000)).toBe('Rupees Twelve Lakh Only');
    expect(amountInWords(1_00_00_00_000)).toBe('Rupees One Crore Only');
    expect(amountInWords(123_456_789)).toBe(
      'Rupees Twelve Lakh Thirty Four Thousand Five Hundred and Sixty Seven and Paise Eighty Nine Only',
    );
  });

  it('handles the awkward small cases', () => {
    expect(amountInWords(0)).toBe('Rupees Zero Only');
    expect(amountInWords(100)).toBe('Rupees One Only');
    expect(amountInWords(1)).toBe('Rupees Zero and Paise One Only');
    expect(amountInWords(1_500)).toBe('Rupees Fifteen Only');
    // 110000 paise is exactly 1100 rupees, so there is no "and" clause.
    expect(amountInWords(110_000)).toBe('Rupees One Thousand One Hundred Only');
    // 111000 paise is 1110 rupees, which does take one.
    expect(amountInWords(111_000)).toBe('Rupees One Thousand One Hundred and Ten Only');
  });

  it('refuses fractional paise', () => {
    expect(() => amountInWords(10.5)).toThrow(/whole paise/);
  });
});

/* ---------------------------------------------------------- pdf renderer */

describe('the PDF renderer', () => {
  const sample: InvoiceDocumentData = {
    kind: 'TAX_INVOICE',
    documentNumber: 'INV/2026-27/000001',
    issuedAt: new Date('2026-09-20T10:00:00Z'),
    orderNumber: 'CW/2026-27/000001',
    orderPlacedAt: new Date('2026-09-19T10:00:00Z'),
    seller: { name: 'ClearWood', gstin: '27AABCC1234D1ZP', address: ['Panvel'], stateCode: 'MH' },
    billTo: { name: 'Aarav', address: ['Mumbai'], phone: '919810000001' },
    shipTo: null,
    placeOfSupply: 'Maharashtra (27)',
    isInterState: false,
    lines: [
      {
        description: 'Teak Sofa',
        hsnCode: '9401',
        qty: 1,
        unitPricePaise: 200_000,
        discountPaise: 0,
        taxablePaise: 169_492,
        taxRateBp: 1_800,
        cgstPaise: 15_254,
        sgstPaise: 15_254,
        igstPaise: 0,
        totalPaise: 200_000,
      },
    ],
    subtotalPaise: 169_492,
    discountPaise: 0,
    shippingPaise: 0,
    cgstPaise: 15_254,
    sgstPaise: 15_254,
    igstPaise: 0,
    roundingPaise: 0,
    totalPaise: 200_000,
    amountInWords: 'Rupees Two Thousand Only',
  };

  it('produces a real PDF', async () => {
    const rendered = await renderInvoicePdf(sample);

    expect(rendered.bytes.length).toBeGreaterThan(1_000);
    expect(rendered.bytes.subarray(0, 5).toString()).toBe('%PDF-');
    expect(rendered.checksum).toMatch(/^[0-9a-f]{64}$/);
    expect(rendered.checksum).not.toBe(EMPTY_SHA256);
  });

  it('is byte-deterministic across time', async () => {
    const first = await renderInvoicePdf(sample);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    const second = await renderInvoicePdf(sample);

    // G1: two EMPTY buffers are also byte-identical, and an earlier version of this renderer
    // produced exactly that while reporting itself deterministic. Prove there is something here
    // before proving it is stable.
    expect(first.bytes.length).toBeGreaterThan(1_000);
    expect(first.bytes.subarray(0, 5).toString()).toBe('%PDF-');
    expect(first.checksum).not.toBe(EMPTY_SHA256);

    // PDFKit stamps CreationDate from the clock unless pinned; this proves it is pinned.
    expect(second.checksum).toBe(first.checksum);
    expect(second.bytes.equals(first.bytes)).toBe(true);
  });

  it('changes when the data changes', async () => {
    const first = await renderInvoicePdf(sample);
    const second = await renderInvoicePdf({ ...sample, totalPaise: 200_001 });

    expect(second.checksum).not.toBe(first.checksum);
  });

  it('renders IGST for an inter-state supply', async () => {
    const rendered = await renderInvoicePdf({
      ...sample,
      isInterState: true,
      cgstPaise: 0,
      sgstPaise: 0,
      igstPaise: 30_508,
    });

    expect(rendered.bytes.length).toBeGreaterThan(1_000);
  });
});

/* -------------------------------------------------------------- numbering */

describe('document numbering', () => {
  it('is gapless under concurrency', async () => {
    const key = `test-invoice-${Date.now()}`;

    // Sequential: SQLite takes one writer, and the point is that no number repeats or is skipped.
    const numbers: number[] = [];
    for (let i = 0; i < 25; i += 1) {
      numbers.push(await documentSequenceRepository.next(key, 'INV'));
    }

    expect(new Set(numbers).size).toBe(25);
    expect(Math.min(...numbers)).toBe(1);
    expect(Math.max(...numbers)).toBe(25);

    // Gapless: sorted, it is exactly 1..25.
    expect([...numbers].sort((a, b) => a - b)).toEqual(
      Array.from({ length: 25 }, (_, index) => index + 1),
    );
  });

  it('uses the Indian financial year in the number', async () => {
    // A-079: a GST number is taken only inside the transaction that records its document.
    const allocate = (issuedAt: Date) =>
      prisma.$transaction((tx) => invoiceService.allocateNumber('TAX_INVOICE', issuedAt, tx));

    const number = await allocate(new Date('2026-04-01'));
    expect(number).toMatch(/^INV\/2026-27\/\d{6}$/);

    const march = await allocate(new Date('2026-03-31'));
    expect(march).toMatch(/^INV\/2025-26\/\d{6}$/);
  });
});

/* ------------------------------------------------------- issuing invoices */

describe('issuing a tax invoice', () => {
  it('issues once and returns the same document on a second call', async () => {
    const { order, documentNumber } = await invoicedOrder();

    const again = await post(superAdmin, `/orders/${enc(order.orderNumber)}/documents/invoice`);

    expect(again.status).toBe(201);
    expect(again.body.data.documentNumber).toBe(documentNumber);

    const count = await prisma.orderDocument.count({
      where: { orderId: order.orderId, type: 'TAX_INVOICE' },
    });
    expect(count).toBe(1);
  });

  it('states the order total exactly', async () => {
    const { order } = await invoicedOrder(3);

    const stored = await prisma.orderDocument.findFirstOrThrow({
      where: { orderId: order.orderId, type: 'TAX_INVOICE' },
    });
    const row = await orderRepository.findById(order.orderId);

    expect(stored.totalPaise).toBe(row!.grandTotalPaise);
    expect(stored.taxPaise).toBe(row!.cgstPaise + row!.sgstPaise + row!.igstPaise);
  });

  it('refuses to invoice an unconfirmed order', async () => {
    const order = await placeAndPayOrder({ qty: 1, slug: SLUG });
    await prisma.order.update({ where: { id: order.orderId }, data: { status: 'DRAFT' } });

    const response = await post(superAdmin, `/orders/${enc(order.orderNumber)}/documents/invoice`);

    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('INVOICE_NOT_ISSUABLE');
  });

  it('lists and downloads with a verified checksum', async () => {
    const { order, documentNumber } = await invoicedOrder();

    const list = await get(superAdmin, `/orders/${enc(order.orderNumber)}/documents`);
    expect(list.status).toBe(200);
    expect(list.body.data[0].documentNumber).toBe(documentNumber);

    const download = await get(superAdmin, `/documents/${enc(documentNumber)}/download`);

    expect(download.status).toBe(200);
    expect(download.headers['content-type']).toContain('application/pdf');
    expect(download.body.subarray(0, 5).toString()).toBe('%PDF-');
  });

  it('refuses to serve a document whose stored bytes were tampered with', async () => {
    const { documentNumber } = await invoicedOrder();

    // Corrupt the RECORDED checksum, which is the same as the bytes having been swapped.
    await prisma.orderDocument.update({
      where: { documentNumber },
      data: { checksum: 'deadbeef'.repeat(8) },
    });

    const response = await get(superAdmin, `/documents/${enc(documentNumber)}/download`);

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('DOCUMENT_CHECKSUM_MISMATCH');
  });
});

/* ------------------------- A-079: one tax invoice per order, and no gap in the series */

describe('one tax invoice per order, numbered without a gap (A-079)', () => {
  /** The running number at the end of a GST document number: `INV/2026-27/000042` -> 42. */
  const sequenceOf = (documentNumber: string | null): number => {
    expect(documentNumber).toMatch(/^[A-Z]+\/\d{4}-\d{2}\/\d{6,}$/);
    return Number(documentNumber!.split('/').pop());
  };

  /**
   * Makes the first `pairs` pairs of calls to `method` wait for each other, so two issues both
   * read before either writes, every time rather than when timing allows; later calls pass.
   */
  function readInPairs<T extends object>(target: T, method: keyof T & string, pairs: number) {
    const real = (target[method] as (...args: unknown[]) => Promise<unknown>).bind(target);
    let gated = pairs * 2;
    let waiting: (() => void) | null = null;
    vi.spyOn(target, method as never).mockImplementation((async (...args: unknown[]) => {
      const result = await real(...args);
      if (gated <= 0) return result;
      gated -= 1;
      if (waiting) {
        const release = waiting;
        waiting = null;
        release();
      } else {
        await new Promise<void>((resolve) => {
          waiting = resolve;
        });
      }
      return result;
    }) as never);
  }

  const invoiceEmails = (orderId: string) =>
    prisma.notificationLog.count({ where: { orderId, event: 'INVOICE_ISSUED' } });

  /** Runs `work` while private storage refuses every write, and lets its deliveries settle. */
  async function whileStorageIsDown<T>(work: () => Promise<T>): Promise<T> {
    const put = vi.spyOn(privateStorage, 'put').mockRejectedValue(new Error('storage offline'));
    try {
      const result = await work();
      await outbox.settled();
      return result;
    } finally {
      put.mockRestore();
    }
  }

  /** Issues the order's invoice while private storage refuses every write. */
  const issueWhileStorageIsDown = (orderNumber: string) =>
    whileStorageIsDown(() => invoiceService.issueInvoice(orderNumber));

  /** Delivers outbox rows as the worker's drain does once their back-off has passed. */
  const drainLater = (ids: string[]) =>
    deliver({
      owner: 'a079-drain',
      ids,
      includeWorkerOnly: true,
      now: () => new Date(Date.now() + env.OUTBOX_RETRY_MAX_SECONDS * 1_000 + 1_000),
    });

  beforeEach(async () => {
    await outbox.settled();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('issues one tax invoice when two issues race for an order, emails it once, and both callers get it', async () => {
    const order = await placeAndPayOrder({ qty: 1, slug: SLUG });
    readInPairs(documentRepository, 'findForOrder', 1);

    const [first, second] = await Promise.all([
      invoiceService.issueInvoice(order.orderNumber),
      invoiceService.issueInvoice(order.orderNumber),
    ]);
    await outbox.settled();

    const rows = await prisma.orderDocument.findMany({
      where: { orderId: order.orderId, type: 'TAX_INVOICE' },
    });
    expect(rows).toHaveLength(1);
    sequenceOf(rows[0]!.documentNumber);
    expect([first.id, second.id]).toEqual([rows[0]!.id, rows[0]!.id]);
    expect(second.documentNumber).toBe(rows[0]!.documentNumber);
    expect(await invoiceEmails(order.orderId)).toBe(1);
  });

  it('keeps one tax invoice when two issues skip the order lock, and gives the loser its number back', async () => {
    const order = await placeAndPayOrder({ qty: 1, slug: SLUG });
    const next = await placeAndPayOrder({ qty: 1, slug: SLUG });
    // As an issue that takes no order lock: both read "no invoice" before either writes.
    vi.spyOn(orderRepository, 'lockForUpdate').mockResolvedValue(undefined);
    readInPairs(documentRepository, 'findForOrder', 2);

    const settled = await Promise.allSettled([
      invoiceService.issueInvoice(order.orderNumber),
      invoiceService.issueInvoice(order.orderNumber),
    ]);
    vi.restoreAllMocks();

    expect(settled.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled']);
    const [first, second] = settled.map(
      (result) => (result as PromiseFulfilledResult<{ id: string }>).value,
    );
    const rows = await prisma.orderDocument.findMany({
      where: { orderId: order.orderId, type: 'TAX_INVOICE' },
    });
    expect(rows).toHaveLength(1);
    expect([first!.id, second!.id]).toEqual([rows[0]!.id, rows[0]!.id]);

    // The loser's number went back with its insert: the series goes on from the winner's.
    const following = await invoiceService.issueInvoice(next.orderNumber);
    expect(sequenceOf(following.documentNumber)).toBe(sequenceOf(rows[0]!.documentNumber) + 1);
  });

  it('gives the number back when the transaction that took it rolls back', async () => {
    const before = await placeAndPayOrder({ qty: 1, slug: SLUG });
    const failing = await placeAndPayOrder({ qty: 1, slug: SLUG });
    const first = await invoiceService.issueInvoice(before.orderNumber);

    vi.spyOn(documentRepository, 'create').mockRejectedValueOnce(new Error('the insert failed'));
    await expect(invoiceService.issueInvoice(failing.orderNumber)).rejects.toThrow(
      'the insert failed',
    );
    expect(await prisma.orderDocument.count({ where: { orderId: failing.orderId } })).toBe(0);

    const retried = await invoiceService.issueInvoice(failing.orderNumber);
    expect(sequenceOf(retried.documentNumber)).toBe(sequenceOf(first.documentNumber) + 1);
  });

  it('keeps the number with its row when storing the PDF fails; the retry stores it, then emails it', async () => {
    const order = await placeAndPayOrder({ qty: 1, slug: SLUG });
    const next = await placeAndPayOrder({ qty: 1, slug: SLUG });

    const issued = await issueWhileStorageIsDown(order.orderNumber);

    const pending = await prisma.orderDocument.findUniqueOrThrow({ where: { id: issued.id } });
    expect(pending).toMatchObject({
      documentNumber: issued.documentNumber,
      type: 'TAX_INVOICE',
      checksum: null,
      sizeBytes: 0,
    });
    sequenceOf(pending.documentNumber);
    expect(pending.totalPaise).toBeGreaterThan(0);
    const render = await prisma.outboxEvent.findUniqueOrThrow({
      where: { dedupeKey: `document.render:${issued.id}` },
    });
    expect(render.status).toBe('PENDING');
    expect(render.lastError).toContain('storage offline');
    // The email says the invoice is ready: not before its PDF is.
    expect(await invoiceEmails(order.orderId)).toBe(0);

    // Due after its back-off: the worker's drain stores it.
    expect((await drainLater([render.id])).delivered).toBe(1);

    const stored = await prisma.orderDocument.findUniqueOrThrow({ where: { id: issued.id } });
    const bytes = await privateStorage.get(stored.storageKey);
    expect(bytes.subarray(0, 5).toString()).toBe('%PDF-');
    expect(stored.checksum).toBe(checksumOf(bytes));
    expect(stored.checksum).not.toBe(EMPTY_SHA256);
    expect(stored.sizeBytes).toBe(bytes.length);
    expect(stored.documentNumber).toBe(issued.documentNumber);

    const email = await prisma.outboxEvent.findUniqueOrThrow({
      where: { dedupeKey: `notify:INVOICE_ISSUED:${order.orderId}` },
    });
    expect((await drainLater([email.id])).delivered).toBe(1);
    expect(await invoiceEmails(order.orderId)).toBe(1);

    const following = await invoiceService.issueInvoice(next.orderNumber);
    expect(sequenceOf(following.documentNumber)).toBe(sequenceOf(issued.documentNumber) + 1);
  });

  it('answers the PDF of a document not stored yet, and records the checksum of what it served', async () => {
    const order = await placeAndPayOrder({ qty: 1, slug: SLUG });
    const issued = await issueWhileStorageIsDown(order.orderNumber);
    expect(
      (await prisma.orderDocument.findUniqueOrThrow({ where: { id: issued.id } })).checksum,
    ).toBeNull();

    const download = await get(superAdmin, `/documents/${enc(issued.documentNumber!)}/download`);

    expect(download.status).toBe(200);
    expect(download.headers['content-type']).toContain('application/pdf');
    const body = download.body as Buffer;
    expect(body.subarray(0, 5).toString()).toBe('%PDF-');
    const row = await prisma.orderDocument.findUniqueOrThrow({ where: { id: issued.id } });
    expect(row.checksum).toBe(checksumOf(body));
    expect(row.sizeBytes).toBe(body.length);
    expect(Buffer.compare(await privateStorage.get(row.storageKey), body)).toBe(0);
  });

  it('answers 503 with Retry-After for a document it cannot store yet, and changes nothing', async () => {
    const order = await placeAndPayOrder({ qty: 1, slug: SLUG });
    const issued = await issueWhileStorageIsDown(order.orderNumber);
    vi.spyOn(privateStorage, 'put').mockRejectedValue(new Error('storage offline'));

    const response = await get(superAdmin, `/documents/${enc(issued.documentNumber!)}/download`);

    expect(response.status).toBe(503);
    expect(response.headers['retry-after']).toMatch(/^[1-9]\d*$/);
    expect(response.body.error).toMatchObject({
      code: 'DOCUMENT_NOT_READY',
      details: { documentNumber: issued.documentNumber },
    });
    const row = await prisma.orderDocument.findUniqueOrThrow({ where: { id: issued.id } });
    expect(row).toMatchObject({ checksum: null, sizeBytes: 0 });
  });

  it('stores one PDF when renders race, byte for byte the file its frozen data renders', async () => {
    const order = await placeAndPayOrder({ qty: 1, slug: SLUG });
    const issued = await issueWhileStorageIsDown(order.orderNumber);

    const [one, two, download] = await Promise.all([
      invoiceService.ensureStored(issued.id),
      invoiceService.ensureStored(issued.id),
      get(superAdmin, `/documents/${enc(issued.documentNumber!)}/download`),
    ]);

    const row = await prisma.orderDocument.findUniqueOrThrow({ where: { id: issued.id } });
    const stored = await privateStorage.get(row.storageKey);
    expect(stored.subarray(0, 5).toString()).toBe('%PDF-');
    expect(row.checksum).toBe(checksumOf(stored));
    expect([one?.checksum, two?.checksum]).toEqual([row.checksum, row.checksum]);
    expect(download.status).toBe(200);
    expect(checksumOf(download.body as Buffer)).toBe(row.checksum);

    // The PDF is a function of the data frozen at the issue: a render a second later is the same.
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    const again = await renderInvoicePdf(invoiceService.frozenData(row)!);
    expect(again.checksum).toBe(row.checksum);
  });

  it('prints the seller of the issue, whatever the settings say when its PDF is stored', async () => {
    const order = await placeAndPayOrder({ qty: 1, slug: SLUG });
    const issued = await issueWhileStorageIsDown(order.orderNumber);
    const seller = await prisma.appSetting.findUniqueOrThrow({
      where: { key: 'seller.legal_name' },
    });
    // G1: a seller name the PDF can be seen to print.
    expect(seller.value.length).toBeGreaterThan(3);

    const written = vi.spyOn(PDFDocument.prototype, 'text');
    await prisma.appSetting.update({
      where: { key: 'seller.legal_name' },
      data: { value: 'Renamed Furniture LLP' },
    });
    try {
      await invoiceService.ensureStored(issued.id);
    } finally {
      await prisma.appSetting.update({
        where: { key: 'seller.legal_name' },
        data: { value: seller.value },
      });
    }

    const printed = written.mock.calls.map((call) => String(call[0]));
    expect(printed).toContain(seller.value);
    expect(printed).not.toContain('Renamed Furniture LLP');
    expect(
      (await prisma.orderDocument.findUniqueOrThrow({ where: { id: issued.id } })).checksum,
    ).toMatch(/^[0-9a-f]{64}$/);
  });

  /* ---- credit notes: the same allocate-and-insert transaction and render after the commit ---- */

  /** A processed refund of one unit of a fresh, invoiced order. */
  async function processedRefund() {
    const order = await placeAndPayOrder({ qty: 2, slug: SLUG });
    await invoiceService.issueInvoice(order.orderNumber);
    const refund = await refundService.request(
      order.orderNumber,
      {
        lines: [{ orderItemId: order.itemId, qty: 1 }],
        reason: 'CUSTOMER_REQUEST',
        restock: false,
        reversalPolicy: 'PROPORTIONAL',
      },
      { actorType: 'ADMIN', actorId: null },
    );
    await refundService.approve(refund.id, { actorType: 'ADMIN' });
    await refundService.execute(refund.id);
    // G1: a refund with money in it, so its credit note has figures to print.
    expect(refund.amountPaise).toBeGreaterThan(0);
    return { order, refund };
  }

  it('issues one credit note when two issues race for a refund, and gives no number away', async () => {
    const { order, refund } = await processedRefund();
    const { refund: nextRefund } = await processedRefund();
    await outbox.settled();
    // Both issues pass their existence check before either reaches the insert.
    readInPairs(orderRepository, 'findById', 1);

    const settled = await Promise.allSettled([
      invoiceService.issueCreditNote(refund.id),
      invoiceService.issueCreditNote(refund.id),
    ]);
    vi.restoreAllMocks();

    expect(settled.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled']);
    const notes = await prisma.orderDocument.findMany({
      where: { orderId: order.orderId, type: 'CREDIT_NOTE' },
    });
    expect(notes).toHaveLength(1);
    expect(
      settled.map((result) => (result as PromiseFulfilledResult<{ id: string }>).value.id),
    ).toEqual([notes[0]!.id, notes[0]!.id]);

    const following = await invoiceService.issueCreditNote(nextRefund.id);
    expect(sequenceOf(following.documentNumber)).toBe(sequenceOf(notes[0]!.documentNumber) + 1);
  });

  it('gives a credit note’s number back when the transaction that took it rolls back', async () => {
    const { refund: first } = await processedRefund();
    const { refund: failing } = await processedRefund();
    const issued = await invoiceService.issueCreditNote(first.id);

    vi.spyOn(documentRepository, 'create').mockRejectedValueOnce(new Error('the insert failed'));
    await expect(invoiceService.issueCreditNote(failing.id)).rejects.toThrow('the insert failed');
    expect(await prisma.orderDocument.count({ where: { refundId: failing.id } })).toBe(0);

    const retried = await invoiceService.issueCreditNote(failing.id);
    expect(sequenceOf(retried.documentNumber)).toBe(sequenceOf(issued.documentNumber) + 1);
  });

  it('keeps a credit note’s number with its row when storing fails, and its download stores it', async () => {
    const { refund } = await processedRefund();
    const note = await whileStorageIsDown(() => invoiceService.issueCreditNote(refund.id));

    const pending = await prisma.orderDocument.findUniqueOrThrow({ where: { id: note.id } });
    expect(pending).toMatchObject({
      type: 'CREDIT_NOTE',
      refundId: refund.id,
      taxInvoiceOrderId: null,
      checksum: null,
      sizeBytes: 0,
      totalPaise: refund.amountPaise,
    });
    sequenceOf(pending.documentNumber);
    const render = await prisma.outboxEvent.findUniqueOrThrow({
      where: { dedupeKey: `document.render:${note.id}` },
    });
    expect(render.status).toBe('PENDING');
    expect(render.lastError).toContain('storage offline');

    const download = await get(superAdmin, `/documents/${enc(note.documentNumber!)}/download`);

    expect(download.status).toBe(200);
    const row = await prisma.orderDocument.findUniqueOrThrow({ where: { id: note.id } });
    expect(row.checksum).toBe(checksumOf(download.body as Buffer));
    expect(invoiceService.frozenData(row)).toMatchObject({
      kind: 'CREDIT_NOTE',
      documentNumber: note.documentNumber,
      totalPaise: refund.amountPaise,
    });
  });

  /* ---- the issue's audit row is the issue's: written with the document, once ---- */

  it('records one CREATE audit row per issued document, in its issue: none for a replay or a lost race', async () => {
    const order = await placeAndPayOrder({ qty: 2, slug: SLUG });
    const invoicePath = `/orders/${enc(order.orderNumber)}/documents/invoice`;

    const raced = await Promise.all([post(superAdmin, invoicePath), post(superAdmin, invoicePath)]);
    const replayed = await post(superAdmin, invoicePath);
    expect([...raced, replayed].map((response) => response.status)).toEqual([201, 201, 201]);
    const invoiceId = raced[0]!.body.data.id as string;
    expect([raced[1]!.body.data.id, replayed.body.data.id]).toEqual([invoiceId, invoiceId]);

    const refund = await refundService.request(
      order.orderNumber,
      {
        lines: [{ orderItemId: order.itemId, qty: 1 }],
        reason: 'CUSTOMER_REQUEST',
        restock: false,
        reversalPolicy: 'PROPORTIONAL',
      },
      { actorType: 'ADMIN', actorId: null },
    );
    await refundService.approve(refund.id, { actorType: 'ADMIN' });
    await refundService.execute(refund.id);
    const notePath = `/refunds/${refund.id}/credit-note`;
    const notes = await Promise.all([post(superAdmin, notePath), post(superAdmin, notePath)]);
    expect(notes.map((response) => response.status)).toEqual([201, 201]);
    const noteId = notes[0]!.body.data.id as string;
    expect(notes[1]!.body.data.id).toBe(noteId);

    const admin = await prisma.adminUser.findUniqueOrThrow({
      where: { email: 'docs.super@clearwood.local' },
    });
    for (const [id, number] of [
      [invoiceId, raced[0]!.body.data.documentNumber],
      [noteId, notes[0]!.body.data.documentNumber],
    ] as const) {
      const audits = await prisma.auditLog.findMany({
        where: { entity: 'OrderDocument', entityId: id },
      });
      expect(audits, number).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        action: 'CREATE',
        severity: 'CRITICAL',
        actorId: admin.id,
      });
      expect(audits[0]!.meta).toContain(number);
    }
  });

  /* ---- npm run documents:backfill-invoice-keys: the invoices issued before A-079 ---- */

  it('keys the earliest tax invoice of each order issued before A-079, lists an order with two, and changes nothing the second time', async () => {
    const a = await placeAndPayOrder({ qty: 1, slug: SLUG });
    const b = await placeAndPayOrder({ qty: 1, slug: SLUG });
    const c = await placeAndPayOrder({ qty: 1, slug: SLUG });
    const orders = [a, b, c];
    const first = await invoiceService.issueInvoice(a.orderNumber);
    const second = await invoiceService.issueInvoice(b.orderNumber);
    const third = await invoiceService.issueInvoice(c.orderNumber);

    // As the previous release left them, keyless, and order C with a second invoice from a race.
    await prisma.orderDocument.updateMany({
      where: { id: { in: [first.id, second.id, third.id] } },
      data: { taxInvoiceOrderId: null },
    });
    const duplicate = await prisma.orderDocument.create({
      data: {
        orderId: c.orderId,
        type: 'TAX_INVOICE',
        documentNumber: `${third.documentNumber}-RACE`,
        storageKey: `${third.storageKey}.race`,
        checksum: 'ab'.repeat(32),
        totalPaise: third.totalPaise,
        taxPaise: third.taxPaise,
        issuedAt: new Date(third.issuedAt.getTime() + 1_000),
      },
    });

    const ours = new Set(orders.map((order) => order.orderNumber));
    const mine = <T extends { orderNumber: string }>(rows: T[]) =>
      rows.filter((row) => ours.has(row.orderNumber));
    const keys = async () =>
      new Map(
        (
          await prisma.orderDocument.findMany({
            where: { orderId: { in: orders.map((order) => order.orderId) } },
            orderBy: { id: 'asc' },
            select: { id: true, taxInvoiceOrderId: true },
          })
        ).map((row) => [row.id, row.taxInvoiceOrderId]),
      );
    const duplicates = [
      {
        orderNumber: c.orderNumber,
        documentNumbers: [third.documentNumber, duplicate.documentNumber],
      },
    ];

    const dry = await invoiceService.backfillInvoiceKeys({ apply: false });
    // G1: three orders to key and one listed twice, so "changes nothing" below has a subject.
    expect(mine(dry.keyed).map((row) => row.documentNumber)).toEqual(
      expect.arrayContaining([first.documentNumber, second.documentNumber, third.documentNumber]),
    );
    expect(mine(dry.keyed)).toHaveLength(3);
    expect(mine(dry.duplicates)).toEqual(duplicates);
    expect([...(await keys()).values()]).toEqual([null, null, null, null]);
    expect((await invoiceService.backfillInvoiceKeys({ apply: false, limit: 1 })).more).toBe(true);

    // One order a page, so the paging is walked too.
    const applied = await invoiceService.backfillInvoiceKeys({ apply: true, batch: 1 });
    expect(applied.failures).toEqual([]);
    expect(mine(applied.keyed)).toHaveLength(3);
    const keyed = await keys();
    expect(keyed.get(first.id)).toBe(a.orderId);
    expect(keyed.get(second.id)).toBe(b.orderId);
    // The earliest of the two keeps the key; the later one stays a listed duplicate.
    expect(keyed.get(third.id)).toBe(c.orderId);
    expect(keyed.get(duplicate.id)).toBeNull();

    const again = await invoiceService.backfillInvoiceKeys({ apply: true });
    expect(mine(again.keyed)).toEqual([]);
    expect(mine(again.duplicates)).toEqual(duplicates);
    expect(await keys()).toEqual(keyed);
  });

  /* ---- an order invoiced twice before A-079: its invoice is the keyed one, else the earliest ---- */

  describe('an order invoiced twice before A-079', () => {
    /**
     * An order as the previous release could leave it when two issues raced: its tax invoice
     * keyless, and a second one a second later (inserted as the backfill's test does) with a stored
     * PDF of its own, so serving either succeeds and the bytes show which one it was.
     */
    async function invoicedTwice() {
      const order = await placeAndPayOrder({ qty: 2, slug: SLUG });
      const first = await invoiceService.issueInvoice(order.orderNumber);
      await prisma.orderDocument.update({
        where: { id: first.id },
        data: { taxInvoiceOrderId: null },
      });

      const documentNumber = `${first.documentNumber}-RACE`;
      const pdf = await renderInvoicePdf({ ...invoiceService.frozenData(first)!, documentNumber });
      const later = await prisma.orderDocument.create({
        data: {
          orderId: order.orderId,
          type: 'TAX_INVOICE',
          documentNumber,
          storageKey: `${first.storageKey}.race`,
          checksum: pdf.checksum,
          sizeBytes: pdf.bytes.length,
          totalPaise: first.totalPaise,
          taxPaise: first.taxPaise,
          issuedAt: new Date(first.issuedAt.getTime() + 1_000),
        },
      });
      await privateStorage.put(later.storageKey, pdf.bytes, { contentType: 'application/pdf' });

      // G1: two stored invoices with different files, so an answer shows which one it was.
      expect(first.checksum).toMatch(/^[0-9a-f]{64}$/);
      expect(later.checksum).not.toBe(first.checksum);
      return { order, first, later };
    }

    /** Keys `document` as its order's tax invoice, as the backfill (or an issue) does. */
    async function keyOnly(document: { id: string; orderId: string }): Promise<void> {
      await prisma.orderDocument.updateMany({
        where: { taxInvoiceOrderId: document.orderId },
        data: { taxInvoiceOrderId: null },
      });
      await prisma.orderDocument.update({
        where: { id: document.id },
        data: { taxInvoiceOrderId: document.orderId },
      });
    }

    it('answers a replay of its issue with its earliest invoice until one is keyed, then with the keyed one', async () => {
      const { order, first, later } = await invoicedTwice();
      const replay = async () => {
        const issue = `/orders/${enc(order.orderNumber)}/documents/invoice`;
        const response = await post(superAdmin, issue);
        expect(response.status, JSON.stringify(response.body)).toBe(201);
        const again = await invoiceService.issueInvoice(order.orderNumber);
        return [response.body.data.documentNumber, again.documentNumber];
      };

      expect(await replay()).toEqual([first.documentNumber, first.documentNumber]);

      // `npm run documents:backfill-invoice-keys` keys the earliest: the answer stays.
      const run = await invoiceService.backfillInvoiceKeys({ apply: true });
      expect(run.keyed).toContainEqual({
        orderNumber: order.orderNumber,
        documentNumber: first.documentNumber,
      });
      expect(await replay()).toEqual([first.documentNumber, first.documentNumber]);

      // The key decides, whichever invoice carries it (an issue by the previous release racing
      // one by this release can leave it on the later).
      await keyOnly(later);
      expect(await replay()).toEqual([later.documentNumber, later.documentNumber]);
    });

    it('serves the shopper its earliest invoice until one is keyed, then the keyed one', async () => {
      const { order, first, later } = await invoicedTwice();
      const cookie = await ownerCookie(order.orderId);
      const byChecksum = new Map([
        [first.checksum, first.documentNumber],
        [later.checksum, later.documentNumber],
      ]);
      const served = async () => {
        const response = await request(app)
          .get(`${API}/me/orders/${enc(order.orderNumber)}/invoice`)
          .set('Cookie', cookie);
        expect(response.status, JSON.stringify(response.body)).toBe(200);
        return byChecksum.get(checksumOf(response.body as Buffer));
      };

      expect(await served()).toBe(first.documentNumber);
      await keyOnly(first);
      expect(await served()).toBe(first.documentNumber);
      await keyOnly(later);
      expect(await served()).toBe(later.documentNumber);
    });

    it('issues its credit notes against its keyed invoice, else its earliest', async () => {
      const { order, first } = await invoicedTwice();

      const note = await invoiceService.issueCreditNote((await processRefund(order)).id);

      expect(invoiceService.frozenData(note)?.againstDocumentNumber).toBe(first.documentNumber);
    });

    /** What `taxInvoiceOrderId` holds on each of the two invoices, the earliest first. */
    async function keysOf(...documents: { id: string }[]): Promise<(string | null)[]> {
      const rows = await prisma.orderDocument.findMany({
        where: { id: { in: documents.map((document) => document.id) } },
        select: { id: true, taxInvoiceOrderId: true },
      });
      return documents.map(
        (document) => rows.find((row) => row.id === document.id)?.taxInvoiceOrderId ?? null,
      );
    }

    it('moves a key that sits on its later invoice to its earliest in the backfill, so its invoice is its earliest everywhere (decision 2)', async () => {
      const { order, first, later } = await invoicedTwice();
      // As two issues while a deploy reloaded can leave it: the keyed one is the later.
      await keyOnly(later);
      const ours = <T extends { orderNumber: string }>(rows: T[]) =>
        rows.filter((row) => row.orderNumber === order.orderNumber);
      const move = {
        orderNumber: order.orderNumber,
        documentNumber: first.documentNumber,
        from: later.documentNumber,
      };

      const dry = await invoiceService.backfillInvoiceKeys({ apply: false });
      expect(ours(dry.moved)).toEqual([move]);
      expect(ours(dry.duplicates)).toEqual([
        {
          orderNumber: order.orderNumber,
          documentNumbers: [first.documentNumber, later.documentNumber],
        },
      ]);
      expect(await keysOf(first, later)).toEqual([null, order.orderId]);

      const run = await invoiceService.backfillInvoiceKeys({ apply: true });
      expect(run.failures).toEqual([]);
      expect(ours(run.moved)).toEqual([move]);
      expect(ours(run.keyed)).toEqual([]);
      expect(await keysOf(first, later)).toEqual([order.orderId, null]);
      // Its invoice is its earliest wherever one is read: a repeat of the issue answers it.
      expect((await invoiceService.issueInvoice(order.orderNumber)).documentNumber).toBe(
        first.documentNumber,
      );

      const again = await invoiceService.backfillInvoiceKeys({ apply: true });
      expect(ours(again.moved)).toEqual([]);
      expect(await keysOf(first, later)).toEqual([order.orderId, null]);
    });

    it('moves a key only while it is where the backfill read it (decision 2)', async () => {
      const { order, first, later } = await invoicedTwice();
      // The backfill read the key on the later invoice; meanwhile it moved to the earliest.
      await keyOnly(first);

      expect(await documentRepository.moveTaxInvoiceKey(later.id, first.id, order.orderId)).toBe(
        false,
      );
      expect(await keysOf(first, later)).toEqual([order.orderId, null]);

      // And while it is there, it moves, in one step.
      await keyOnly(later);
      expect(await documentRepository.moveTaxInvoiceKey(later.id, first.id, order.orderId)).toBe(
        true,
      );
      expect(await keysOf(first, later)).toEqual([order.orderId, null]);
    });
  });
});

describe('the documents module reaches the database only through repositories (R1)', () => {
  it('opens no Prisma client of its own', () => {
    const dir = path.resolve(__dirname, '..', 'src', 'modules', 'documents');
    const files = readdirSync(dir).filter((name) => name.endsWith('.ts'));
    // G1: the module's services are there to be read.
    expect(files).toEqual(expect.arrayContaining(['invoice.service.ts', 'documentStorage.ts']));

    const offenders = files.filter((name) =>
      /config\/prisma['"]/.test(readFileSync(path.join(dir, name), 'utf8')),
    );
    expect(offenders, 'read and write through src/repositories instead').toEqual([]);
  });
});

/* --------------------------------------------------------- credit notes */

describe('credit notes', () => {
  it('issues one that equals its refund, and only one', async () => {
    const { order } = await invoicedOrder(2);

    const refund = await refundService.request(
      order.orderNumber,
      {
        lines: [{ orderItemId: order.itemId, qty: 1 }],
        reason: 'CUSTOMER_REQUEST',
        restock: false,
        reversalPolicy: 'PROPORTIONAL',
      },
      { actorType: 'ADMIN', actorId: null },
    );

    await refundService.approve(refund.id, { actorType: 'ADMIN' });
    await refundService.execute(refund.id);

    const issued = await post(superAdmin, `/refunds/${refund.id}/credit-note`);
    expect(issued.status, JSON.stringify(issued.body)).toBe(201);
    expect(issued.body.data.totalPaise).toBe(refund.amountPaise);

    // A second call is a no-op, not a second note.
    const again = await post(superAdmin, `/refunds/${refund.id}/credit-note`);
    expect(again.body.data.documentNumber).toBe(issued.body.data.documentNumber);

    expect(
      await prisma.orderDocument.count({
        where: { orderId: order.orderId, type: 'CREDIT_NOTE' },
      }),
    ).toBe(1);
  });

  it('refuses a credit note for a refund that has not processed', async () => {
    const { order } = await invoicedOrder(2);

    const refund = await refundService.request(
      order.orderNumber,
      {
        lines: [{ orderItemId: order.itemId, qty: 1 }],
        reason: 'CUSTOMER_REQUEST',
        restock: false,
        reversalPolicy: 'PROPORTIONAL',
      },
      { actorType: 'ADMIN', actorId: null },
    );

    const response = await post(superAdmin, `/refunds/${refund.id}/credit-note`);

    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('CREDIT_NOTE_NOT_ISSUABLE');
  });

  it('names the refund a credit note was issued for, and null on every other document (BC-68)', async () => {
    const order = await placeAndPayOrder({ qty: 2, slug: SLUG });
    const invoice = await post(superAdmin, `/orders/${enc(order.orderNumber)}/documents/invoice`);
    expect(invoice.status, JSON.stringify(invoice.body)).toBe(201);
    expect(invoice.body.data).toHaveProperty('refundId', null);

    const refund = await processRefund(order);
    // G1: a real refund's id, so the equalities below name a record.
    expect(refund.id).toMatch(/^c[0-9a-z]{20,}$/);

    const issued = await post(superAdmin, `/refunds/${refund.id}/credit-note`);
    const replayed = await post(superAdmin, `/refunds/${refund.id}/credit-note`);
    expect([issued.status, replayed.status], JSON.stringify(issued.body)).toEqual([201, 201]);
    expect([issued.body.data.refundId, replayed.body.data.refundId]).toEqual([
      refund.id,
      refund.id,
    ]);

    // The order's documents, as staff and as the shopper who owns the order read them.
    const cookie = await ownerCookie(order.orderId);
    const lists = [
      await get(superAdmin, `/orders/${enc(order.orderNumber)}/documents`),
      await request(app)
        .get(`${API}/me/orders/${enc(order.orderNumber)}/documents`)
        .set('Cookie', cookie),
    ];
    for (const list of lists) {
      expect(list.status, JSON.stringify(list.body)).toBe(200);
      const rows = list.body.data as OrderDocumentDto[];
      expect(rows.map((row) => [row.type, row.refundId]).sort()).toEqual([
        ['CREDIT_NOTE', refund.id],
        ['TAX_INVOICE', null],
      ]);
    }
  });
});

/* ------------------------------------------- documents are dated in IST (A-035) */

describe('a document is dated and numbered by its IST issue date (A-035)', () => {
  /** 1 April 2027, 00:30 IST: still 31 March on a server whose zone is UTC. */
  const ISSUED = new Date('2027-03-31T19:00:00.000Z');
  /** 31 March 2027, 01:30 IST: still 30 March in UTC. */
  const PLACED = new Date('2027-03-30T20:00:00.000Z');

  /**
   * Issues a document at ISSUED on a UTC host and returns what the PDF printed: every string the
   * renderer wrote, in order, so a value can be read beside its label.
   */
  async function issueOnUtcHost(issue: () => Promise<request.Response>) {
    const before = process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    const written = vi.spyOn(PDFDocument.prototype, 'text');
    process.env.TZ = 'UTC';
    setClock(ISSUED);
    try {
      // G1: this process really reads 31 March here, so an IST date is not the host's date.
      expect([ISSUED.getMonth(), ISSUED.getDate()]).toEqual([2, 31]);

      const response = await issue();
      expect(response.status, JSON.stringify(response.body)).toBe(201);

      const lines = written.mock.calls.map((call) => String(call[0]));
      const after = (label: string) => lines[lines.indexOf(label) + 1];
      return { document: response.body.data as OrderDocumentDto, after };
    } finally {
      resetClock();
      process.env.TZ = before;
      written.mockRestore();
    }
  }

  it('prints a tax invoice issued at 00:30 IST on 1 April as 01/04/2027, in FY 2027-28', async () => {
    const order = await placeAndPayOrder({ qty: 1, slug: SLUG });
    await prisma.order.update({ where: { id: order.orderId }, data: { placedAt: PLACED } });

    const { document, after } = await issueOnUtcHost(() =>
      post(superAdmin, `/orders/${enc(order.orderNumber)}/documents/invoice`),
    );

    // The number's year and the printed date come from the one issue instant ...
    expect(document.documentNumber).toMatch(/^INV\/2027-28\/\d{6}$/);
    expect(document.issuedAt).toBe(ISSUED.toISOString());
    expect(after('Date:')).toBe('01/04/2027');
    // ... and the order date is the IST day it was placed, not the UTC one.
    expect(after('Order Date:')).toBe('31/03/2027');
  });

  it('dates and numbers a credit note by its own issue instant', async () => {
    const { order } = await invoicedOrder(2);
    const refund = await refundService.request(
      order.orderNumber,
      {
        lines: [{ orderItemId: order.itemId, qty: 1 }],
        reason: 'CUSTOMER_REQUEST',
        restock: false,
        reversalPolicy: 'PROPORTIONAL',
      },
      { actorType: 'ADMIN', actorId: null },
    );
    await refundService.approve(refund.id, { actorType: 'ADMIN' });
    await refundService.execute(refund.id);

    const { document, after } = await issueOnUtcHost(() =>
      post(superAdmin, `/refunds/${refund.id}/credit-note`),
    );

    expect(document.documentNumber).toMatch(/^[A-Z]+\/2027-28\/\d{6}$/);
    expect(document.issuedAt).toBe(ISSUED.toISOString());
    expect(after('Date:')).toBe('01/04/2027');
  });
});

/* ------------------------------------------ credit notes state their tax (A-036, A-075) */

describe('a credit note reverses the tax the invoice charged (A-036)', () => {
  const ADMIN = { actorType: 'ADMIN' as const };
  // Below the free-delivery threshold, so the order carries a delivery charge and its tax.
  const STOOL = 'mahseer-counter-stool';
  const MUMBAI = { city: 'Mumbai', state: 'Maharashtra', stateCode: 'MH', pincode: '400001' };

  beforeAll(async () => {
    await setStockForProduct(STOOL, 400);
  });

  const invoice = async (orderNumber: string) => {
    const issued = await post(superAdmin, `/orders/${enc(orderNumber)}/documents/invoice`);
    expect(issued.status, JSON.stringify(issued.body)).toBe(201);
  };

  const refundAll = async (orderNumber: string, orderItemId: string, qty: number) => {
    const refund = await refundService.request(
      orderNumber,
      {
        lines: [{ orderItemId, qty }],
        reason: 'CUSTOMER_REQUEST',
        includeShipping: true,
        restock: false,
        reversalPolicy: 'PROPORTIONAL',
      },
      ADMIN,
    );
    await refundService.approve(refund.id, ADMIN);
    await refundService.execute(refund.id);
    return refund;
  };

  /** The credit note's figures, and the invoice's, as their PDFs print them. */
  const documentsOf = async (orderId: string, refundId: string) => {
    const order = (await orderRepository.findById(orderId))!;
    const refund = await prisma.refund.findUniqueOrThrow({
      where: { id: refundId },
      include: { items: true },
    });
    return {
      order,
      refund,
      note: await invoiceService.buildCreditNoteData(order, 'CN-TEST', refund, null),
      invoice: await invoiceService.buildInvoiceData(order, 'INV-TEST', 'TAX_INVOICE'),
    };
  };

  it('prints each head as stored, with a delivery row, adding up to the refund', async () => {
    const paid = await placeAndPayOrder({ qty: 2, slug: STOOL, address: MUMBAI });
    await invoice(paid.orderNumber);
    const refund = await refundAll(paid.orderNumber, paid.itemId, 2);

    const issued = await post(superAdmin, `/refunds/${refund.id}/credit-note`);
    expect(issued.status, JSON.stringify(issued.body)).toBe(201);

    const { order, note, invoice: invoiceData } = await documentsOf(paid.orderId, refund.id);
    expect(order.shippingPaise).toBeGreaterThan(0);
    expect(order.cgstPaise).toBeGreaterThan(0);

    // The whole order went back, so the note reverses exactly the invoice's tax, head by head.
    expect([note.cgstPaise, note.sgstPaise, note.igstPaise]).toEqual([
      invoiceData.cgstPaise,
      invoiceData.sgstPaise,
      invoiceData.igstPaise,
    ]);
    // A delivery row carries the delivery's share of that tax ...
    const deliveryRow = note.lines.find((row) => row.description.startsWith('Shipping'));
    expect(deliveryRow?.taxablePaise).toBe(refund.shippingPaise);
    expect(deliveryRow!.cgstPaise).toBeGreaterThan(0);
    // ... and the rows, the tax and the rounding add up to the refund and the stored note.
    const rows = note.lines.reduce(
      (sum, row) => sum + row.taxablePaise + row.cgstPaise + row.sgstPaise + row.igstPaise,
      0,
    );
    expect(rows + note.roundingPaise).toBe(refund.amountPaise);
    expect(note.roundingPaise).toBe(order.roundingPaise);
    expect(issued.body.data.totalPaise).toBe(refund.amountPaise);
  });

  it('prints the heads stored on the order, never a fresh half split of the tax', async () => {
    const paid = await placeAndPayOrder({ qty: 1, slug: STOOL, address: MUMBAI });
    // An order priced before D1 could carry unequal halves: move a paisa from one to the other.
    const item = await prisma.orderItem.findUniqueOrThrow({ where: { id: paid.itemId } });
    await prisma.orderItem.update({
      where: { id: item.id },
      data: { cgstPaise: item.cgstPaise - 1, sgstPaise: item.sgstPaise + 1 },
    });
    await prisma.order.update({
      where: { id: paid.orderId },
      data: { cgstPaise: { decrement: 1 }, sgstPaise: { increment: 1 } },
    });
    await invoice(paid.orderNumber);
    const refund = await refundAll(paid.orderNumber, paid.itemId, 1);

    const { note, invoice: invoiceData } = await documentsOf(paid.orderId, refund.id);
    expect(invoiceData.sgstPaise - invoiceData.cgstPaise).toBe(2);
    expect([note.cgstPaise, note.sgstPaise]).toEqual([
      invoiceData.cgstPaise,
      invoiceData.sgstPaise,
    ]);
  });

  it('carries the order’s tax on the credit note of a cancelled, invoiced order', async () => {
    const paid = await placeAndPayOrder({ qty: 2, slug: STOOL, address: MUMBAI });
    await invoice(paid.orderNumber);

    await orderService.cancelForCustomer(null, paid.orderNumber, { reason: 'CUSTOMER_REQUEST' });
    const refund = await prisma.refund.findUniqueOrThrow({
      where: { clientReference: `${paid.orderNumber}/CANCEL/REFUND` },
    });
    await refundService.approve(refund.id, ADMIN);
    await refundService.execute(refund.id);

    const issued = await post(superAdmin, `/refunds/${refund.id}/credit-note`);
    expect(issued.status, JSON.stringify(issued.body)).toBe(201);

    const order = (await orderRepository.findById(paid.orderId))!;
    expect(order.cgstPaise + order.sgstPaise).toBeGreaterThan(0);
    expect(issued.body.data.taxPaise).toBe(order.cgstPaise + order.sgstPaise + order.igstPaise);
    expect(issued.body.data.totalPaise).toBe(order.paidPaise);
  });

  it('refuses a credit note for money the order did not take, which reverses no supply', async () => {
    const paid = await placeAndPayOrder({ qty: 1, slug: STOOL });
    const captured = await prisma.payment.findFirstOrThrow({
      where: { orderId: paid.orderId, status: 'CAPTURED' },
    });
    const refund = await refundService.recordAmountRefund(paid.orderId, {
      paymentId: captured.id,
      amountPaise: 1_000,
      reason: 'DUPLICATE_PAYMENT',
      note: null,
      requestedByType: 'SYSTEM',
    });
    await refundService.approve(refund.id, ADMIN);
    await refundService.execute(refund.id);

    const response = await post(superAdmin, `/refunds/${refund.id}/credit-note`);

    expect(response.status).toBe(422);
    expect(response.body.error).toMatchObject({
      code: 'CREDIT_NOTE_NOT_ISSUABLE',
      details: { reason: 'NO_PARTS' },
    });
  });

  it('the ledger catches a refund whose parts disagree, and tax given back beyond the invoice', async () => {
    const paid = await placeAndPayOrder({ qty: 1, slug: STOOL });
    const refund = await refundAll(paid.orderNumber, paid.itemId, 1);
    const clean = await ledgerIntegrityService.verifyOrder(paid.orderId);
    expectLedgerOk(clean, {
      mustInclude: ['refund_parts_sum_to_amount_', 'refunded_igst_within_invoice'],
    });

    await prisma.refund.update({
      where: { id: refund.id },
      data: { shippingPaise: { increment: 1 } },
    });
    await prisma.refundItem.updateMany({
      where: { refundId: refund.id },
      data: { igstPaise: { increment: 1 } },
    });

    const report = await ledgerIntegrityService.verifyOrder(paid.orderId);
    const failing = (prefix: string) =>
      report.checks.find((check) => check.name.startsWith(prefix))?.ok;
    expect(failing('refund_parts_sum_to_amount_')).toBe(false);
    expect(failing('refunded_igst_within_invoice')).toBe(false);
    expect(failing('refund_tax_heads_match_')).toBe(false);
  });

  it('prints a refunded line at the rate its invoice printed, never its refund per unit with tax (the Part C sweep, class 3)', async () => {
    const paid = await placeAndPayOrder({ qty: 3, slug: STOOL, address: MUMBAI });
    await invoice(paid.orderNumber);
    const refund = await refundService.request(
      paid.orderNumber,
      {
        lines: [{ orderItemId: paid.itemId, qty: 2 }],
        reason: 'CUSTOMER_REQUEST',
        includeShipping: false,
        restock: false,
        reversalPolicy: 'PROPORTIONAL',
      },
      ADMIN,
    );
    await refundService.approve(refund.id, ADMIN);
    await refundService.execute(refund.id);

    const issued = await post(superAdmin, `/refunds/${refund.id}/credit-note`);
    expect(issued.status, JSON.stringify(issued.body)).toBe(201);
    const stored = await prisma.orderDocument.findUniqueOrThrow({ where: { refundId: refund.id } });
    const note = invoiceService.frozenData(stored)!;
    const { invoice: invoiceData, order } = await documentsOf(paid.orderId, refund.id);

    const line = order.items.find((item) => item.id === paid.itemId)!;
    expect(line.taxPaise).toBeGreaterThan(0);
    const invoiced = invoiceData.lines.find((row) => row.qty === line.qty)!;
    expect(invoiced.unitPricePaise).toBe(line.unitPricePaise);
    expect(note.lines).toHaveLength(1);
    // The same unit at the same rate on both documents; what went back is in its taxable value
    // and tax, which add up to the refund.
    expect(note.lines[0]).toMatchObject({ qty: 2, unitPricePaise: invoiced.unitPricePaise });
    expect(
      note.lines[0]!.taxablePaise +
        note.lines[0]!.cgstPaise +
        note.lines[0]!.sgstPaise +
        note.lines[0]!.igstPaise,
    ).toBe(refund.amountPaise);
  });
});

/* ------------------------------------------------------------------ ledger */

describe('the document ledger checks', () => {
  it('asserts the invoice equals the order and the credit note equals its refund', async () => {
    const { order } = await invoicedOrder(2);

    const refund = await refundService.request(
      order.orderNumber,
      {
        lines: [{ orderItemId: order.itemId, qty: 1 }],
        reason: 'CUSTOMER_REQUEST',
        restock: false,
        reversalPolicy: 'PROPORTIONAL',
      },
      { actorType: 'ADMIN', actorId: null },
    );

    await refundService.approve(refund.id, { actorType: 'ADMIN' });
    await refundService.execute(refund.id);
    await post(superAdmin, `/refunds/${refund.id}/credit-note`);

    const report = await ledgerIntegrityService.verifyOrder(order.orderId);

    expectLedgerOk(report, {
      minChecks: 10,
      mustInclude: [
        'invoice_total_matches_order',
        'invoice_tax_matches_order',
        'one_invoice_per_order',
        'credit_note_matches_refund_',
      ],
    });
  });

  it('catches an invoice that disagrees with its order', async () => {
    const { order } = await invoicedOrder(1);

    await prisma.orderDocument.updateMany({
      where: { orderId: order.orderId, type: 'TAX_INVOICE' },
      data: { totalPaise: 1 },
    });

    const report = await ledgerIntegrityService.verifyOrder(order.orderId);
    const failing = report.checks.find((check) => check.name === 'invoice_total_matches_order');

    expect(failing?.ok).toBe(false);
  });
});

/* -------------------------------------------------------- customer access */

describe('the customer document surface', () => {
  it('refuses an anonymous invoice download', async () => {
    const response = await request(app).get(`${API}/me/orders/CW%2F2026-27%2F000001/invoice`);
    expect([401, 403]).toContain(response.status);
  });

  it('lists the documents of an order in the shape of the shared OrderDocumentDto (BC-34)', async () => {
    // Every key the shared type declares: the compiler keeps this list equal to the type.
    const declared = {
      id: true,
      type: true,
      documentNumber: true,
      totalPaise: true,
      taxPaise: true,
      sizeBytes: true,
      checksum: true,
      issuedAt: true,
      refundId: true,
    } satisfies Record<keyof OrderDocumentDto, true>;

    const { order, documentNumber } = await invoicedOrder(1);
    const owner = await prisma.customer.findUniqueOrThrow({
      where: { email: 'aarav.mehta@example.com' },
    });
    await prisma.order.update({ where: { id: order.orderId }, data: { customerId: owner.id } });
    const login = await request(app)
      .post(`${API}/auth/login`)
      .send({ identifier: 'aarav.mehta@example.com', password: 'CustomerDemo@2026' });
    const cookie = cookiesOf(login)
      .map((entry) => entry.split(';')[0])
      .join('; ');

    const response = await request(app)
      .get(`${API}/me/orders/${enc(order.orderNumber)}/documents`)
      .set('Cookie', cookie);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const documents = response.body.data as OrderDocumentDto[];

    expect(documents.map((row) => row.documentNumber)).toContain(documentNumber);
    for (const row of documents)
      expect(Object.keys(row).sort()).toEqual(Object.keys(declared).sort());

    // ...and /docs documents the same shape.
    const docs = await request(app).get('/openapi.json');
    expect(Object.keys(docs.body.components.schemas.OrderDocument.properties).sort()).toEqual(
      Object.keys(declared).sort(),
    );
  });

  it('downloads each document of its own order, a credit note included, and nobody else’s (BC-77)', async () => {
    const { order, documentNumber } = await invoicedOrder(2);
    const refund = await processRefund(order);
    const note = await post(superAdmin, `/refunds/${refund.id}/credit-note`);
    expect(note.status, JSON.stringify(note.body)).toBe(201);
    const cookie = await ownerCookie(order.orderId);
    const own = `${API}/me/orders/${enc(order.orderNumber)}/documents`;

    const listed = await request(app).get(own).set('Cookie', cookie);
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    const rows = listed.body.data as OrderDocumentDto[];
    const creditNote = rows.find((row) => row.type === 'CREDIT_NOTE');
    const invoice = rows.find((row) => row.type === 'TAX_INVOICE');
    // G1: both are listed with stored PDFs, so a checksum names the bytes each download serves.
    expect(invoice?.documentNumber).toBe(documentNumber);
    expect([creditNote?.checksum, invoice?.checksum]).toEqual([
      expect.stringMatching(/^[0-9a-f]{64}$/),
      expect.stringMatching(/^[0-9a-f]{64}$/),
    ]);
    expect(creditNote?.checksum).not.toBe(invoice?.checksum);

    for (const row of [creditNote!, invoice!]) {
      const response = await request(app).get(`${own}/${row.id}`).set('Cookie', cookie);
      expect(response.status, `${row.type}: ${JSON.stringify(response.body)}`).toBe(200);
      expect(response.headers['content-type']).toContain('application/pdf');
      expect(checksumOf(response.body as Buffer)).toBe(row.checksum);
    }

    // Another order's document, under this order or its own (not this shopper's), and a document
    // that does not exist: not found, never "forbidden". Signed out: 401.
    const other = await invoicedOrder(1);
    const theirs = await prisma.orderDocument.findUniqueOrThrow({
      where: { documentNumber: other.documentNumber },
    });
    for (const url of [
      `${own}/${theirs.id}`,
      `${API}/me/orders/${enc(other.order.orderNumber)}/documents/${theirs.id}`,
      `${own}/c${'0'.repeat(24)}`,
    ]) {
      const response = await request(app).get(url).set('Cookie', cookie);
      expect(response.status, url).toBe(404);
    }
    expect((await request(app).get(`${own}/${creditNote!.id}`)).status).toBe(401);
  });
});

/* ------------------------------------------------------- A-009: never /media */

describe('documents are never served from /media (AUDIT A-009)', () => {
  const uploadRoot = path.resolve(env.LOCAL_UPLOAD_DIR);

  async function issuedKey(): Promise<{ documentNumber: string; storageKey: string }> {
    const { documentNumber } = await invoicedOrder();
    const { storageKey } = await prisma.orderDocument.findUniqueOrThrow({
      where: { documentNumber },
    });
    return { documentNumber, storageKey };
  }

  /** Every way a path can name `documents/...` to the static server on Linux or Windows. */
  function spellingsOf(storageKey: string): string[] {
    const [, orderId, file] = storageKey.split('/');
    return [
      `/media/${storageKey}`,
      `/media/DOCUMENTS/${orderId}/${file}`,
      `/media/%64ocuments/${orderId}/${file}`,
      `/media/%5Cdocuments%5C${orderId}%5C${file}`,
      `/media//documents/${orderId}/${file}`,
      `/media/./documents/${orderId}/${file}`,
      `/media/seed/%2e%2e/documents/${orderId}/${file}`,
      `/media/documents./${orderId}/${file}`,
      `/media/documents%20/${orderId}/${file}`,
      `/media/documents::$DATA/${orderId}/${file}`,
    ];
  }

  async function expectNeverServed(storageKey: string): Promise<void> {
    for (const spelling of spellingsOf(storageKey)) {
      const response = await request(app).get(spelling);

      expect(response.status, spelling).toBe(404);
      expect(String(response.headers['content-type'] ?? ''), spelling).not.toContain('pdf');
    }
  }

  it('refuses an issued invoice at its storage path, however the path is spelt', async () => {
    const { storageKey } = await issuedKey();

    await expectNeverServed(storageKey);
  });

  it('writes documents to private storage, outside the folder /media serves', async () => {
    const { storageKey } = await issuedKey();

    expect(await privateStorage.exists(storageKey)).toBe(true);
    expect(await storage.exists(storageKey)).toBe(false);
    await expect(fs.access(path.join(privateLocalDir(uploadRoot), storageKey))).resolves.toBe(
      undefined,
    );

    const stored = await privateStorage.put(`${storageKey}.copy`, Buffer.from('%PDF-'));
    expect(stored).toEqual({ key: `${storageKey}.copy`, size: 5 });
    await privateStorage.delete(`${storageKey}.copy`);
  });

  it('lets the customer who owns the order download it through the authenticated route', async () => {
    const { order, documentNumber } = await invoicedOrder(1);
    const owner = await prisma.customer.findUniqueOrThrow({
      where: { email: 'aarav.mehta@example.com' },
    });
    await prisma.order.update({ where: { id: order.orderId }, data: { customerId: owner.id } });

    const login = await request(app)
      .post(`${API}/auth/login`)
      .send({ identifier: 'aarav.mehta@example.com', password: 'CustomerDemo@2026' });
    const cookie = cookiesOf(login)
      .map((entry) => entry.split(';')[0])
      .join('; ');

    const mine = await request(app)
      .get(`${API}/me/orders/${enc(order.orderNumber)}/invoice`)
      .set('Cookie', cookie);
    const issued = await get(superAdmin, `/documents/${enc(documentNumber)}/download`);

    expect(mine.status).toBe(200);
    expect(mine.headers['content-type']).toContain('application/pdf');
    expect(Buffer.compare(mine.body as Buffer, issued.body as Buffer)).toBe(0);
  });

  it('never serves a copy an earlier release left in public storage, and still downloads it', async () => {
    const { documentNumber, storageKey } = await issuedKey();
    const bytes = await privateStorage.get(storageKey);

    // The pre-A-009 layout: the only copy sits in the public upload root.
    await storage.put(storageKey, bytes, { contentType: 'application/pdf' });
    await privateStorage.delete(storageKey);

    try {
      await expectNeverServed(storageKey);

      const signed = new URL(await storage.signedUrl(storageKey));
      const viaSigned = await request(app).get(`${signed.pathname}${signed.search}`);
      expect(viaSigned.status).toBe(404);
      expect(viaSigned.body.success).toBe(false);

      const malformed = await request(app).get('/media/%E0%A4%A/documents');
      expect(malformed.status).toBe(404);

      const download = await get(superAdmin, `/documents/${enc(documentNumber)}/download`);
      expect(download.status).toBe(200);
      expect(Buffer.compare(download.body as Buffer, bytes)).toBe(0);
    } finally {
      await storage.delete(storageKey);
    }
  });

  it('refuses a link inside the upload root that resolves into private storage', async () => {
    const { storageKey } = await issuedKey();
    const [, orderId, file] = storageKey.split('/');
    const alias = `alias-${randomUUID()}`;

    // Without the guard, express.static follows the link and serves the private file.
    await fs.symlink(
      path.join(privateLocalDir(uploadRoot), 'documents'),
      path.join(uploadRoot, alias),
      'junction',
    );

    try {
      const response = await request(app).get(`/media/${alias}/${orderId}/${file}`);
      expect(response.status).toBe(404);

      // Ordinary media still flows through the same mount.
      const ordinary = `a009/${randomUUID()}.txt`;
      await storage.put(ordinary, 'public bytes', { contentType: 'text/plain' });
      const served = await request(app).get(`/media/${ordinary}`);
      await storage.delete(ordinary);
      expect(served.status).toBe(200);
      expect(served.text).toBe('public bytes');
    } finally {
      await fs.unlink(path.join(uploadRoot, alias));
    }
  });

  describe('npm run documents:privatise', () => {
    let root: string;
    let publicStore: LocalStorageDriver;
    let privateStore: PrivateStorageDriver;

    const legacy = 'documents/order-a/INV-2026-27-000001.pdf';
    const twin = 'documents/order-a/CN-2026-27-000001.pdf';
    const clash = 'documents/order-b/INV-2026-27-000002.pdf';
    const lost = 'documents/order-c/INV-2026-27-000003.pdf';
    const image = 'products/2026/01/teak-sideboard.jpg';

    function local(uploadDir: string): LocalStorageDriver {
      return new LocalStorageDriver({
        uploadDir,
        publicBaseUrl: 'http://localhost/media',
        signedBaseUrl: 'http://localhost/media-signed',
        signingSecret: 'privatise-test',
        defaultSignedTtlSeconds: 60,
      });
    }

    beforeEach(async () => {
      root = path.join(os.tmpdir(), `cw-privatise-${randomUUID()}`);
      publicStore = local(path.join(root, 'uploads'));
      privateStore = new PrivateStorage(local(privateLocalDir(path.join(root, 'uploads'))));

      await publicStore.put(legacy, Buffer.from('%PDF-legacy'));
      await publicStore.put(twin, Buffer.from('%PDF-twin'));
      await privateStore.put(twin, Buffer.from('%PDF-twin'));
      await publicStore.put(clash, Buffer.from('%PDF-public'));
      await privateStore.put(clash, Buffer.from('%PDF-private'));
      await publicStore.put(image, Buffer.from('jpeg'));
    });

    afterEach(async () => {
      await fs.rm(root, { recursive: true, force: true });
    });

    const recordedKeys = [legacy, twin, clash, lost];

    it('reports without changing anything unless asked to apply', async () => {
      const report = await privatiseDocuments({
        publicStore,
        privateStore,
        recordedKeys,
        apply: false,
      });

      expect(report).toEqual({
        apply: false,
        moved: [legacy],
        duplicates: [twin],
        conflicts: [clash],
        missing: [lost],
        truncated: false,
      });
      expect(await publicStore.exists(legacy)).toBe(true);
      expect(await publicStore.exists(twin)).toBe(true);
      expect(await privateStore.exists(legacy)).toBe(false);
    });

    it('moves every public copy, keeps conflicts for a person, and is a no-op the second time', async () => {
      const options = { publicStore, privateStore, recordedKeys, apply: true };

      const first = await privatiseDocuments(options);

      expect(first).toMatchObject({ moved: [legacy], duplicates: [twin], conflicts: [clash] });
      expect(first.missing).toEqual([lost]);
      expect((await privateStore.get(legacy)).toString()).toBe('%PDF-legacy');
      expect(await publicStore.exists(legacy)).toBe(false);
      expect(await publicStore.exists(twin)).toBe(false);
      expect((await publicStore.get(clash)).toString()).toBe('%PDF-public');
      expect((await privateStore.get(clash)).toString()).toBe('%PDF-private');
      expect(await publicStore.exists(image)).toBe(true);

      const second = await privatiseDocuments(options);
      expect(second).toMatchObject({ moved: [], duplicates: [], conflicts: [clash] });
    });

    it('keeps the public copy when the private one does not read back identical', async () => {
      const corrupting: PrivateStorageDriver = {
        name: privateStore.name,
        put: (key, body, options) => privateStore.put(key, body, options),
        get: async () => Buffer.from('%PDF-corrupted'),
        exists: (key) => privateStore.exists(key),
        stat: (key) => privateStore.stat(key),
        delete: (key) => privateStore.delete(key),
        list: (prefix) => privateStore.list(prefix),
      };
      await publicStore.delete(twin);
      await publicStore.delete(clash);

      await expect(
        privatiseDocuments({ publicStore, privateStore: corrupting, recordedKeys, apply: true }),
      ).rejects.toThrow(/does not match/);
      expect((await publicStore.get(legacy)).toString()).toBe('%PDF-legacy');
    });
  });

  it('keeps documents under a private prefix with a private ACL on S3, whatever S3_ACL says', async () => {
    const sent: { name: string; input: Record<string, unknown> }[] = [];
    const send = vi.spyOn(S3Client.prototype, 'send').mockImplementation((async (command: {
      constructor: { name: string };
      input: Record<string, unknown>;
    }) => {
      sent.push({ name: command.constructor.name, input: command.input });
      return {};
    }) as never);

    try {
      const store = createPrivateStorage({
        ...env,
        STORAGE_DRIVER: 's3',
        S3_BUCKET: 'clearwood-test',
        AWS_REGION: 'ap-south-1',
        S3_UPLOAD_PREFIX: 'clearwood/',
        S3_PUBLIC_BASE_URL: 'https://clearwood-test.s3.example.test',
        S3_ACL: 'public-read',
      } as Env);

      const stored = await store.put('documents/order-a/INV-1.pdf', Buffer.from('%PDF-'), {
        contentType: 'application/pdf',
      });

      expect(store.name).toBe('s3');
      expect(stored).toEqual({ key: 'documents/order-a/INV-1.pdf', size: 5 });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        name: 'PutObjectCommand',
        input: { Key: 'clearwood-private/documents/order-a/INV-1.pdf', ACL: 'private' },
      });
      expect(privateS3Prefix('')).toBe('private/');
    } finally {
      send.mockRestore();
    }
  });
});
