import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';
import type { ZodTypeAny } from 'zod';

import { RENDITION_LABELS } from '@shared/enums';
import {
  adminUserCreateSchema,
  adminUserUpdateSchema,
  customerProfileUpdateSchema,
  customerRegisterSchema,
  customerStatusChangeSchema,
  otpRequestSchema,
  roleCreateSchema,
  roleUpdateSchema,
} from '@shared/schemas/auth';
import {
  addressCreateSchema,
  addressUpdateSchema,
  cartCouponSchema,
  wishlistCreateSchema,
  wishlistUpdateSchema,
} from '@shared/schemas/cart';
import { priceAdjustmentInputSchema } from '@shared/schemas/catalog';
import {
  attributeCreateSchema,
  attributeGroupCreateSchema,
  attributeGroupUpdateSchema,
  attributeUpdateSchema,
  attributeValueCreateSchema,
  attributeValueUpdateSchema,
  brandCreateSchema,
  brandUpdateSchema,
  categoryCreateSchema,
  categoryUpdateSchema,
  collectionCreateSchema,
  collectionUpdateSchema,
  inventoryAdjustSchema,
  inventoryBulkAdjustSchema,
  merchandisingSchema,
  priceAdjustmentCreateSchema,
  priceAdjustmentUpdateSchema,
  productCreateSchema,
  productDuplicateSchema,
  productUpdateSchema,
  taxClassCreateSchema,
  taxClassUpdateSchema,
  variantCreateSchema,
  variantUpdateSchema,
} from '@shared/schemas/catalogAdmin';
import {
  announcementCreateSchema,
  announcementUpdateSchema,
  bannerCreateSchema,
  bannerUpdateSchema,
  blockCreateSchema,
  blockUpdateSchema,
  faqCategoryCreateSchema,
  faqCategoryUpdateSchema,
  faqCreateSchema,
  faqUpdateSchema,
  helpArticleCreateSchema,
  helpArticleUpdateSchema,
  helpCategoryCreateSchema,
  helpCategoryUpdateSchema,
  navigationItemCreateSchema,
  navigationItemUpdateSchema,
  pageCreateSchema,
  pageDuplicateSchema,
  pageUpdateSchema,
  storeCreateSchema,
  storeUpdateSchema,
  testimonialCreateSchema,
  testimonialUpdateSchema,
} from '@shared/schemas/cms';
import { TEXT_COLUMN_MAX_BYTES } from '@shared/schemas/common';
import { enquiryCreateSchema, enquiryUpdateSchema } from '@shared/schemas/enquiry';
import {
  adminReturnCreateSchema,
  assignAwbSchema,
  ndrActionSchema,
  notificationTemplateSchema,
  pickupLocationSchema,
  pickupLocationUpdateSchema,
  providerUpdateSchema,
  providerUpsertSchema,
  returnCreateSchema,
  returnPickupSchema,
  returnRejectSchema,
  shipmentCancelSchema,
  shipmentStatusSchema,
} from '@shared/schemas/fulfilment';
import {
  mediaFolderCreateSchema,
  mediaFolderUpdateSchema,
  mediaPresignSchema,
  mediaUpdateSchema,
  mediaUploadMetaSchema,
  productMediaAttachSchema,
  productMediaUpdateSchema,
} from '@shared/schemas/media';
import {
  adminOrderStatusSchema,
  checkoutInitSchema,
  checkoutPatchSchema,
  codCollectedSchema,
  splitAccountCreateSchema,
  splitAccountUpdateSchema,
  splitRuleCreateSchema,
  splitRuleUpdateSchema,
} from '@shared/schemas/order';
import {
  couponBulkGenerateSchema,
  couponCreateSchema,
  couponUpdateSchema,
  customerGroupCreateSchema,
  customerGroupUpdateSchema,
  discountRuleCreateSchema,
  discountRuleUpdateSchema,
  priceListCreateSchema,
  priceListUpdateSchema,
  shippingPincodeCreateSchema,
  shippingPincodeRangeCreateSchema,
  shippingRateCreateSchema,
  shippingRateUpdateSchema,
  shippingZoneCreateSchema,
  shippingZoneUpdateSchema,
} from '@shared/schemas/pricing';
import { synonymCreateSchema, synonymUpdateSchema } from '@shared/schemas/storefront';

import { TEXT_MAX_BYTES } from '../src/db/columnSizes';
import { buildStorageKey } from '../src/drivers/storage/keys';

