import { seedDemoEnabled } from '../src/config/env';
import { logger } from '../src/config/logger';
import { disconnectPrisma } from '../src/config/prisma';
import { categoryService, closeDrivers } from '../src/container';

import { seedSettings } from './seed/01-settings';
import { seedTaxClasses } from './seed/02-tax-classes';
import { seedAttributes } from './seed/03-attributes';
import { seedCategories } from './seed/04-categories';
import { seedCollections } from './seed/05-collections';
import { seedNavigation } from './seed/06-navigation';
import { seedDemoCatalog } from './seed/07-demo-catalog';
import { seedPermissions } from './seed/08-permissions';
import { seedRoles } from './seed/09-roles';
import { seedAdminUser } from './seed/10-admin-user';
import { seedDemoCustomers } from './seed/11-demo-customers';
import { seedMediaFolders } from './seed/12-media-folders';
import { seedBrands } from './seed/13-brands';
import { backfillCompleteness, seedInventory } from './seed/14-inventory';
import { seedPricingSettings } from './seed/15-pricing-settings';
import { seedCustomerGroups } from './seed/16-customer-groups';
import { seedShipping } from './seed/17-shipping';
import { seedCoupons } from './seed/18-coupons';
import { seedTierPrices } from './seed/19-tier-prices';
import { seedStorefrontSettings } from './seed/20-storefront-settings';
import { seedSearchSynonyms } from './seed/21-search-synonyms';
import { seedSearchIndex } from './seed/22-search-index';
import { seedCollectionMembership } from './seed/23-collection-evaluate';
import { seedDemoCarts } from './seed/25-demo-carts';
import { seedDemoAddresses } from './seed/26-demo-addresses';
import { seedDemoWishlists } from './seed/27-demo-wishlists';
import { seedSplitAccounts } from './seed/28-split-accounts';
import { seedSplitRules } from './seed/29-split-rules';
import { seedPaymentSettings } from './seed/30-payment-settings';
import { seedDemoOrders } from './seed/31-demo-orders';
import { seedShippingProviders } from './seed/32-shipping-providers';
import { seedFulfilmentSettings } from './seed/33-fulfilment-settings';
import { seedDemoFulfilment } from './seed/34-demo-fulfilment';
import { seedNotificationTemplates } from './seed/35-notification-templates';
import { seedCmsSettings } from './seed/37-cms-settings';
import { seedPages } from './seed/38-pages';
import { seedHomepage } from './seed/39-homepage';
import { seedBanners } from './seed/40-banners';
import { seedFaqs } from './seed/41-faqs';
import { seedHelpCenter } from './seed/42-help-center';
import { seedTestimonialsAndStores } from './seed/43-testimonials-stores';
import { seedMaintenanceTasks } from './seed/44-maintenance-tasks';
import { seedPageRevisions } from './seed/45-page-revisions';
import { log, prisma, rowCounts } from './seed/context';
import { backfillProductMediaUsage, purgeLegacySvgSeedMedia } from './seed/media-assets';

/**
 * Fully idempotent seed: run it as often as you like.
 *
 * Every structural step is CREATE-ONLY, deleted rows included: a re-run adds what is missing and
 * never rewrites, reorders, re-activates or resurrects a row an admin changed or removed. That
 * covers the catalog (tax classes, attributes, categories, collections, navigation, customer
 * groups, brands, synonyms), every setting (value and metadata), and the money and logistics
 * configuration (split accounts and rules, shipping zones, pincodes, ranges and rates, providers,
 * the pickup location; AUDIT A-008), the roles, the system media folders and pages, and the CMS
 * content (FAQ, help centre, testimonials, stores; A-121). Families the admin API hard-deletes or
 * lets the admin re-key, rename or rewrite are written once and remembered by a private `seed.*`
 * marker setting. Nothing is resynced: the one row that was, `address.indian_states`, is no longer
 * written (A-185: nothing read it - the states are `INDIAN_STATES` in shared/, which the server and
 * both clients use).
 * The demo steps (SEED_DEMO, development only) are create-only too (A-121): a demo product,
 * customer, address book, cart, wishlist, banner or home page an admin or a shopper changed stays
 * changed. Demo orders run the real checkout once each (PROJECT_CONTEXT §32).
 */

async function main(): Promise<void> {
  // The services the seed reuses share the API's logger; keep their dev SQL tracing out of the way.
  if (logger.level === 'debug' || logger.level === 'trace') logger.level = 'info';

  await seedSettings();
  await seedTaxClasses();
  await seedAttributes();
  const createdCategories = await seedCategories();
  const createdCollections = await seedCollections();
  await seedNavigation({ categories: createdCategories, collections: createdCollections });
  // Media folders must exist before the demo catalog uploads anything into them.
  await seedMediaFolders();
  // Pricing configuration is structural: the engine needs it with or without demo data.
  await seedPricingSettings();
  await seedCustomerGroups();
  await seedShipping();
  // Storefront page sizes, the popularity formula and query synonyms are structural too.
  await seedStorefrontSettings();
  await seedSearchSynonyms();
  // Payout accounts, the split policy and the payment switches are all structural too.
  await seedSplitAccounts();
  await seedSplitRules();
  await seedPaymentSettings();
  await seedShippingProviders();
  await seedFulfilmentSettings();
  // Templates are structural: an order placed on a fresh install must still be able to email.
  await seedNotificationTemplates();
  // One row per scheduled job (A-028): its lease, schedule and metric.
  await seedMaintenanceTasks();

  /*
   * CMS. Order matters: the homepage references FAQs and testimonials, so they exist first.
   * Content is structural, not demo data — a fresh install must have a privacy policy.
   */
  await seedCmsSettings();
  await seedFaqs();
  await seedHelpCenter();
  await seedTestimonialsAndStores();
  await seedPages();

  if (seedDemoEnabled) {
    await seedDemoCatalog();
    await purgeLegacySvgSeedMedia();
    await backfillProductMediaUsage();
    await seedBrands();
    await seedInventory();
    await backfillCompleteness();
    await seedCoupons();
    await seedTierPrices();
    const updated = await categoryService.recomputeProductCounts();
    log('demo-catalog', `${updated} category product counts refreshed`);

    // Membership first, then the index: collections feed the documents they appear in.
    await seedCollectionMembership();
    await seedSearchIndex();
  } else {
    log('demo-catalog', 'skipped (SEED_DEMO is off)');
  }

  await seedPermissions();
  await seedRoles();
  await seedAdminUser();

  if (seedDemoEnabled) {
    await seedDemoCustomers();
    // Carts, addresses and wishlists all hang off the demo customers and the demo catalog.
    await seedDemoAddresses();
    await seedDemoWishlists();
    await seedDemoCarts();
    // Orders come last: they run the real checkout against the mock payment driver.
    await seedDemoOrders();
    // Fulfilment runs LAST and drives the real services: shipments, a return, an NDR and a refund.
    await seedDemoFulfilment();

    // The homepage references real categories, collections and media, so it is built after them.
    await seedHomepage();
    await seedBanners();
  } else {
    log('demo-customers', 'skipped (SEED_DEMO is off)');
  }

  // D3: customers see a page's live revision, so every seeded page is given one, last of all.
  await seedPageRevisions();

  console.table(await rowCounts());
}

main()
  .catch((error) => {
    console.error('[seed] failed', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    // The services the seed reuses open the cache driver (a Redis socket that keeps the process alive).
    await closeDrivers();
    await prisma.$disconnect();
    await disconnectPrisma();
  });
