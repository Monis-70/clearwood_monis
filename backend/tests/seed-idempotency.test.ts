import { execSync } from 'node:child_process';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { env } from '../src/config/env';
import { prisma } from '../src/config/prisma';
import { passwordService } from '../src/modules/auth/password.service';
import { paymentAdminService } from '../src/modules/payments/paymentAdmin.service';
import { pricingSettingsService } from '../src/modules/pricing/pricingAdmin.service';

/**
 * The suite's database is created by tests/global-setup.ts, which runs the seed once. This file
 * runs it a second time and proves nothing is duplicated and nothing editorial is overwritten.
 */

const SEEDED_MODELS = [
  'appSetting',
  'taxClass',
  'attributeGroup',
  'attribute',
  'attributeValue',
  'category',
  'categoryAttribute',
  'collection',
  'navigationMenu',
  'navigationItem',
  'media',
  'product',
  'productCategory',
  'productAttributeValue',
  'productVariant',
  'variantAttributeValue',
  'productMedia',
  'priceAdjustment',
  'adminUser',
  'adminUserRole',
  'customerGroup',
  'brand',
  'searchSynonym',
  'splitAccount',
  'splitRule',
  'shippingZone',
  'shippingPincode',
  'shippingPincodeRange',
  'shippingRate',
  'shippingProvider',
  'pickupLocation',
] as const;

type SeededModel = (typeof SEEDED_MODELS)[number];

async function rowCounts(): Promise<Record<SeededModel, number>> {
  const entries = await Promise.all(
    SEEDED_MODELS.map(async (model) => {
      const delegate = prisma[model] as unknown as { count(): Promise<number> };
      return [model, await delegate.count()] as const;
    }),
  );
  return Object.fromEntries(entries) as Record<SeededModel, number>;
}

function runSeed(): void {
  execSync('npx prisma db seed', {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      // Inherited, never hardcoded: global-setup allocates a unique database per run.
      DATABASE_URL: process.env.DATABASE_URL ?? '',
      SEED_DEMO: 'true',
      LOG_LEVEL: 'silent',
    },
    stdio: 'pipe',
  });
}

const EDITED_NAME = 'Sofas — edited by an admin';
let originalName = 'Sofas';

/** Structural edits an admin makes between two deploys; the re-seed must keep every one. */
const ADMIN_EDITS = {
  deactivated: 'gaming-chairs',
  reordered: 'diwans',
  moved: 'swing-sofas',
  movedTo: 'chairs',
  deleted: 'furniture-hooks',
  unlinkedFrom: 'furniture-pillows',
  unlinkedAttribute: 'PACK_SIZE',
  retunedAttribute: 'ARM_STYLE',
} as const;
const REORDERED_POSITION = 97;

/** Catalog and pricing configuration an admin retuned or removed between two deploys. */
const CONFIG_EDITS = {
  retunedTaxClass: 'GST_12',
  formerDefaultTaxClass: 'GST_18',
  deletedTaxClass: 'GST_0',
  retunedGroup: 'TRADE',
  formerDefaultGroup: 'RETAIL',
  deletedGroup: 'VIP',
  repositionedBrand: 'clearwood-signature',
  deletedBrand: 'clearwood-outdoor',
  editedSynonym: 'sofa',
  deletedSynonym: 'teak',
  setting: 'catalog.new_arrival_days',
  renamedCollection: { from: 'deals-of-the-week', to: 'weekly-deals' },
} as const;

interface ConfigSnapshot {
  deletedNavItemIds: string[];
  deletedNavTargets: { menuId: string; categoryId: string | null; url: string | null }[];
  deletedAttributeGroupCode: string;
  unbrandedProductId: string;
}
let config: ConfigSnapshot;

/** The bootstrap admin comes from the same env the seed read. */
const BOOTSTRAP_EMAIL = env.ADMIN_SEED_EMAIL.trim().toLowerCase();
const OPERATOR_RENAME = 'Owner renamed by an operator';

interface BootstrapSnapshot {
  id: string;
  name: string;
  status: string;
  mustChangePassword: boolean;
  passwordHash: string;
  roles: string[];
}

/**
 * Every admin-owned knob the seed also writes on a fresh install, changed or removed the way the
 * admin API would. Hard deletes (menu items, attribute groups, synonyms) leave no row behind, which
 * is exactly the case a seed can mistake for "missing".
 */