/**
 * Request validation is never looser than the column a value lands in (the Part A sweep of
 * A-023's class): a value MySQL would refuse is refused by Zod first, with 422 on the field the
 * client sent, before any work is done. The map below says which model each write schema fills;
 * every string field named like one of that model's columns is checked against `schema.prisma`
 * (`@db.VarChar(n)` in characters, `@db.Text` in bytes). Fields stored under another name, or in
 * another model, are listed by path.
 */

const SCHEMA = readFileSync(path.resolve(__dirname, '..', 'prisma', 'schema.prisma'), 'utf8');

type Column = { kind: 'VARCHAR'; size: number } | { kind: 'TEXT' } | { kind: 'LARGE' };

/** `Model.column` -> its type, for every String column `schema.prisma` declares. */
const COLUMNS = new Map<string, Column>();
for (const model of SCHEMA.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)) {
  for (const column of model[2]!.matchAll(
    /^\s+(\w+)\s+String\??\s[^\n]*@db\.(\w+)(?:\((\d+)\))?/gm,
  )) {
    const [, name, type, size] = column;
    COLUMNS.set(
      `${model[1]}.${name}`,
      type === 'VarChar' || type === 'Char'
        ? { kind: 'VARCHAR', size: Number(size) }
        : type === 'Text'
          ? { kind: 'TEXT' }
          : { kind: 'LARGE' },
    );
  }
}

interface Write {
  /** The schema as the shared package exports it. */
  name: string;
  schema: ZodTypeAny;
  /** The model its top-level fields fill. */
  model: string;
  /** A nested object or list filling another model: `shippingAddress` -> `OrderAddress`. */
  nested?: Record<string, string>;
  /** A field stored under another name: `reason` -> `Shipment.cancelReason`. */
  renamed?: Record<string, string>;
}

const ADDRESS = { shippingAddress: 'OrderAddress', billingAddress: 'OrderAddress' };
const CONTACT = {
  'contact.email': 'CheckoutSession.contactEmail',
  'contact.phone': 'CheckoutSession.contactPhone',
};

