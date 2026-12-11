import { randomUUID } from 'node:crypto';

import type { Enquiry, Prisma } from '@prisma/client';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { auditService } from '../src/modules/auth/audit.service';

/**
 * A-179 (lead decision D8) - an enquiry outlives neither the person's wish to be forgotten nor its
 * purpose: closing an account removes the person from their closed enquiries in the closure's own
 * transaction, and deletes their search history. The product, the status and the dates stay, for
 * counts.
 */

const app = createApp();
const API = '/api/v1';
const PASSWORD = 'Walnut-Dovetail-2026';
const REMOVED = '[removed]';

afterEach(() => {
  vi.restoreAllMocks();
});

interface Holder {
  id: string;
  email: string;
  accessToken: string;
}

async function register(): Promise<Holder> {
  const email = `erasure.${randomUUID()}@example.com`;
  const response = await request(app)
    .post(`${API}/auth/register`)
    .send({ name: 'Asha Rao', email, password: PASSWORD });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return {
    id: response.body.data.customer.id as string,
    email,
    accessToken: response.body.data.tokens.accessToken as string,
  };
}

const closeAccount = (holder: Holder) =>
  request(app)
    .post(`${API}/auth/me/close`)
    .set('Authorization', `Bearer ${holder.accessToken}`)
    .send({ confirm: 'CLOSE MY ACCOUNT', password: PASSWORD });

let productId = '';

async function aProduct(): Promise<string> {
  if (!productId) {
    productId = (
      await prisma.product.findFirstOrThrow({
        where: { status: 'ACTIVE', deletedAt: null },
        select: { id: true },
      })
    ).id;
  }
  return productId;
}

/** An enquiry as a shopper sends it, every personal field filled. */
async function enquiry(
  customerId: string | null,
  status: string,
  extra: Partial<Prisma.EnquiryUncheckedCreateInput> = {},
): Promise<Enquiry> {
  return prisma.enquiry.create({
    data: {
      formKey: 'contract-work',
      status,
      name: 'Asha Rao',
      email: 'asha.rao@example.com',
      phone: '+91 98450 12345',
      pincode: '560001',
      city: 'Bengaluru',
      companyName: 'Rao Interiors',
      message: 'Call me on my mobile about twelve teak chairs for 14 Lavelle Road.',
      quantity: 12,
      budgetPaise: 12_000_000,
      productId: await aProduct(),
      customerId,
      detailsJson: JSON.stringify({ siteAddress: '14 Lavelle Road', rooms: 3 }),
      adminNote: 'Spoke to Asha; she wants a visit.',
      ip: '203.0.113.7',
      userAgent: 'Mozilla/5.0 (Windows NT 10.0)',
      ...extra,
    },
  });
}

/** What every enquiry keeps, for counts, whatever happens to the person in it. */
const kept = (row: Enquiry) => ({
  id: row.id,
  formKey: row.formKey,
  status: row.status,
  productId: row.productId,
  city: row.city,
  quantity: row.quantity,
  budgetPaise: row.budgetPaise,
  createdAt: row.createdAt,
});

function expectAnonymised(row: Enquiry, before: Enquiry): void {
  expect(row).toMatchObject({
    ...kept(before),
    name: REMOVED,
    email: REMOVED,
    phone: REMOVED,
    companyName: REMOVED,
    message: REMOVED,
    adminNote: REMOVED,
    detailsJson: null,
    ip: null,
    userAgent: null,
    customerId: null,
  });
  expect(row.anonymisedAt).toBeInstanceOf(Date);
  expect(row.version).toBe(before.version + 1);
}

function expectUntouched(row: Enquiry, before: Enquiry): void {
  expect(row).toEqual(before);
  // G1: the details are really there to keep.
  expect(row.email).toBe('asha.rao@example.com');
  expect(row.anonymisedAt).toBeNull();
}

const reload = (row: Enquiry) => prisma.enquiry.findUniqueOrThrow({ where: { id: row.id } });

const searched = (customerId: string | null, rawQuery: string) =>
  prisma.searchQueryLog.create({
    data: { rawQuery, normalizedQuery: rawQuery, resultCount: 3, hasResults: true, customerId },
  });

describe('closing an account (A-179, lead decision D8)', () => {
  it('removes the person from their closed enquiries and their search history, in the closure', async () => {
    const holder = await register();
    const neighbour = await register();

    const closed = await enquiry(holder.id, 'CLOSED');
    const spam = await enquiry(holder.id, 'SPAM');
    const open = await enquiry(holder.id, 'QUOTED');
    const theirs = await enquiry(neighbour.id, 'CLOSED');
    const guests = await enquiry(null, 'CLOSED');
    const mySearches = [await searched(holder.id, 'teak bed'), await searched(holder.id, 'sofa')];
    const theirSearch = await searched(neighbour.id, 'dining table');

    const response = await closeAccount(holder);
    expect(response.status, JSON.stringify(response.body)).toBe(200);

    expectAnonymised(await reload(closed), closed);
    expectAnonymised(await reload(spam), spam);
    // An open enquiry is still being worked: it is anonymised when it closes.
    expectUntouched(await reload(open), open);
    expectUntouched(await reload(theirs), theirs);
    expectUntouched(await reload(guests), guests);

    expect(
      await prisma.searchQueryLog.count({
        where: { id: { in: mySearches.map((row) => row.id) } },
      }),
    ).toBe(0);
    expect(await prisma.searchQueryLog.count({ where: { id: theirSearch.id } })).toBe(1);

    // The closure's audit row counts them, and names nobody.
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { entity: 'Customer', entityId: holder.id, action: 'DELETE' },
    });
    expect(audit.meta).toContain('"enquiriesAnonymised":2');
    expect(audit.meta).toContain('"searchQueriesRemoved":2');
    expect(audit.meta).not.toContain('Asha');
  });

  it('changes no enquiry and no search when the closure fails: one transaction', async () => {
    const holder = await register();
    const closed = await enquiry(holder.id, 'CLOSED');
    const search = await searched(holder.id, 'rocking chair');

    // The closure's last statement, its audit row, cannot be stored.
    const unstorable = vi
      .spyOn(auditService, 'rowFromRequest')
      .mockReturnValueOnce({ action: 'DELETE' } as never);
    const response = await closeAccount(holder);
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(unstorable).toHaveBeenCalledOnce();

    expectUntouched(await reload(closed), closed);
    expect(await prisma.searchQueryLog.count({ where: { id: search.id } })).toBe(1);
    expect(await prisma.customer.findUniqueOrThrow({ where: { id: holder.id } })).toMatchObject({
      status: 'ACTIVE',
      email: holder.email,
    });
  });
});