async function retuneConfiguration(): Promise<ConfigSnapshot> {
  await prisma.taxClass.update({
    where: { code: CONFIG_EDITS.retunedTaxClass },
    data: { rateBp: 1250, hsnCode: '9999', isDefault: true },
  });
  await prisma.taxClass.update({
    where: { code: CONFIG_EDITS.formerDefaultTaxClass },
    data: { isDefault: false },
  });
  await prisma.taxClass.update({
    where: { code: CONFIG_EDITS.deletedTaxClass },
    data: { deletedAt: new Date(), isActive: false },
  });

  await prisma.customerGroup.update({
    where: { code: CONFIG_EDITS.formerDefaultGroup },
    data: { isDefault: false },
  });
  await prisma.customerGroup.update({
    where: { code: CONFIG_EDITS.retunedGroup },
    data: { isDefault: true, priority: REORDERED_POSITION },
  });
  await prisma.customerGroup.update({
    where: { code: CONFIG_EDITS.deletedGroup },
    data: { deletedAt: new Date(), isActive: false },
  });

  await prisma.brand.update({
    where: { slug: CONFIG_EDITS.repositionedBrand },
    data: { position: REORDERED_POSITION },
  });
  await prisma.brand.update({
    where: { slug: CONFIG_EDITS.deletedBrand },
    data: { deletedAt: new Date(), isActive: false },
  });
  const branded = await prisma.product.findFirstOrThrow({
    where: { brandId: { not: null }, deletedAt: null },
    select: { id: true },
    orderBy: { sku: 'asc' },
  });
  await prisma.product.update({ where: { id: branded.id }, data: { brandId: null } });

  await prisma.appSetting.update({ where: { key: CONFIG_EDITS.setting }, data: { value: '7' } });

  await prisma.searchSynonym.update({
    where: { term: CONFIG_EDITS.editedSynonym },
    data: { synonymsJson: JSON.stringify(['couch']) },
  });
  await prisma.searchSynonym.delete({ where: { term: CONFIG_EDITS.deletedSynonym } });

  const { from, to } = CONFIG_EDITS.renamedCollection;
  const collection = await prisma.collection.update({
    where: { slug: from },
    data: { slug: to },
  });
  await prisma.slugRedirect.create({
    data: { entityType: 'COLLECTION', fromSlug: from, toSlug: to, entityId: collection.id },
  });

  // Leaves only, so a delete removes exactly one row: a mega-menu category and a footer page.
  const leaves = await Promise.all([
    prisma.navigationItem.findFirstOrThrow({
      where: {
        menu: { key: 'MAIN' },
        type: 'CATEGORY',
        parentId: { not: null },
        categoryId: { not: null },
        children: { none: {} },
      },
      orderBy: { id: 'asc' },
    }),
    prisma.navigationItem.findFirstOrThrow({
      where: { menu: { key: 'FOOTER_PRIMARY' }, url: '/track-order', children: { none: {} } },
    }),
  ]);
  await prisma.navigationItem.deleteMany({ where: { id: { in: leaves.map((row) => row.id) } } });

  // An admin empties a group, then deletes it (the API hard-deletes groups).
  const group = await prisma.attributeGroup.findFirstOrThrow({ orderBy: { code: 'asc' } });
  await prisma.attribute.updateMany({ where: { groupId: group.id }, data: { groupId: null } });
  await prisma.attributeGroup.delete({ where: { id: group.id } });

  return {
    deletedNavItemIds: leaves.map((row) => row.id),
    deletedNavTargets: leaves.map((row) => ({
      menuId: row.menuId,
      categoryId: row.categoryId,
      url: row.url,
    })),
    deletedAttributeGroupCode: group.code,
    unbrandedProductId: branded.id,
  };
}

/** Money and logistics configuration an admin retuned or removed between two deploys (A-008). */
const MONEY_EDITS = {
  retunedRule: 'partner-fixed-1000',
  deletedRule: 'sofas-partner-percent',
  renamedAccount: 'PARTNER_A',
  rekeyedZone: { from: 'METRO', to: 'METRO_CITIES' },
  deletedZone: 'REST_OF_INDIA',
  movedPincode: '400001',
  movedToZone: 'TIER_2',
  deletedPincode: '751001',
  renamedProvider: 'MANUAL',
  pickup: 'MAIN',
  freeShippingThresholdPaise: 1_234_500,
} as const;

interface MoneySnapshot {
  splitEnabled: boolean;
  deletedRateId: string;
  disabledRateId: string;
  renamedRate: { zoneId: string; method: string; seededName: string };
}
let money: MoneySnapshot;

/**
 * The runtime pays, charges and books couriers from these rows. Settings are changed through the
 * services the admin API calls; the rest the way those endpoints write (pincodes and split rules
 * are hard-deleted, zones and rates soft-deleted, a zone's code and a rate's name are editable).
 */
async function retuneMoneyAndLogistics(): Promise<MoneySnapshot> {
  const { splitEnabled } = await paymentAdminService.readSettings();
  await paymentAdminService.updateSettings({ splitEnabled: !splitEnabled });
  await pricingSettingsService.update({
    freeShippingThresholdPaise: MONEY_EDITS.freeShippingThresholdPaise,
  });

  await prisma.splitRule.update({
    where: { code: MONEY_EDITS.retunedRule },
    data: { valuePaise: 150_000, recipientKey: 'PRIMARY' },
  });
  await prisma.splitRule.delete({ where: { code: MONEY_EDITS.deletedRule } });
  await prisma.splitAccount.update({
    where: { key: MONEY_EDITS.renamedAccount },
    data: { name: 'Workshop Partner A (renamed)', notes: 'Edited by an admin' },
  });

  await prisma.shippingZone.update({
    where: { code: MONEY_EDITS.rekeyedZone.from },
    data: { code: MONEY_EDITS.rekeyedZone.to },
  });
  await prisma.shippingZone.update({
    where: { code: MONEY_EDITS.deletedZone },
    data: { deletedAt: new Date(), isActive: false },
  });

  const firstRateIn = (code: string) =>
    prisma.shippingRate.findFirstOrThrow({ where: { zone: { code } }, orderBy: { name: 'asc' } });
  const deletedRate = await firstRateIn(MONEY_EDITS.deletedZone);
  await prisma.shippingRate.update({
    where: { id: deletedRate.id },
    data: { deletedAt: new Date(), isActive: false },
  });
  const disabledRate = await firstRateIn('TIER_1');
  await prisma.shippingRate.update({
    where: { id: disabledRate.id },
    data: { isActive: false, priority: 999, basePaise: 12_345 },
  });
  const renamedRate = await firstRateIn(MONEY_EDITS.movedToZone);
  await prisma.shippingRate.update({
    where: { id: renamedRate.id },
    data: { name: `${renamedRate.name} (renamed)` },
  });

  const target = await prisma.shippingZone.findUniqueOrThrow({
    where: { code: MONEY_EDITS.movedToZone },
  });
  await prisma.shippingPincode.update({
    where: { pincode: MONEY_EDITS.movedPincode },
    data: { zoneId: target.id, codAvailable: false, etaMinDays: 9, etaMaxDays: 19 },
  });
  await prisma.shippingPincode.delete({ where: { pincode: MONEY_EDITS.deletedPincode } });

  await prisma.shippingProvider.update({
    where: { code: MONEY_EDITS.renamedProvider },
    data: { name: 'Own fleet', notes: 'Edited by an admin' },
  });
  await prisma.pickupLocation.update({
    where: { code: MONEY_EDITS.pickup },
    data: { name: 'Panvel warehouse', phone: '919820000099', pincode: '410206' },
  });

  return {
    splitEnabled,
    deletedRateId: deletedRate.id,
    disabledRateId: disabledRate.id,
    renamedRate: {
      zoneId: renamedRate.zoneId,
      method: renamedRate.method,
      seededName: renamedRate.name,
    },
  };
}