const WRITES: Write[] = [
  // auth
  { name: 'adminUserCreateSchema', schema: adminUserCreateSchema, model: 'AdminUser' },
  { name: 'adminUserUpdateSchema', schema: adminUserUpdateSchema, model: 'AdminUser' },
  { name: 'customerRegisterSchema', schema: customerRegisterSchema, model: 'Customer' },
  { name: 'customerProfileUpdateSchema', schema: customerProfileUpdateSchema, model: 'Customer' },
  {
    name: 'customerStatusChangeSchema',
    schema: customerStatusChangeSchema,
    model: 'Customer',
    renamed: { reason: 'Customer.statusReason' },
  },
  {
    name: 'otpRequestSchema',
    schema: otpRequestSchema,
    model: 'OtpChallenge',
    renamed: { email: 'OtpChallenge.destination', phone: 'OtpChallenge.destination' },
  },
  { name: 'roleCreateSchema', schema: roleCreateSchema, model: 'Role' },
  { name: 'roleUpdateSchema', schema: roleUpdateSchema, model: 'Role' },
  // cart, addresses, wishlists
  { name: 'addressCreateSchema', schema: addressCreateSchema, model: 'Address' },
  { name: 'addressUpdateSchema', schema: addressUpdateSchema, model: 'Address' },
  {
    name: 'cartCouponSchema',
    schema: cartCouponSchema,
    model: 'Cart',
    renamed: { code: 'Cart.couponCode' },
  },
  { name: 'wishlistCreateSchema', schema: wishlistCreateSchema, model: 'Wishlist' },
  { name: 'wishlistUpdateSchema', schema: wishlistUpdateSchema, model: 'Wishlist' },
  // catalog
  {
    name: 'attributeGroupCreateSchema',
    schema: attributeGroupCreateSchema,
    model: 'AttributeGroup',
  },
  {
    name: 'attributeGroupUpdateSchema',
    schema: attributeGroupUpdateSchema,
    model: 'AttributeGroup',
  },
  { name: 'attributeCreateSchema', schema: attributeCreateSchema, model: 'Attribute' },
  { name: 'attributeUpdateSchema', schema: attributeUpdateSchema, model: 'Attribute' },
  {
    name: 'attributeValueCreateSchema',
    schema: attributeValueCreateSchema,
    model: 'AttributeValue',
  },
  {
    name: 'attributeValueUpdateSchema',
    schema: attributeValueUpdateSchema,
    model: 'AttributeValue',
  },
  { name: 'brandCreateSchema', schema: brandCreateSchema, model: 'Brand' },
  { name: 'brandUpdateSchema', schema: brandUpdateSchema, model: 'Brand' },
  { name: 'categoryCreateSchema', schema: categoryCreateSchema, model: 'Category' },
  { name: 'categoryUpdateSchema', schema: categoryUpdateSchema, model: 'Category' },
  { name: 'collectionCreateSchema', schema: collectionCreateSchema, model: 'Collection' },
  { name: 'collectionUpdateSchema', schema: collectionUpdateSchema, model: 'Collection' },
  { name: 'productCreateSchema', schema: productCreateSchema, model: 'Product' },
  { name: 'productUpdateSchema', schema: productUpdateSchema, model: 'Product' },
  { name: 'productDuplicateSchema', schema: productDuplicateSchema, model: 'Product' },
  { name: 'merchandisingSchema', schema: merchandisingSchema, model: 'Product' },
  { name: 'variantCreateSchema', schema: variantCreateSchema, model: 'ProductVariant' },
  { name: 'variantUpdateSchema', schema: variantUpdateSchema, model: 'ProductVariant' },
  { name: 'taxClassCreateSchema', schema: taxClassCreateSchema, model: 'TaxClass' },
  { name: 'taxClassUpdateSchema', schema: taxClassUpdateSchema, model: 'TaxClass' },
  {
    name: 'priceAdjustmentInputSchema',
    schema: priceAdjustmentInputSchema,
    model: 'PriceAdjustment',
  },
  {
    name: 'priceAdjustmentCreateSchema',
    schema: priceAdjustmentCreateSchema,
    model: 'PriceAdjustment',
  },
  {
    name: 'priceAdjustmentUpdateSchema',
    schema: priceAdjustmentUpdateSchema,
    model: 'PriceAdjustment',
  },
  { name: 'inventoryAdjustSchema', schema: inventoryAdjustSchema, model: 'InventoryLedger' },
  {
    name: 'inventoryBulkAdjustSchema',
    schema: inventoryBulkAdjustSchema,
    model: 'InventoryLedger',
    nested: { items: 'InventoryLedger' },
  },
  // content
  { name: 'pageCreateSchema', schema: pageCreateSchema, model: 'Page' },
  { name: 'pageUpdateSchema', schema: pageUpdateSchema, model: 'Page' },
  { name: 'pageDuplicateSchema', schema: pageDuplicateSchema, model: 'Page' },
  { name: 'blockCreateSchema', schema: blockCreateSchema, model: 'PageBlock' },
  { name: 'blockUpdateSchema', schema: blockUpdateSchema, model: 'PageBlock' },
  { name: 'bannerCreateSchema', schema: bannerCreateSchema, model: 'Banner' },
  { name: 'bannerUpdateSchema', schema: bannerUpdateSchema, model: 'Banner' },
  { name: 'announcementCreateSchema', schema: announcementCreateSchema, model: 'AnnouncementBar' },
  { name: 'announcementUpdateSchema', schema: announcementUpdateSchema, model: 'AnnouncementBar' },
  {
    name: 'navigationItemCreateSchema',
    schema: navigationItemCreateSchema,
    model: 'NavigationItem',
  },
  {
    name: 'navigationItemUpdateSchema',
    schema: navigationItemUpdateSchema,
    model: 'NavigationItem',
  },
  { name: 'storeCreateSchema', schema: storeCreateSchema, model: 'StoreLocation' },
  { name: 'storeUpdateSchema', schema: storeUpdateSchema, model: 'StoreLocation' },
  { name: 'testimonialCreateSchema', schema: testimonialCreateSchema, model: 'Testimonial' },
  { name: 'testimonialUpdateSchema', schema: testimonialUpdateSchema, model: 'Testimonial' },
  { name: 'faqCategoryCreateSchema', schema: faqCategoryCreateSchema, model: 'FaqCategory' },
  { name: 'faqCategoryUpdateSchema', schema: faqCategoryUpdateSchema, model: 'FaqCategory' },
  { name: 'faqCreateSchema', schema: faqCreateSchema, model: 'Faq' },
  { name: 'faqUpdateSchema', schema: faqUpdateSchema, model: 'Faq' },
  { name: 'helpCategoryCreateSchema', schema: helpCategoryCreateSchema, model: 'HelpCategory' },
  { name: 'helpCategoryUpdateSchema', schema: helpCategoryUpdateSchema, model: 'HelpCategory' },
  { name: 'helpArticleCreateSchema', schema: helpArticleCreateSchema, model: 'HelpArticle' },
  { name: 'helpArticleUpdateSchema', schema: helpArticleUpdateSchema, model: 'HelpArticle' },
  { name: 'enquiryCreateSchema', schema: enquiryCreateSchema, model: 'Enquiry' },
  { name: 'enquiryUpdateSchema', schema: enquiryUpdateSchema, model: 'Enquiry' },
  // media
  { name: 'mediaUpdateSchema', schema: mediaUpdateSchema, model: 'Media' },
  { name: 'mediaUploadMetaSchema', schema: mediaUploadMetaSchema, model: 'Media' },
  { name: 'mediaFolderCreateSchema', schema: mediaFolderCreateSchema, model: 'MediaFolder' },
  { name: 'mediaFolderUpdateSchema', schema: mediaFolderUpdateSchema, model: 'MediaFolder' },
  { name: 'productMediaAttachSchema', schema: productMediaAttachSchema, model: 'ProductMedia' },
  { name: 'productMediaUpdateSchema', schema: productMediaUpdateSchema, model: 'ProductMedia' },
  // checkout, orders, payments
  {
    name: 'checkoutInitSchema',
    schema: checkoutInitSchema,
    model: 'CheckoutSession',
    nested: ADDRESS,
    renamed: CONTACT,
  },
  {
    name: 'checkoutPatchSchema',
    schema: checkoutPatchSchema,
    model: 'CheckoutSession',
    nested: ADDRESS,
    renamed: CONTACT,
  },
  { name: 'adminOrderStatusSchema', schema: adminOrderStatusSchema, model: 'OrderStatusHistory' },
  {
    name: 'codCollectedSchema',
    schema: codCollectedSchema,
    model: 'Payment',
    renamed: { reference: 'Payment.collectionReference' },
  },
  { name: 'splitAccountCreateSchema', schema: splitAccountCreateSchema, model: 'SplitAccount' },
  { name: 'splitAccountUpdateSchema', schema: splitAccountUpdateSchema, model: 'SplitAccount' },
  { name: 'splitRuleCreateSchema', schema: splitRuleCreateSchema, model: 'SplitRule' },
  { name: 'splitRuleUpdateSchema', schema: splitRuleUpdateSchema, model: 'SplitRule' },
  // fulfilment
  { name: 'pickupLocationSchema', schema: pickupLocationSchema, model: 'PickupLocation' },
  {
    name: 'pickupLocationUpdateSchema',
    schema: pickupLocationUpdateSchema,
    model: 'PickupLocation',
  },
  { name: 'providerUpsertSchema', schema: providerUpsertSchema, model: 'ShippingProvider' },
  { name: 'providerUpdateSchema', schema: providerUpdateSchema, model: 'ShippingProvider' },
  {
    name: 'assignAwbSchema',
    schema: assignAwbSchema,
    model: 'Shipment',
    renamed: {
      courierId: 'Shipment.providerCourierId',
      manualAwb: 'Shipment.awbNumber',
      manualCourierName: 'Shipment.providerCourierName',
    },
  },
  {
    name: 'shipmentCancelSchema',
    schema: shipmentCancelSchema,
    model: 'Shipment',
    renamed: { reason: 'Shipment.cancelReason' },
  },
  { name: 'shipmentStatusSchema', schema: shipmentStatusSchema, model: 'ShipmentEvent' },
  {
    name: 'ndrActionSchema',
    schema: ndrActionSchema,
    model: 'NdrRecord',
    renamed: { note: 'NdrRecord.actionNote' },
  },
  { name: 'returnCreateSchema', schema: returnCreateSchema, model: 'ReturnRequest' },
  { name: 'adminReturnCreateSchema', schema: adminReturnCreateSchema, model: 'ReturnRequest' },
  { name: 'returnPickupSchema', schema: returnPickupSchema, model: 'ReturnRequest' },
  {
    name: 'returnRejectSchema',
    schema: returnRejectSchema,
    model: 'ReturnRequest',
    renamed: { reason: 'ReturnRequest.rejectedReason' },
  },
  {
    name: 'notificationTemplateSchema',
    schema: notificationTemplateSchema,
    model: 'NotificationTemplate',
  },
  // pricing, shipping, search
  { name: 'couponCreateSchema', schema: couponCreateSchema, model: 'Coupon' },
  { name: 'couponUpdateSchema', schema: couponUpdateSchema, model: 'Coupon' },
  {
    name: 'couponBulkGenerateSchema',
    schema: couponBulkGenerateSchema,
    model: 'Coupon',
    nested: { template: 'Coupon' },
  },
  { name: 'customerGroupCreateSchema', schema: customerGroupCreateSchema, model: 'CustomerGroup' },
  { name: 'customerGroupUpdateSchema', schema: customerGroupUpdateSchema, model: 'CustomerGroup' },
  { name: 'discountRuleCreateSchema', schema: discountRuleCreateSchema, model: 'DiscountRule' },
  { name: 'discountRuleUpdateSchema', schema: discountRuleUpdateSchema, model: 'DiscountRule' },
  { name: 'priceListCreateSchema', schema: priceListCreateSchema, model: 'PriceList' },
  { name: 'priceListUpdateSchema', schema: priceListUpdateSchema, model: 'PriceList' },
  { name: 'shippingZoneCreateSchema', schema: shippingZoneCreateSchema, model: 'ShippingZone' },
  { name: 'shippingZoneUpdateSchema', schema: shippingZoneUpdateSchema, model: 'ShippingZone' },
  { name: 'shippingRateCreateSchema', schema: shippingRateCreateSchema, model: 'ShippingRate' },
  { name: 'shippingRateUpdateSchema', schema: shippingRateUpdateSchema, model: 'ShippingRate' },
  {
    name: 'shippingPincodeCreateSchema',
    schema: shippingPincodeCreateSchema,
    model: 'ShippingPincode',
  },
  {
    name: 'shippingPincodeRangeCreateSchema',
    schema: shippingPincodeRangeCreateSchema,
    model: 'ShippingPincodeRange',
  },
  { name: 'synonymCreateSchema', schema: synonymCreateSchema, model: 'SearchSynonym' },
  { name: 'synonymUpdateSchema', schema: synonymUpdateSchema, model: 'SearchSynonym' },
];

