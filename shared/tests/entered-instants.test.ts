import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import * as auth from '../src/schemas/auth';
import * as cart from '../src/schemas/cart';
import * as catalog from '../src/schemas/catalog';
import * as catalogAdmin from '../src/schemas/catalogAdmin';
import * as cms from '../src/schemas/cms';
import * as common from '../src/schemas/common';
import * as enquiry from '../src/schemas/enquiry';
import * as fulfilment from '../src/schemas/fulfilment';
import * as media from '../src/schemas/media';
import * as order from '../src/schemas/order';
import * as pricing from '../src/schemas/pricing';
import * as storefront from '../src/schemas/storefront';

/**
 * S4 (A-082 class): every date a request carries is read the way India reads it, whatever zone the
 * server runs in. This walks every exported request schema, finds every date in it (however deeply
 * nested), and proves each one on a UTC host: a date-time without a zone is IST wall-clock time, a
 * date-only day is the IST day, an instant passes unchanged, and a day or a time that does not exist
 * is refused. A new date field fails here until it is classified below.
 */

type Edge = 'start' | 'end' | 'endInclusive';

const MODULES = {
  auth,
  cart,
  catalog,
  catalogAdmin,
  cms,
  common,
  enquiry,
  fulfilment,
  media,
  order,
  pricing,
  storefront,
};

/** A single moment, or the first moment of a window or a range: a day means 00:00 IST. */
const STARTS = new Set([
  'publishAt',
  'scheduledAt',
  'capturedAt',
  'now',
  'occurredAt',
  'pickupDate',
  // D2: when a return's goods are collected (`returnPickupSchema`).
  'pickupAt',
  'startsAt',
  'from',
  'updatedSince',
  'createdFrom',
]);

/** The end of a window or range the service keeps while `end > now`: a day keeps all of itself. */
const ENDS = new Set(['endsAt', 'expiresAt', 'featuredUntil', 'onHoldUntil', 'to', 'createdTo']);

/**
 * The pricing windows are closed (`startsAt <= now <= endsAt`: adjustment.matcher,
 * pricingContext.loader, discount.service, payment.repository), so a day's end is its last
 * millisecond, not the next day's first.
 */
const INCLUSIVE_END_SCHEMAS = new Set([
  'catalog.priceAdjustmentInputSchema',
  'catalogAdmin.priceAdjustmentCreateSchema',
  'catalogAdmin.priceAdjustmentUpdateSchema',
  'pricing.priceListCreateSchema',
  'pricing.priceListUpdateSchema',
  'pricing.couponBaseSchema',
  'pricing.couponCreateSchema',
  'pricing.couponUpdateSchema',
  'pricing.couponBulkGenerateSchema',
  'pricing.discountRuleCreateSchema',
  'pricing.discountRuleUpdateSchema',
  'order.splitRuleCreateSchema',
  'order.splitRuleUpdateSchema',
]);

/**
 * BC-72: an ISO day or a zone-less time is read as India reads it (the IST day, IST wall-clock
 * time), as every date here; and, additively, every other form it took before (one `Date` reads)
 * still passes, so the refusals below do not hold for it. The backend proves its reading on a UTC
 * host (`backend/tests/fulfilment-provider.test.ts`, BC-72).
 */
const LENIENT = new Set(['fulfilment.ndrActionSchema.reattemptDate']);

interface Leaf {
  name: string;
  field: string;
  schema: z.ZodTypeAny;
}

function isDate(schema: z.ZodTypeAny): boolean {
  let node: z.ZodTypeAny = schema;
  while (node instanceof z.ZodEffects) node = node.innerType();
  return node instanceof z.ZodDate;
}

/** Every date in `schema`: through objects, arrays, records, unions and every wrapper. */
function collect(schema: z.ZodTypeAny, path: string[], seen: Set<z.ZodTypeAny>, out: Leaf[]): void {
  if (seen.has(schema)) return;
  seen.add(schema);

  if (isDate(schema)) {
    out.push({ name: path.join('.'), field: path[path.length - 1] ?? '', schema });
    return;
  }

  const visit = (child: z.ZodTypeAny, step?: string) =>
    collect(child, step === undefined ? path : [...path, step], new Set(seen), out);

  if (schema instanceof z.ZodObject) {
    for (const [key, child] of Object.entries(schema.shape as z.ZodRawShape)) visit(child, key);
  } else if (schema instanceof z.ZodEffects) {
    visit(schema.innerType());
  } else if (
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodNullable ||
    schema instanceof z.ZodDefault ||
    schema instanceof z.ZodCatch ||
    schema instanceof z.ZodReadonly
  ) {
    visit(schema._def.innerType as z.ZodTypeAny);
  } else if (schema instanceof z.ZodBranded) {
    visit(schema.unwrap());
  } else if (schema instanceof z.ZodPipeline) {
    visit(schema._def.in as z.ZodTypeAny);
    visit(schema._def.out as z.ZodTypeAny);
  } else if (schema instanceof z.ZodArray) {
    visit(schema.element, '[]');
  } else if (schema instanceof z.ZodRecord) {
    visit(schema.valueSchema, '*');
  } else if (schema instanceof z.ZodUnion || schema instanceof z.ZodDiscriminatedUnion) {
    for (const option of schema.options as z.ZodTypeAny[]) visit(option);
  } else if (schema instanceof z.ZodIntersection) {
    visit(schema._def.left as z.ZodTypeAny);
    visit(schema._def.right as z.ZodTypeAny);
  } else if (schema instanceof z.ZodLazy) {
    visit(schema.schema);
  }
}