/**
 * A-121 - presentation an admin sets on rows every install gets, outside the demo data: positions,
 * flags, labels and copy, and rows an admin renamed or deleted (CMS deletes are soft; slugs, names,
 * questions and authors are editable).
 */
const PRESENTATION_EDITS = {
  role: 'CONTENT_MANAGER',
  mediaFolder: 'products',
  faqCategory: 'made-to-order',
  editedFaq: {
    from: 'Do you supply offices and hotels?',
    to: 'Do you furnish offices and hotels?',
  },
  deletedFaq: 'Can we visit the workshop?',
  helpCategory: 'help-delivery',
  renamedArticle: { from: 'finding-your-orders', to: 'orders-and-invoices' },
  renamedTestimonial: { from: 'Ananya Rao', to: 'Ananya R.' },
  deletedTestimonial: 'Vikram Shetty',
  repositionedStore: 'chennai-nungambakkam',
  formerFlagship: 'bengaluru-peenya',
  renamedStore: { from: 'bengaluru-indiranagar', to: 'bengaluru-100-feet-road' },
  renamedPage: { from: 'care-guide', to: 'wood-care' },
} as const;

interface PresentationSnapshot {
  /** What the seed wrote, so each edit is proven to move a value away from it (G1). */
  seeded: {
    rolePosition: number;
    folderPosition: number;
    faqCategoryPosition: number;
    helpCategoryPosition: number;
    storePosition: number;
    storeFlagship: boolean;
  };
}
let presentation: PresentationSnapshot;

async function retunePresentation(): Promise<PresentationSnapshot> {
  const edits = PRESENTATION_EDITS;
  const role = await prisma.role.findUniqueOrThrow({ where: { code: edits.role } });
  await prisma.role.update({ where: { id: role.id }, data: { position: REORDERED_POSITION } });
  const folder = await prisma.mediaFolder.findFirstOrThrow({ where: { path: edits.mediaFolder } });
  await prisma.mediaFolder.update({
    where: { id: folder.id },
    data: { position: REORDERED_POSITION },
  });

  const faqCategory = await prisma.faqCategory.findUniqueOrThrow({
    where: { slug: edits.faqCategory },
  });
  await prisma.faqCategory.update({
    where: { id: faqCategory.id },
    data: { position: REORDERED_POSITION },
  });
  const editedFaq = await prisma.faq.findFirstOrThrow({
    where: { question: edits.editedFaq.from },
  });
  await prisma.faq.update({ where: { id: editedFaq.id }, data: { question: edits.editedFaq.to } });
  const deletedFaq = await prisma.faq.findFirstOrThrow({ where: { question: edits.deletedFaq } });
  await prisma.faq.update({
    where: { id: deletedFaq.id },
    data: { deletedAt: new Date(), isActive: false },
  });

  const helpCategory = await prisma.helpCategory.findUniqueOrThrow({
    where: { slug: edits.helpCategory },
  });
  await prisma.helpCategory.update({
    where: { id: helpCategory.id },
    data: { position: REORDERED_POSITION },
  });
  await prisma.helpArticle.update({
    where: { slug: edits.renamedArticle.from },
    data: { slug: edits.renamedArticle.to },
  });

  const renamedTestimonial = await prisma.testimonial.findFirstOrThrow({
    where: { authorName: edits.renamedTestimonial.from },
  });
  await prisma.testimonial.update({
    where: { id: renamedTestimonial.id },
    data: { authorName: edits.renamedTestimonial.to },
  });
  const deletedTestimonial = await prisma.testimonial.findFirstOrThrow({
    where: { authorName: edits.deletedTestimonial },
  });
  await prisma.testimonial.update({
    where: { id: deletedTestimonial.id },
    data: { deletedAt: new Date(), isActive: false },
  });

  const store = await prisma.storeLocation.findUniqueOrThrow({
    where: { slug: edits.repositionedStore },
  });
  await prisma.storeLocation.update({
    where: { id: store.id },
    data: { position: REORDERED_POSITION, isFlagship: true },
  });
  await prisma.storeLocation.update({
    where: { slug: edits.formerFlagship },
    data: { isFlagship: false },
  });
  await prisma.storeLocation.update({
    where: { slug: edits.renamedStore.from },
    data: { slug: edits.renamedStore.to },
  });

  // A page rename records its redirect, as the page service does.
  const page = await prisma.page.update({
    where: { slug: edits.renamedPage.from },
    data: { slug: edits.renamedPage.to },
  });
  await prisma.slugRedirect.create({
    data: {
      entityType: 'PAGE',
      fromSlug: edits.renamedPage.from,
      toSlug: edits.renamedPage.to,
      entityId: page.id,
    },
  });

  return {
    seeded: {
      rolePosition: role.position,
      folderPosition: folder.position,
      faqCategoryPosition: faqCategory.position,
      helpCategoryPosition: helpCategory.position,
      storePosition: store.position,
      storeFlagship: store.isFlagship,
    },
  };
}

/**
 * A-121 (class) - the demo data (SEED_DEMO) is create-only too: what an admin or a shopper changed
 * on a demo product, customer, address book, cart, wishlist, banner or the home page stays changed.
 */