/**
 * Fields with no length cap of their own whose format bounds them: a phone number is at most 20
 * characters as an enquiry takes it (`+`, digits, spaces, dashes) and 15 digits as an account
 * keeps it, a state code two letters, a pincode six digits, a colour `#rrggbb`. `tooLong` is one
 * character past the bound, which the field must refuse.
 */
const PINCODE = { max: 6, tooLong: '5600011' };
const HEX = { max: 7, tooLong: '#1234567' };
const PHONE = { max: 20, tooLong: '9'.repeat(21) };
const FORMAT_BOUNDED: Record<string, { max: number; tooLong: string }> = {
  phone: PHONE,
  altPhone: PHONE,
  stateCode: { max: 2, tooLong: 'KAR' },
  pincode: PINCODE,
  fromPincode: PINCODE,
  toPincode: PINCODE,
  colorHex: HEX,
  badgeColor: HEX,
  backgroundHex: HEX,
  textHex: HEX,
};

/** The fields this sweep found looser than their column (G1: the check reaches each of them). */
const FOUND = [
  'customerRegisterSchema.email -> Customer.email',
  'customerProfileUpdateSchema.email -> Customer.email',
  'adminUserCreateSchema.email -> AdminUser.email',
  'otpRequestSchema.email -> OtpChallenge.destination',
  'addressCreateSchema.state -> Address.state',
  'checkoutInitSchema.contact.email -> CheckoutSession.contactEmail',
  'checkoutInitSchema.shippingAddress.state -> OrderAddress.state',
  'checkoutPatchSchema.billingAddress.state -> OrderAddress.state',
  'productCreateSchema.manufacturingNote -> Product.manufacturingNote',
  'productUpdateSchema.description -> Product.description',
  'bannerCreateSchema.subheadline -> Banner.subheadline',
  'bannerCreateSchema.ctaUrl -> Banner.ctaUrl',
  'announcementCreateSchema.linkUrl -> AnnouncementBar.linkUrl',
  'navigationItemCreateSchema.url -> NavigationItem.url',
  'navigationItemUpdateSchema.badgeColor -> NavigationItem.badgeColor',
  'pageCreateSchema.canonicalUrl -> Page.canonicalUrl',
  'storeCreateSchema.state -> StoreLocation.state',
  'storeUpdateSchema.mapsUrl -> StoreLocation.mapsUrl',
  'testimonialCreateSchema.authorRole -> Testimonial.authorRole',
  'helpArticleCreateSchema.bodyMarkdown -> HelpArticle.bodyMarkdown',
  'pickupLocationSchema.providerLocationId -> PickupLocation.providerLocationId',
  'pickupLocationSchema.email -> PickupLocation.email',
  'pickupLocationUpdateSchema.state -> PickupLocation.state',
  'splitAccountCreateSchema.providerAccountId -> SplitAccount.providerAccountId',
  'couponCreateSchema.termsText -> Coupon.termsText',
  'couponBulkGenerateSchema.template.termsText -> Coupon.termsText',
  'shippingPincodeCreateSchema.state -> ShippingPincode.state',
];