const leaves: Leaf[] = [];
for (const [moduleName, exported] of Object.entries(MODULES)) {
  for (const [exportName, value] of Object.entries(exported)) {
    if (value instanceof z.ZodType) collect(value, [moduleName, exportName], new Set(), leaves);
  }
}

function edgeOf(leaf: Leaf): Edge {
  if (STARTS.has(leaf.field)) return 'start';
  if (!ENDS.has(leaf.field)) throw new Error(`${leaf.name}: classify this date field`);
  const owner = leaf.name.split('.').slice(0, 2).join('.');
  return leaf.field === 'endsAt' && INCLUSIVE_END_SCHEMAS.has(owner) ? 'endInclusive' : 'end';
}

/** What `2027-04-01` means at each edge, as an instant. */
const DAY: Record<Edge, string> = {
  start: '2027-03-31T18:30:00.000Z',
  end: '2027-04-01T18:30:00.000Z',
  endInclusive: '2027-04-01T18:29:59.999Z',
};

const hostZone = process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone;

beforeEach(() => {
  // The VPS runs in UTC; this laptop runs in IST, where a zone-less time is right by accident.
  process.env.TZ = 'UTC';
});

afterEach(() => {
  process.env.TZ = hostZone;
});

describe('every date a request schema accepts (S4, A-082 class)', () => {
  const checked = leaves.filter((leaf) => !LENIENT.has(leaf.name));

  it('finds the dates admins enter, in every module that has them', () => {
    // G1: the walk reached the schemas this guard is about, so an empty walk cannot pass.
    expect(checked.length).toBeGreaterThanOrEqual(60);
    expect(checked.map((leaf) => leaf.name)).toEqual(
      expect.arrayContaining([
        'catalogAdmin.productPublishSchema.publishAt',
        'catalogAdmin.productCreateSchema.featuredUntil',
        'catalogAdmin.bulkActionSchema.merchandising.featuredUntil',
        'catalogAdmin.collectionCreateSchema.endsAt',
        'catalogAdmin.priceAdjustmentUpdateSchema.endsAt',
        'cms.pageScheduleSchema.scheduledAt',
        'cms.pageScheduleSchema.expiresAt',
        'cms.blockUpdateSchema.startsAt',
        'cms.bannerCreateSchema.endsAt',
        'cms.announcementUpdateSchema.endsAt',
        'cms.testimonialCreateSchema.capturedAt',
        'pricing.simulateSchema.now',
        'pricing.couponBulkGenerateSchema.template.endsAt',
        'pricing.discountRuleCreateSchema.startsAt',
        'pricing.priceListUpdateSchema.endsAt',
        'order.splitRuleCreateSchema.onHoldUntil',
        'fulfilment.shipmentStatusSchema.occurredAt',
        'fulfilment.schedulePickupSchema.pickupDate',
        'fulfilment.returnPickupSchema.pickupAt',
        'fulfilment.reportQuerySchema.to',
      ]),
    );
    expect(leaves.map((leaf) => leaf.name)).toEqual(expect.arrayContaining([...LENIENT]));
  });

  it.each(checked.map((leaf) => [leaf.name, leaf] as const))('%s', (_name, leaf) => {
    // G1: this process reads a zone-less time as UTC, so an IST answer is not the host's.
    expect(new Date('2027-04-01T10:00').getHours()).toBe(10);
    const edge = edgeOf(leaf);
    const read = (value: unknown) => (leaf.schema.parse(value) as Date).toISOString();

    expect(read('2027-04-01T10:00'), 'a time without a zone is IST').toBe(
      '2027-04-01T04:30:00.000Z',
    );
    expect(read('2027-04-01 10:00:30')).toBe('2027-04-01T04:30:30.000Z');
    expect(read('2027-04-01T10:00:00.000Z'), 'an instant passes unchanged').toBe(
      '2027-04-01T10:00:00.000Z',
    );
    expect(read('2027-04-01T10:00:00+05:30')).toBe('2027-04-01T04:30:00.000Z');
    expect(read('2027-04-01'), `a day, as a ${edge}`).toBe(DAY[edge]);

    for (const missing of [
      '2027-02-30',
      '2027-02-30T10:00',
      '2027-04-01T24:00',
      '2027-02-30T10:00:00Z',
      '04/01/2027 10:00',
    ]) {
      expect(leaf.schema.safeParse(missing).success, `${missing} is refused`).toBe(false);
    }
  });
});