const DEMO_EDITS = {
  deletedProduct: 'ashoka-nesting-table-set',
  retunedProduct: 'malabar-l-shaped-sofa',
  deletedVariant: 'CW-CHR-ARJUN-OFF',
  unlinkedProduct: 'kabir-3-seater-fabric-sofa',
  unlinkedCategory: 'new-arrivals',
  specProduct: 'teakwood-chesterfield-leather-sofa',
  removedSpec: 'WOOD_TYPE',
  retunedMediaProduct: 'nilgiri-rocking-chair',
  deletedAdjustment: 'Kabir launch discount',
  renamedAdjustment: { from: 'Walnut finish premium', to: 'Walnut premium (retuned)' },
  blockedCustomerPhone: '919810000002',
  deletedCustomer: 'blocked.user@example.com',
  addressOwner: 'aarav.mehta@example.com',
  editedLine1: '15 Sagar Villa, Marine Drive',
  cart: 'seedcart0000000000000001',
  removedCartLine: 'nilgiri-rocking-chair',
  wishlist: 'seedwish0000000000000002',
  renamedWishlist: 'Lounge ideas',
  removedWishlistItem: 'konark-storage-bench',
  deletedBanner: 'Home strip — assembly included',
  renamedBanner: { from: 'Category top — sofas', to: 'Sofas banner (retuned)' },
  editedAnnouncement: 'Free assembly on orders above ₹30,000.',
} as const;

interface DemoSnapshot {
  seededAnnouncement: string;
  retunedMediaId: string;
  seededHomeBlocks: number;
}
let demo: DemoSnapshot;

async function retuneDemoData(): Promise<DemoSnapshot> {
  const edits = DEMO_EDITS;
  const product = (slug: string) => prisma.product.findUniqueOrThrow({ where: { slug } });

  await prisma.product.update({
    where: { slug: edits.deletedProduct },
    data: { deletedAt: new Date(), status: 'ARCHIVED' },
  });
  await prisma.product.update({
    where: { slug: edits.retunedProduct },
    data: { position: REORDERED_POSITION, status: 'DRAFT' },
  });
  await prisma.productVariant.update({
    where: { sku: edits.deletedVariant },
    data: { deletedAt: new Date(), isActive: false },
  });

  const unlinked = await product(edits.unlinkedProduct);
  const category = await prisma.category.findUniqueOrThrow({
    where: { slug: edits.unlinkedCategory },
  });
  await prisma.productCategory.delete({
    where: { productId_categoryId: { productId: unlinked.id, categoryId: category.id } },
  });

  const specProduct = await product(edits.specProduct);
  const { count: removedSpecs } = await prisma.productAttributeValue.deleteMany({
    where: { productId: specProduct.id, attribute: { code: edits.removedSpec } },
  });
  expect(removedSpecs).toBe(1);

  const lifestyle = await prisma.productMedia.findFirstOrThrow({
    where: { product: { slug: edits.retunedMediaProduct }, role: 'LIFESTYLE' },
  });
  await prisma.productMedia.update({
    where: { id: lifestyle.id },
    data: { role: 'GALLERY', position: REORDERED_POSITION },
  });

  const adjustment = await prisma.priceAdjustment.findFirstOrThrow({
    where: { name: edits.deletedAdjustment },
  });
  await prisma.priceAdjustment.update({
    where: { id: adjustment.id },
    data: { deletedAt: new Date(), isActive: false },
  });
  const renamed = await prisma.priceAdjustment.findFirstOrThrow({
    where: { name: edits.renamedAdjustment.from },
  });
  await prisma.priceAdjustment.update({
    where: { id: renamed.id },
    data: { name: edits.renamedAdjustment.to },
  });

  await prisma.customer.update({
    where: { phone: edits.blockedCustomerPhone },
    data: { status: 'BLOCKED' },
  });
  await prisma.customer.update({
    where: { email: edits.deletedCustomer },
    data: { deletedAt: new Date() },
  });

  const owner = await prisma.customer.findUniqueOrThrow({ where: { email: edits.addressOwner } });
  await prisma.address.updateMany({
    where: { customerId: owner.id, label: 'Office' },
    data: { deletedAt: new Date() },
  });
  await prisma.address.updateMany({
    where: { customerId: owner.id, label: 'Home' },
    data: { line1: edits.editedLine1 },
  });

  const removedLine = await product(edits.removedCartLine);
  const cartLine = await prisma.cartItem.findFirstOrThrow({
    where: { cartId: edits.cart, productId: removedLine.id },
  });
  await prisma.cartItem.delete({ where: { id: cartLine.id } });
  await prisma.cart.update({ where: { id: edits.cart }, data: { couponCode: null } });

  await prisma.wishlist.update({
    where: { id: edits.wishlist },
    data: { name: edits.renamedWishlist },
  });
  const removedItem = await product(edits.removedWishlistItem);
  const { count: removedItems } = await prisma.wishlistItem.deleteMany({
    where: { wishlistId: edits.wishlist, productId: removedItem.id },
  });
  expect(removedItems).toBe(1);

  const banner = await prisma.banner.findFirstOrThrow({ where: { name: edits.deletedBanner } });
  await prisma.banner.update({
    where: { id: banner.id },
    data: { deletedAt: new Date(), isActive: false },
  });
  const renamedBanner = await prisma.banner.findFirstOrThrow({
    where: { name: edits.renamedBanner.from },
  });
  await prisma.banner.update({
    where: { id: renamedBanner.id },
    data: { name: edits.renamedBanner.to },
  });
  const bar = await prisma.announcementBar.findFirstOrThrow({ orderBy: { createdAt: 'asc' } });
  await prisma.announcementBar.update({
    where: { id: bar.id },
    data: { message: edits.editedAnnouncement },
  });

  // An admin empties the home page and takes it offline to rebuild it.
  const home = await prisma.page.findUniqueOrThrow({ where: { slug: 'home' } });
  const { count: seededHomeBlocks } = await prisma.pageBlock.deleteMany({
    where: { pageId: home.id },
  });
  await prisma.page.update({ where: { id: home.id }, data: { status: 'DRAFT' } });

  return { seededAnnouncement: bar.message, retunedMediaId: lifestyle.id, seededHomeBlocks };
}