const WRAPPERS = new Set([
  'ZodOptional',
  'ZodNullable',
  'ZodDefault',
  'ZodCatch',
  'ZodReadonly',
  'ZodBranded',
]);

interface ZodNode {
  _def: { typeName: string } & Record<string, unknown>;
}

function def(node: ZodTypeAny): ZodNode['_def'] {
  return (node as unknown as ZodNode)._def;
}

/** Whether `node` is a string under its wrappers, and the smallest length cap on the way. */
function stringCap(node: ZodTypeAny): { isString: boolean; max: number | null } {
  const found = { isString: false, max: null as number | null };
  const visit = (current: ZodTypeAny): void => {
    const d = def(current);
    if (WRAPPERS.has(d.typeName)) return visit((d.innerType ?? d.type) as ZodTypeAny);
    if (d.typeName === 'ZodEffects') return visit(d.schema as ZodTypeAny);
    if (d.typeName === 'ZodPipeline') {
      visit(d.in as ZodTypeAny);
      return visit(d.out as ZodTypeAny);
    }
    if (d.typeName !== 'ZodString') return;
    found.isString = true;
    for (const check of d.checks as Array<{ kind: string; value?: number }>) {
      if ((check.kind === 'max' || check.kind === 'length') && check.value !== undefined) {
        found.max = found.max === null ? check.value : Math.min(found.max, check.value);
      }
    }
  };
  visit(node);
  return found;
}

interface Leaf {
  path: string;
  /** The field's own schema, refinements included, as an object parses it. */
  field: ZodTypeAny;
  max: number | null;
}

function stringLeaves(node: ZodTypeAny, at: string[] = []): Leaf[] {
  const cap = stringCap(node);
  if (cap.isString) return [{ path: at.join('.'), field: node, max: cap.max }];

  const d = def(node);
  if (WRAPPERS.has(d.typeName)) return stringLeaves((d.innerType ?? d.type) as ZodTypeAny, at);
  if (d.typeName === 'ZodEffects') return stringLeaves(d.schema as ZodTypeAny, at);
  if (d.typeName === 'ZodArray') return stringLeaves(d.type as ZodTypeAny, [...at, 'N']);
  if (d.typeName === 'ZodObject') {
    const shape = (node as unknown as { shape: Record<string, ZodTypeAny> }).shape;
    return Object.entries(shape).flatMap(([key, child]) => stringLeaves(child, [...at, key]));
  }
  return [];
}

interface Checked extends Leaf {
  label: string;
  column: string;
}

function columnOf(write: Write, leafPath: string): string | null {
  const renamed = write.renamed?.[leafPath];
  if (renamed) return renamed;
  const keys = leafPath.split('.').filter((key) => key !== 'N');
  const key = keys.pop();
  const prefix = keys.join('.');
  const model = prefix ? write.nested?.[prefix] : write.model;
  const name = `${model}.${key}`;
  return model && COLUMNS.has(name) ? name : null;
}

const CHECKED: Checked[] = WRITES.flatMap((write) =>
  stringLeaves(write.schema).flatMap((leaf) => {
    const column = columnOf(write, leaf.path);
    return column ? [{ ...leaf, column, label: `${write.name}.${leaf.path} -> ${column}` }] : [];
  }),
);

// One character past what a TEXT column holds in a script utf8mb4 spends three bytes on.
const DEVANAGARI_FITS = '\u0915'.repeat(Math.floor(TEXT_MAX_BYTES / 3));
const DEVANAGARI_OVER = `${DEVANAGARI_FITS}\u0915`;