async function bootstrapAdmin(): Promise<BootstrapSnapshot> {
  const row = await prisma.adminUser.findUniqueOrThrow({
    where: { email: BOOTSTRAP_EMAIL },
    include: { roles: { include: { role: true } } },
  });

  return {
    id: row.id,
    name: row.name,
    status: row.status,
    mustChangePassword: row.mustChangePassword,
    passwordHash: row.passwordHash,
    roles: row.roles.map((assignment) => assignment.role.code).sort(),
  };
}

describe('seed idempotency', () => {
  let before: Record<SeededModel, number>;
  let asSeeded: BootstrapSnapshot;
  let superAdminHoldersAsSeeded = -1;

  beforeAll(async () => {
    asSeeded = await bootstrapAdmin();
    superAdminHoldersAsSeeded = await prisma.adminUserRole.count({
      where: { role: { code: 'SUPER_ADMIN' } },
    });

    // An operator renames the bootstrap account and moves it to another role before the re-seed.
    const contentManager = await prisma.role.findUniqueOrThrow({
      where: { code: 'CONTENT_MANAGER' },
    });
    await prisma.adminUser.update({ where: { id: asSeeded.id }, data: { name: OPERATOR_RENAME } });
    await prisma.adminUserRole.deleteMany({ where: { adminUserId: asSeeded.id } });
    await prisma.adminUserRole.create({
      data: { adminUserId: asSeeded.id, roleId: contentManager.id },
    });

    before = await rowCounts();

    const sofas = await prisma.category.findUniqueOrThrow({ where: { slug: 'sofas' } });
    originalName = sofas.name;
    await prisma.category.update({ where: { id: sofas.id }, data: { name: EDITED_NAME } });

    // Structure, not just copy: the create-only seed must leave all of this alone.
    const bySlug = (slug: string) => prisma.category.findUniqueOrThrow({ where: { slug } });
    await prisma.category.update({
      where: { slug: ADMIN_EDITS.deactivated },
      data: { isActive: false },
    });
    await prisma.category.update({
      where: { slug: ADMIN_EDITS.reordered },
      data: { position: REORDERED_POSITION },
    });
    const target = await bySlug(ADMIN_EDITS.movedTo);
    await prisma.category.update({
      where: { slug: ADMIN_EDITS.moved },
      data: {
        parentId: target.id,
        path: `${target.path}/${ADMIN_EDITS.moved}`,
        depth: target.depth + 1,
      },
    });
    await prisma.category.update({
      where: { slug: ADMIN_EDITS.deleted },
      data: { deletedAt: new Date(), isActive: false },
    });
    const pillows = await bySlug(ADMIN_EDITS.unlinkedFrom);
    const packSize = await prisma.attribute.findUniqueOrThrow({
      where: { code: ADMIN_EDITS.unlinkedAttribute },
    });
    await prisma.categoryAttribute.delete({
      where: { categoryId_attributeId: { categoryId: pillows.id, attributeId: packSize.id } },
    });
    await prisma.attribute.update({
      where: { code: ADMIN_EDITS.retunedAttribute },
      data: { isFilterable: false, position: REORDERED_POSITION },
    });
    before = { ...before, categoryAttribute: before.categoryAttribute - 1 };

    config = await retuneConfiguration();
    before = {
      ...before,
      navigationItem: before.navigationItem - config.deletedNavItemIds.length,
      attributeGroup: before.attributeGroup - 1,
      searchSynonym: before.searchSynonym - 1,
    };

    money = await retuneMoneyAndLogistics();
    before = {
      ...before,
      splitRule: before.splitRule - 1,
      shippingPincode: before.shippingPincode - 1,
    };

    presentation = await retunePresentation();

    demo = await retuneDemoData();
    before = {
      ...before,
      productCategory: before.productCategory - 1,
      productAttributeValue: before.productAttributeValue - 1,
    };

    runSeed();
  }, 180_000);

  afterAll(async () => {
    await prisma.category.update({ where: { slug: 'sofas' }, data: { name: originalName } });
  });

  it('does not create a single duplicate row in any seeded table', async () => {
    /**
     * G1: `after === before` also holds when every table is empty and the seed silently did
     * nothing. Prove the snapshot describes a populated database first.
     */
    const empty = Object.entries(before)
      .filter(([, count]) => count === 0)
      .map(([model]) => model);

    expect(Object.keys(before).length, 'no tables were counted').toBeGreaterThanOrEqual(18);
    expect(empty, 'these seeded tables have no rows, so comparing them proves nothing').toEqual([]);

    expect(await rowCounts()).toStrictEqual(before);
  });

  it('seeded the expected number of categories from the site map', () => {
    expect(before.category).toBe(160);
  });

  it('preserves an admin-edited category name (R8)', async () => {
    const sofas = await prisma.category.findUniqueOrThrow({ where: { slug: 'sofas' } });
    expect(sofas.name).toBe(EDITED_NAME);
  });

  it('leaves the structure an admin changed exactly as the admin left it', async () => {
    const row = (slug: string) => prisma.category.findUniqueOrThrow({ where: { slug } });

    expect((await row(ADMIN_EDITS.deactivated)).isActive).toBe(false);
    expect((await row(ADMIN_EDITS.reordered)).position).toBe(REORDERED_POSITION);

    const moved = await row(ADMIN_EDITS.moved);
    expect(moved.path).toBe(`${ADMIN_EDITS.movedTo}/${ADMIN_EDITS.moved}`);
    expect(moved.depth).toBe(1);

    // A deleted category is not resurrected, and no second row takes its slug.
    const deleted = await row(ADMIN_EDITS.deleted);
    expect(deleted.deletedAt).not.toBeNull();
    expect(deleted.isActive).toBe(false);

    // A removed attribute link stays removed; a retuned attribute keeps its flags.
    const pillows = await row(ADMIN_EDITS.unlinkedFrom);
    const packSize = await prisma.attribute.findUniqueOrThrow({
      where: { code: ADMIN_EDITS.unlinkedAttribute },
    });
    expect(
      await prisma.categoryAttribute.count({
        where: { categoryId: pillows.id, attributeId: packSize.id },
      }),
    ).toBe(0);
    const retuned = await prisma.attribute.findUniqueOrThrow({
      where: { code: ADMIN_EDITS.retunedAttribute },
    });
    expect(retuned.isFilterable).toBe(false);
    expect(retuned.position).toBe(REORDERED_POSITION);
  });

  it('keeps retuned tax classes, their single default and a deleted class as the admin left them', async () => {
    const byCode = (code: string) => prisma.taxClass.findUniqueOrThrow({ where: { code } });

    const retuned = await byCode(CONFIG_EDITS.retunedTaxClass);
    expect(retuned.rateBp).toBe(1250);
    expect(retuned.hsnCode).toBe('9999');
    expect(retuned.isDefault).toBe(true);
    expect((await byCode(CONFIG_EDITS.formerDefaultTaxClass)).isDefault).toBe(false);
    expect(await prisma.taxClass.count({ where: { isDefault: true, deletedAt: null } })).toBe(1);

    const deleted = await byCode(CONFIG_EDITS.deletedTaxClass);
    expect(deleted.deletedAt).not.toBeNull();
    expect(deleted.isActive).toBe(false);
  });

  it('keeps the default customer group, a retuned priority and a deleted group', async () => {
    const byCode = (code: string) => prisma.customerGroup.findUniqueOrThrow({ where: { code } });

    const retuned = await byCode(CONFIG_EDITS.retunedGroup);
    expect(retuned.isDefault).toBe(true);
    expect(retuned.priority).toBe(REORDERED_POSITION);
    expect((await byCode(CONFIG_EDITS.formerDefaultGroup)).isDefault).toBe(false);
    expect(await prisma.customerGroup.count({ where: { isDefault: true, deletedAt: null } })).toBe(
      1,
    );
    expect((await byCode(CONFIG_EDITS.deletedGroup)).deletedAt).not.toBeNull();
  });

  it('never re-adds a menu entry an admin deleted', async () => {
    expect(
      await prisma.navigationItem.count({ where: { id: { in: config.deletedNavItemIds } } }),
    ).toBe(0);

    for (const target of config.deletedNavTargets) {
      expect(
        await prisma.navigationItem.count({
          where: {
            menuId: target.menuId,
            ...(target.categoryId ? { categoryId: target.categoryId } : { url: target.url }),
          },
        }),
        `menu entry for ${target.categoryId ?? target.url}`,
      ).toBe(0);
    }
  });

  it('keeps setting values, edited and deleted synonyms, brands and a renamed collection', async () => {
    const setting = await prisma.appSetting.findUniqueOrThrow({
      where: { key: CONFIG_EDITS.setting },
    });
    expect(setting.value).toBe('7');

    const synonym = await prisma.searchSynonym.findUniqueOrThrow({
      where: { term: CONFIG_EDITS.editedSynonym },
    });
    expect(JSON.parse(synonym.synonymsJson)).toEqual(['couch']);
    expect(await prisma.searchSynonym.count({ where: { term: CONFIG_EDITS.deletedSynonym } })).toBe(
      0,
    );

    const repositioned = await prisma.brand.findUniqueOrThrow({
      where: { slug: CONFIG_EDITS.repositionedBrand },
    });
    expect(repositioned.position).toBe(REORDERED_POSITION);
    const deletedBrand = await prisma.brand.findUniqueOrThrow({
      where: { slug: CONFIG_EDITS.deletedBrand },
    });
    expect(deletedBrand.deletedAt).not.toBeNull();
    const unbranded = await prisma.product.findUniqueOrThrow({
      where: { id: config.unbrandedProductId },
    });
    expect(unbranded.brandId).toBeNull();

    const { from, to } = CONFIG_EDITS.renamedCollection;
    expect(await prisma.collection.count({ where: { slug: from } })).toBe(0);
    expect(await prisma.collection.count({ where: { slug: to } })).toBe(1);

    expect(
      await prisma.attributeGroup.count({ where: { code: config.deletedAttributeGroupCode } }),
    ).toBe(0);
  });

  it('keeps a setting edited through the admin services, value included (A-008)', async () => {
    const value = async (key: string) =>
      (await prisma.appSetting.findUniqueOrThrow({ where: { key } })).value;

    expect(await value('payment.split.enabled')).toBe(String(!money.splitEnabled));
    expect(await value('pricing.free_shipping_threshold_paise')).toBe(
      String(MONEY_EDITS.freeShippingThresholdPaise),
    );
  });

  it('keeps split, shipping, provider and pickup configuration as the admin left it (A-008)', async () => {
    const rule = await prisma.splitRule.findUniqueOrThrow({
      where: { code: MONEY_EDITS.retunedRule },
    });
    expect(rule).toMatchObject({ valuePaise: 150_000, recipientKey: 'PRIMARY' });
    expect(await prisma.splitRule.count({ where: { code: MONEY_EDITS.deletedRule } })).toBe(0);
    expect(
      await prisma.splitAccount.findUniqueOrThrow({ where: { key: MONEY_EDITS.renamedAccount } }),
    ).toMatchObject({ name: 'Workshop Partner A (renamed)', notes: 'Edited by an admin' });

    const { from, to } = MONEY_EDITS.rekeyedZone;
    expect(await prisma.shippingZone.count({ where: { code: from } })).toBe(0);
    expect(await prisma.shippingZone.count({ where: { code: to } })).toBe(1);
    expect(
      await prisma.shippingZone.findUniqueOrThrow({ where: { code: MONEY_EDITS.deletedZone } }),
    ).toMatchObject({ isActive: false, deletedAt: expect.any(Date) });

    expect(
      await prisma.shippingRate.findUniqueOrThrow({ where: { id: money.deletedRateId } }),
    ).toMatchObject({ isActive: false, deletedAt: expect.any(Date) });
    expect(
      await prisma.shippingRate.findUniqueOrThrow({ where: { id: money.disabledRateId } }),
    ).toMatchObject({ isActive: false, priority: 999, basePaise: 12_345 });
    const { zoneId, method, seededName } = money.renamedRate;
    expect(await prisma.shippingRate.count({ where: { zoneId, method, name: seededName } })).toBe(
      0,
    );

    const moved = await prisma.shippingPincode.findUniqueOrThrow({
      where: { pincode: MONEY_EDITS.movedPincode },
      include: { zone: true },
    });
    expect(moved.zone.code).toBe(MONEY_EDITS.movedToZone);
    expect(moved).toMatchObject({ codAvailable: false, etaMinDays: 9, etaMaxDays: 19 });
    expect(
      await prisma.shippingPincode.count({ where: { pincode: MONEY_EDITS.deletedPincode } }),
    ).toBe(0);

    expect(
      await prisma.shippingProvider.findUniqueOrThrow({
        where: { code: MONEY_EDITS.renamedProvider },
      }),
    ).toMatchObject({ name: 'Own fleet', notes: 'Edited by an admin' });
    expect(
      await prisma.pickupLocation.findUniqueOrThrow({ where: { code: MONEY_EDITS.pickup } }),
    ).toMatchObject({ name: 'Panvel warehouse', phone: '919820000099', pincode: '410206' });
  });

  it('keeps the positions and flags an admin set on seeded roles, folders, FAQ and help categories and stores (A-121)', async () => {
    // G1: every edit moved the value away from what the seed writes, so "kept" proves something.
    const { seeded } = presentation;
    for (const position of [
      seeded.rolePosition,
      seeded.folderPosition,
      seeded.faqCategoryPosition,
      seeded.helpCategoryPosition,
      seeded.storePosition,
    ]) {
      expect(position).not.toBe(REORDERED_POSITION);
    }
    expect(seeded.storeFlagship).toBe(false);

    const edits = PRESENTATION_EDITS;
    expect((await prisma.role.findUniqueOrThrow({ where: { code: edits.role } })).position).toBe(
      REORDERED_POSITION,
    );
    expect(
      (await prisma.mediaFolder.findFirstOrThrow({ where: { path: edits.mediaFolder } })).position,
    ).toBe(REORDERED_POSITION);
    expect(
      (await prisma.faqCategory.findUniqueOrThrow({ where: { slug: edits.faqCategory } })).position,
    ).toBe(REORDERED_POSITION);
    expect(
      (await prisma.helpCategory.findUniqueOrThrow({ where: { slug: edits.helpCategory } }))
        .position,
    ).toBe(REORDERED_POSITION);
    expect(
      await prisma.storeLocation.findUniqueOrThrow({ where: { slug: edits.repositionedStore } }),
    ).toMatchObject({ position: REORDERED_POSITION, isFlagship: true });
    expect(
      (await prisma.storeLocation.findUniqueOrThrow({ where: { slug: edits.formerFlagship } }))
        .isFlagship,
    ).toBe(false);
  });

  it('never brings back a seeded FAQ, article, testimonial, store or page an admin edited, renamed or deleted (A-121)', async () => {
    const edits = PRESENTATION_EDITS;

    expect(await prisma.faq.count({ where: { question: edits.editedFaq.to } })).toBe(1);
    expect(await prisma.faq.count({ where: { question: edits.editedFaq.from } })).toBe(0);
    expect(await prisma.faq.count({ where: { question: edits.deletedFaq } })).toBe(1);
    expect(await prisma.faq.count({ where: { question: edits.deletedFaq, deletedAt: null } })).toBe(
      0,
    );

    expect(await prisma.helpArticle.count({ where: { slug: edits.renamedArticle.to } })).toBe(1);
    expect(await prisma.helpArticle.count({ where: { slug: edits.renamedArticle.from } })).toBe(0);

    const { from, to } = edits.renamedTestimonial;
    expect(await prisma.testimonial.count({ where: { authorName: to } })).toBe(1);
    expect(await prisma.testimonial.count({ where: { authorName: from } })).toBe(0);
    expect(
      await prisma.testimonial.count({
        where: { authorName: edits.deletedTestimonial, deletedAt: null },
      }),
    ).toBe(0);

    expect(await prisma.storeLocation.count({ where: { slug: edits.renamedStore.to } })).toBe(1);
    expect(await prisma.storeLocation.count({ where: { slug: edits.renamedStore.from } })).toBe(0);

    expect(await prisma.page.count({ where: { slug: edits.renamedPage.to } })).toBe(1);
    expect(await prisma.page.count({ where: { slug: edits.renamedPage.from } })).toBe(0);
  });

  it('leaves a demo product, variant, link, spec, image and price rule as an admin left them (A-121 class)', async () => {
    const edits = DEMO_EDITS;

    expect(
      await prisma.product.findUniqueOrThrow({ where: { slug: edits.deletedProduct } }),
    ).toMatchObject({ status: 'ARCHIVED', deletedAt: expect.any(Date) });
    expect(
      await prisma.product.findUniqueOrThrow({ where: { slug: edits.retunedProduct } }),
    ).toMatchObject({ status: 'DRAFT', position: REORDERED_POSITION });
    expect(
      await prisma.productVariant.findUniqueOrThrow({ where: { sku: edits.deletedVariant } }),
    ).toMatchObject({ isActive: false, deletedAt: expect.any(Date) });

    expect(
      await prisma.productCategory.count({
        where: {
          product: { slug: edits.unlinkedProduct },
          category: { slug: edits.unlinkedCategory },
        },
      }),
    ).toBe(0);
    expect(
      await prisma.productAttributeValue.count({
        where: { product: { slug: edits.specProduct }, attribute: { code: edits.removedSpec } },
      }),
    ).toBe(0);
    expect(
      await prisma.productMedia.findUniqueOrThrow({ where: { id: demo.retunedMediaId } }),
    ).toMatchObject({ role: 'GALLERY', position: REORDERED_POSITION });

    expect(
      await prisma.priceAdjustment.findFirstOrThrow({ where: { name: edits.deletedAdjustment } }),
    ).toMatchObject({ isActive: false, deletedAt: expect.any(Date) });
    expect(
      await prisma.priceAdjustment.count({ where: { name: edits.renamedAdjustment.to } }),
    ).toBe(1);
    expect(
      await prisma.priceAdjustment.count({ where: { name: edits.renamedAdjustment.from } }),
    ).toBe(0);
  });

  it('leaves demo customers, their addresses, carts and wishlists as they were left (A-121 class)', async () => {
    const edits = DEMO_EDITS;

    expect(
      (await prisma.customer.findUniqueOrThrow({ where: { phone: edits.blockedCustomerPhone } }))
        .status,
    ).toBe('BLOCKED');
    expect(
      (await prisma.customer.findUniqueOrThrow({ where: { email: edits.deletedCustomer } }))
        .deletedAt,
    ).not.toBeNull();

    const owner = await prisma.customer.findUniqueOrThrow({ where: { email: edits.addressOwner } });
    const book = await prisma.address.findMany({ where: { customerId: owner.id } });
    expect(book.find((address) => address.label === 'Office')?.deletedAt).not.toBeNull();
    expect(book.find((address) => address.label === 'Home')?.line1).toBe(edits.editedLine1);
    expect(book.filter((address) => address.label === 'Office')).toHaveLength(1);

    const cart = await prisma.cart.findUniqueOrThrow({
      where: { id: edits.cart },
      include: { items: true },
    });
    const removedLine = await prisma.product.findUniqueOrThrow({
      where: { slug: edits.removedCartLine },
    });
    expect(cart.couponCode).toBeNull();
    expect(cart.items.length).toBeGreaterThan(0);
    expect(cart.items.filter((item) => item.productId === removedLine.id)).toEqual([]);

    const list = await prisma.wishlist.findUniqueOrThrow({
      where: { id: edits.wishlist },
      include: { items: true },
    });
    const removedItem = await prisma.product.findUniqueOrThrow({
      where: { slug: edits.removedWishlistItem },
    });
    expect(list.name).toBe(edits.renamedWishlist);
    expect(list.items.length).toBeGreaterThan(0);
    expect(list.items.filter((item) => item.productId === removedItem.id)).toEqual([]);
  });

  it('never brings back a demo banner, announcement or home page an admin changed (A-121 class)', async () => {
    const edits = DEMO_EDITS;

    expect(
      await prisma.banner.count({ where: { name: edits.deletedBanner, deletedAt: null } }),
    ).toBe(0);
    expect(await prisma.banner.count({ where: { name: edits.renamedBanner.to } })).toBe(1);
    expect(await prisma.banner.count({ where: { name: edits.renamedBanner.from } })).toBe(0);

    expect(demo.seededAnnouncement).not.toBe(edits.editedAnnouncement);
    expect(
      await prisma.announcementBar.count({ where: { message: edits.editedAnnouncement } }),
    ).toBe(1);
    expect(
      await prisma.announcementBar.count({ where: { message: demo.seededAnnouncement } }),
    ).toBe(0);

    // G1: the seed had built the home page, so an empty one after the re-seed proves something.
    expect(demo.seededHomeBlocks).toBeGreaterThan(0);
    const home = await prisma.page.findUniqueOrThrow({
      where: { slug: 'home' },
      include: { blocks: true },
    });
    expect(home.blocks).toEqual([]);
    expect(home.status).toBe('DRAFT');
  });

  it('still gives the untouched site map its seeded shape', async () => {
    const sofas = await prisma.category.findUniqueOrThrow({ where: { slug: 'sofas' } });
    expect(sofas.path).toBe('sofas');
    expect(sofas.depth).toBe(0);
    expect(sofas.kind).toBe('STANDARD');

    const contract = await prisma.category.findUniqueOrThrow({
      where: { slug: 'contract-based-work' },
    });
    expect(contract.kind).toBe('SERVICE');
    expect(contract.leadFormKey).toBe('contract-work');
  });

  it('created exactly one bootstrap admin from env, as an ordinary ADMIN', async () => {
    expect(asSeeded.roles).toEqual(['ADMIN']);
    expect(asSeeded.status).toBe('ACTIVE');
    expect(asSeeded.mustChangePassword).toBe(true);
    expect(asSeeded.name).toBe(env.ADMIN_SEED_NAME.trim());
    expect(await passwordService.verify(asSeeded.passwordHash, env.ADMIN_SEED_PASSWORD)).toBe(true);

    // Nobody is SUPER_ADMIN on a freshly seeded database.
    expect(superAdminHoldersAsSeeded).toBe(0);
  });

  it('leaves an existing bootstrap admin exactly as the operator left it', async () => {
    const after = await bootstrapAdmin();

    expect(after.id).toBe(asSeeded.id);
    expect(after.name).toBe(OPERATOR_RENAME);
    // Not re-granted ADMIN, and certainly not SUPER_ADMIN.
    expect(after.roles).toEqual(['CONTENT_MANAGER']);
    // The password was not reset back to ADMIN_SEED_PASSWORD's hash.
    expect(after.passwordHash).toBe(asSeeded.passwordHash);

    expect(await prisma.adminUser.count({ where: { email: BOOTSTRAP_EMAIL } })).toBe(1);
    expect(
      await prisma.auditLog.count({
        where: { action: 'CREATE', entity: 'AdminUser', entityId: asSeeded.id },
      }),
    ).toBe(1);
  });
});