describe('request limits never looser than their columns (A-023 class)', () => {
  it('checks every write schema against schema.prisma, the fields this sweep found among them', () => {
    for (const write of WRITES) {
      expect(
        [...COLUMNS.keys()].some((name) => name.startsWith(`${write.model}.`)),
        `${write.name}: no model ${write.model} in schema.prisma`,
      ).toBe(true);
    }
    for (const write of WRITES) {
      for (const column of Object.values(write.renamed ?? {})) {
        expect(COLUMNS.has(column), `${write.name}: no column ${column}`).toBe(true);
      }
    }

    const labels = new Set(CHECKED.map((leaf) => leaf.label));
    expect(CHECKED.length).toBeGreaterThan(300);
    expect(FOUND.filter((label) => !labels.has(label))).toEqual([]);
  });

  it('refuses at the request what the column would refuse', () => {
    expect(TEXT_COLUMN_MAX_BYTES).toBe(TEXT_MAX_BYTES);

    const loose: string[] = [];
    for (const leaf of CHECKED) {
      const column = COLUMNS.get(leaf.column)!;
      const key = leaf.path.split('.').pop()!;

      if (column.kind === 'VARCHAR') {
        const format = leaf.max === null ? FORMAT_BOUNDED[key] : undefined;
        if (format && leaf.field.safeParse(format.tooLong).success) {
          loose.push(`${leaf.label}: accepts ${format.tooLong.length} characters`);
        }
        const cap = leaf.max ?? format?.max ?? null;
        if (cap === null) loose.push(`${leaf.label}: no cap, the column holds ${column.size}`);
        else if (cap > column.size) loose.push(`${leaf.label}: ${cap} > ${column.size}`);
      } else if (column.kind === 'TEXT' && (leaf.max === null || leaf.max * 3 > TEXT_MAX_BYTES)) {
        // A cap in characters lets three-byte characters past the column's bytes.
        const over = leaf.field.safeParse(DEVANAGARI_OVER);
        if (over.success) {
          loose.push(`${leaf.label}: accepts ${TEXT_MAX_BYTES + 3} bytes`);
        } else {
          // A-195: clients say "at most {maximum} characters", so the refusal counts the
          // characters of this text that fit, never the bytes.
          const issue = over.error.issues.find((candidate) => candidate.code === 'too_big');
          const maximum = issue?.code === 'too_big' ? Number(issue.maximum) : undefined;
          if (maximum !== DEVANAGARI_FITS.length) {
            loose.push(`${leaf.label}: says at most ${maximum} characters`);
          }
        }
        if (!leaf.field.safeParse(DEVANAGARI_FITS).success) {
          loose.push(`${leaf.label}: refuses ${TEXT_MAX_BYTES} bytes, which fit`);
        }
      }
    }

    expect(loose).toEqual([]);
  });

  it('keeps an uploaded folder path within every column it reaches', () => {
    const caps = [mediaUploadMetaSchema, mediaPresignSchema].map(
      (schema) => stringLeaves(schema).find((leaf) => leaf.path === 'folderPath')!.max,
    );
    const [cap] = caps;
    expect(cap).toBeGreaterThan(0);
    expect(caps).toEqual([cap, cap]);

    // The path names a folder row (MediaFolder.path) and the asset's folder (Media.folder).
    const folder = 'f'.repeat(cap!);
    for (const column of ['MediaFolder.path', 'Media.folder']) {
      const size = (COLUMNS.get(column) as { size: number }).size;
      expect(folder.length, column).toBeLessThanOrEqual(size);
    }

    // ...and begins every storage key: the longest one an asset in it can have.
    const longestLabel = RENDITION_LABELS.filter((label) => label !== 'ORIGINAL').reduce(
      (longest, label) => (label.length > longest.length ? label : longest),
    );
    const key = buildStorageKey({
      id: 'c'.repeat(25), // Prisma's cuid()
      folderPath: folder,
      originalName: `${'n'.repeat(200)}.jpeg`,
      mimeType: 'image/webp',
      label: longestLabel,
      extension: 'webp',
      at: new Date('2027-12-31T00:00:00.000Z'),
    });
    for (const column of ['Media.path', 'MediaVariant.path']) {
      const size = (COLUMNS.get(column) as { size: number }).size;
      expect(key.length, column).toBeLessThanOrEqual(size);
    }
  });
});
