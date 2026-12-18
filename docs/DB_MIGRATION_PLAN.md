# Database migration plan — SQLite (now) → MySQL 8 (later)

> **D7.** This document is the contract for going live. It is written now, while the schema is two
> tables, so that later prompts never introduce anything that would make the move painful.

Nothing in this repository requires MySQL today. The local stack is **Node 20 + npm only** —
no Docker, no database server, no cloud credentials.

---

## 1. Why the move is cheap

The rules below are enforced from Prompt 1 onwards (see `docs/PROJECT_CONTEXT.md` §5):

| Rule                                                                          | What it prevents                                                                                               |
| ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| **D1** provider comes from `DATABASE_PROVIDER`                                | hand-editing the schema at go-live                                                                             |
| **D2** no Prisma `enum` — `String` + TS const unions in `shared/src/enums.ts` | provider-specific `ENUM` DDL and a migration per new value                                                     |
| **D3** no `Json` scalar — `String` + `jsonColumn<T>()`                        | SQLite stores JSON as TEXT while MySQL has a real JSON type; the two behave differently in filters and indexes |
| **D4** no `@db.*` native attributes, no fulltext, no generated columns        | DDL that SQLite cannot express (and vice versa)                                                                |
| **D5** money is `Int` **paise**                                               | float drift and `DECIMAL` precision differences                                                                |
| **D6** `id` cuid + `createdAt` / `updatedAt` (+ `deletedAt` on user data)     | reliance on auto-increment ids, which do not survive an export/import cleanly                                  |

### How D1 actually works

Prisma rejects `provider = env("DATABASE_PROVIDER")`
(_"a datasource must not use the env() function in the provider argument"_), so the value is applied
by **one** script instead:

```
backend/scripts/sync-prisma-provider.cjs
```

It reads `DATABASE_PROVIDER` (process env first, then `backend/.env`), validates it against
`sqlite | mysql`, and rewrites the single `provider = "..."` line in `prisma/schema.prisma`.
It runs automatically before `postinstall`, `db:generate`, `db:migrate`, `db:deploy` and `db:reset`,
so **you never edit the schema by hand** — you change the env var.

---

## 2. The switch, step by step

### Step 0 — before you start

```powershell
npm test                     # everything green on sqlite
npm run build                # everything compiles
```

Take a copy of `backend/prisma/dev.db` (it is the only source of local data).

### Step 1 — export the current data

```powershell
npm run db:export --workspace backend      # added in Prompt 17; writes backup/<timestamp>/*.json
```

The exporter walks every model through Prisma (not raw SQL), so it is provider-independent and the
JSON it writes is already in the shape the importer expects. Because of D3 and D5 there is nothing
to transform: JSON columns are already strings and money is already an integer.

### Step 2 — point the app at MySQL

Edit `backend/.env` only:

```dotenv
DATABASE_PROVIDER=mysql
DATABASE_URL="mysql://clearwood:<password>@127.0.0.1:3380/clearwood"
```

Port **3380** is the reserved MySQL port (`docs/PROJECT_CONTEXT.md` §4).
Create the database with `utf8mb4` / `utf8mb4_unicode_ci`:

```sql
CREATE DATABASE clearwood CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
```

### Step 3 — regenerate the migrations

SQLite migration SQL is not portable, so the migration history is rebuilt once for MySQL:

```powershell
cd backend
node scripts/sync-prisma-provider.cjs      # writes provider = "mysql" into schema.prisma
# archive the sqlite history, then start a MySQL one
git mv prisma/migrations prisma/migrations-sqlite-archive
npx prisma migrate dev --name init_mysql
```

`prisma migrate dev` now produces MySQL DDL from the _same_ `schema.prisma` — no model changes are
needed, which is the entire point of D2–D6.

> On the production host use `npx prisma migrate deploy` (never `migrate dev`).

### Step 4 — import the data

```powershell
npm run db:import --workspace backend -- --from backup/<timestamp>
```

The importer upserts by `id`, so it is idempotent and can be re-run after a failure.

### Step 5 — verify

```powershell
npm run db:seed          # idempotent; tops up any missing AppSetting rows
npm run build
npm start --workspace backend
```

Then check:

- `GET /ready` → `dependencies.database.driver` is **mysql** and `status` is **up**
- `GET /api/v1/version` → `drivers.db` is **mysql**
- `GET /api/v1/settings/public` → the same key/value map as before the move
- row counts per table match the export manifest

### Step 6 — roll back if needed

Set `DATABASE_PROVIDER=sqlite` and `DATABASE_URL="file:./dev.db"`, restore
`prisma/migrations-sqlite-archive`, run `npx prisma generate`. The application code is untouched, so
a rollback is a config change too.

---

## 3. The other three switches (same shape, same day)

| Concern  | Change                                                                  | Extra work                                                                                                                                                                                             |
| -------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Cache    | `CACHE_DRIVER=redis`, `REDIS_URL=redis://:PASSWORD@127.0.0.1:6380/0`    | none - the Redis driver ships (Redis foundation prompt). It also moves rate-limit counters into Redis. Setup, failure behaviour and how to clear the cache safely: `infra/README.md` §2b               |
| Storage  | `STORAGE_DRIVER=s3` + `AWS_*` / `S3_*` keys                             | implement `backend/src/drivers/storage/s3.storage.ts`, then copy `backend/storage/uploads/**` to the bucket preserving keys — `normaliseStorageKey()` guarantees the keys are identical across drivers |
| Mail     | `MAIL_DRIVER=smtp` + `SMTP_*` keys                                      | implement `backend/src/drivers/mail/smtp.mail.ts`                                                                                                                                                      |
| Payments | `PAYMENT_DRIVER=razorpay` + `RAZORPAY_ENABLED=true` + `RAZORPAY_*` keys | Shipped in Prompt 9A, ON HOLD. Env validation refuses to start without `RAZORPAY_ENABLED=true`, the key id, secret and webhook secret, and without a second linked account when `SPLIT_ENABLED=true`   |

Env validation (`backend/src/config/env.ts`) enforces that each driver's keys are present **only when
that driver is selected**, so none of this blocks local development today.

---

## 4. Things that must never enter the schema

Later prompts will be tempted by these. Do not use them:

- `enum` blocks — use `String` + `shared/src/enums.ts`
- `Json` scalar — use `String` + `jsonColumn<T>()`
- `@db.Text`, `@db.VarChar(n)`, `@db.Decimal(p,s)` and friends
- `Decimal` / `Float` for money — integer paise only
- MySQL fulltext indexes or generated columns (search arrives in Prompt 7 built on portable columns)
- auto-increment integer primary keys

## 4a. `20260923090000_catalog_integrity` (Prompt 3)

Adds `Product.deletedSlug`, `ProductVariant.defaultMark` / `combinationKey`,
`ProductCategory.primaryMark` and `ProductMedia.primaryMark`, four unique indexes and three CHECK
constraints (PROJECT_CONTEXT §43). It remediates existing data **before** creating them, in one
forward-only file, so `prisma migrate deploy` succeeds on a database that already violates them:

1. deleted variants lose `isDefault`; per product the first default by `(position, id)` is kept;
2. the same for primary categories; extra PRIMARY images become `GALLERY`;
3. `combinationKey` is backfilled for live variants; if two share a combination, only the first
   by `(position, id)` gets the key (the others stay NULL and remain sellable);
4. soft-deleted products get `slug = 'deleted-{id}'`, the original kept in `deletedSlug`.

Before deploying, back up and review what step 3 will leave unkeyed:

```sql
SELECT productId, GROUP_CONCAT(id ORDER BY position, id) AS variants
FROM (
  SELECT v.productId, v.id, v.position,
    SHA2(GROUP_CONCAT(CONCAT(a.attributeId, '=', a.attributeValueId)
      ORDER BY a.attributeId COLLATE utf8mb4_bin SEPARATOR '&'), 256) AS k
  FROM ProductVariant v JOIN VariantAttributeValue a ON a.variantId = v.id
  WHERE v.deletedAt IS NULL GROUP BY v.id
) keyed
GROUP BY productId, k HAVING COUNT(*) > 1;
```

`tests/catalog-integrity-migration.test.ts` applies the migration to a scratch database seeded
with every violation and asserts the result; the key it computes in SQL matches
`combinationKeyOf()` in TypeScript.

## 4b. `20260924090000_product_listing_index` (Prompt 4)

Creates `ProductListingIndex` (one row per ACTIVE product: the DEFAULT customer group's price
range, `computedAt`; unique `productId`, FK with `ON DELETE CASCADE`) and backfills it from the
existing `SearchDocument` prices, so the storefront keeps its price order across the deploy.
Products without a document list at their base price until priced. After deploying, run one full
reindex (`POST /api/v1/admin/search/reindex?entityType=PRODUCT`), which rebuilds this index first
and then copies the prices into the search documents. Rollback is `DROP TABLE ProductListingIndex`
plus the previous build: nothing else references the table.

## 4c. `20260924120000_maintenance_task` and `20260924130000_product_listing_attribute` (Prompt 5)

- `MaintenanceTask`: one row per periodic job (lease owner and expiry, watermark, durable rebuild
  request, last run). No rows are seeded; the listing reconciler creates its own. Rollback:
  `DROP TABLE MaintenanceTask` with the previous build.
- `ProductListingAttribute`: one row per (product, attribute value) the listing filters and counts
  on, unique `(productId, attributeId, attributeValueId)`, index `(attributeValueId, productId)`,
  FKs to Product, Attribute and AttributeValue with `ON DELETE CASCADE`. Backfilled from specs
  plus active-variant options for every product that has a listing index row, so attribute filters
  and facets are unchanged across the deploy. Index names are explicit: MySQL caps identifiers at
  64 characters and the generated unique name was 67. Rollback: `DROP TABLE ProductListingAttribute`
  with the previous build (the listing read specs and variants directly).
- After deploying, nothing has to be run by hand: the first reconcile pass (within
  `LISTING_RECONCILE_INTERVAL_SECONDS`) re-prices whatever changed since the oldest index row.
  `npm run listing:reconcile --workspace backend` runs one pass on demand.

Engine version 2 (`PRICING_ENGINE_VERSION=2`) is a behaviour change, not a schema change: orders
keep their frozen breakdowns and the version they were priced with. Engine version 3 (Phase 3,
A-076, lead decision D1: CGST and SGST each on the taxable value, half-up) is the same kind of
change: orders priced by 2 keep their stored heads, which refunds and credit notes read as stored.
Set `PRICING_ENGINE_VERSION=3` in every environment's `.env` when deploying it (it is the label
breakdowns carry).

## 4d. `20260924150000_catalog_management` (catalog management phase)

Additive only; every new column means "not configured" when NULL, so no backfill runs.

- `Category.leadFormKey VARCHAR(64)` - the enquiry form a category offers (contract work).
- `AttributeValue.description VARCHAR(1000)` - option text shown in the PDP option matrix.
- `Product.featuredUntil DATETIME(3)` + index, `Product.badgeText VARCHAR(64)`,
  `Product.badgeColor VARCHAR(16)` - time-boxed featuring and an admin-written badge.
- `Collection.imageMediaId VARCHAR(64)` - the tile image (the banner stays the page header);
  tracked in `MediaUsage` as `COLLECTION_IMAGE`.
- `Enquiry` - project / quote requests (formKey, contact, context ids, `detailsJson` per D3,
  workflow status, assignee, admin note, `version`, soft delete). Plain id columns, no FKs: a
  deleted category or product must never delete a customer's request. Indexes: `(status,
createdAt)`, `(formKey, createdAt)`, `(categoryId)`, `(assignedToId, status)`.

Settings, not schema: `catalog.new_arrival_days` (30) and `catalog.badges` (JSON) are seeded as
AppSetting rows and edited through `PUT /api/v1/admin/catalog/settings`.

After deploying, nothing has to be run by hand. The seed is now create-only for categories,
attributes, collections and navigation items, so re-running it on a live database only adds the
new taxonomy groups (49 categories, 4 attributes) and never rewrites an admin's edits. Rollback:
the previous build ignores the new columns; `DROP TABLE Enquiry` and the five `DROP COLUMN`s undo
the schema.

## 4e. Catalog hardening (Prompt 6) - no migration

No schema change. `prisma validate`, `prisma migrate status` and a `migrate diff` of the migration
history against the schema on a shadow database agree. Deploy-relevant behaviour only:

- Relation types are codes in `ProductRelation.type` (VARCHAR 191); the new ones need no DDL.
- The seed is create-only for tax classes, customer groups, brands and synonyms too, and no longer
  re-adds a deleted navigation item. The first deploy of this build writes one private AppSetting,
  `seed.search_synonyms` (group `seed`); on a database seeded before it, existing synonyms are
  kept and only the marker is written.
- Known scale item, not needed at 1,000 products: the reconciler's `catalogWrittenSince` probe
  scans `updatedAt` on Product, ProductVariant, ProductCategory, ProductAttributeValue and
  Category without an index. At a much larger catalog, add `@@index([updatedAt])` to those five
  (a separate, additive migration).

## 4f. `20260925100000_import_job_checksum` (admin backend fixes)

Additive only: `ImportJob.fileChecksum CHAR(64) COLLATE utf8mb4_bin NULL`, the sha256 of the
file a dry run validated (registered in `caseSensitiveColumns.ts` like every other digest). `POST /admin/catalog/import/jobs/{id}/commit` refuses any other bytes with
409 `IMPORT_FILE_MISMATCH`. No backfill: a job created before the column has NULL and must be
validated again before it can be committed. Rollback: the previous build ignores the column;
`ALTER TABLE ImportJob DROP COLUMN fileChecksum` undoes it.

## 4g. `20261205090000_order_guest_contact_index` (production program Phase 1, AUDIT A-005)

Additive only: `Order_guestEmail_idx` on `Order(guestEmail)` and `Order_guestPhone_idx` on
`Order(guestPhone)`. No column or data changes. "First order" and "once per customer" recognise a
guest by the contact given at checkout, so every guest checkout quote and every coupon reservation
looks up earlier orders by `guestEmail` or `guestPhone` (OR'd with `customerId`, which already has
an index); without these two indexes each of those lookups scans the Order table.

- Online safety: MySQL 8 builds a secondary index in place (`ALGORITHM=INPLACE, LOCK=NONE`), so
  orders keep being written during `prisma migrate deploy`; the build reads the table once.
- After deploying, nothing has to be run by hand.
- Rollback: the previous build does not use the indexes;
  `` DROP INDEX Order_guestEmail_idx ON `Order` `` and
  `` DROP INDEX Order_guestPhone_idx ON `Order` `` undo it.

## 4h. `20261206090000_category_listing_count` (production program Phase 2, AUDIT A-104, BC-12)

Additive only: `Category.listingCountCache INT NULL` - the distinct live products a category's own
listing shows (itself and its live descendants), written by the count refresh beside
`productCountCache` and exposed as `listingCount` on tree nodes and landing children.

- Online safety: MySQL 8 adds a nullable column at the end of the table in place
  (`ALGORITHM=INSTANT`); reads and writes continue during `prisma migrate deploy`. No backfill
  runs in the migration.
- After deploying, nothing has to be run by hand: NULL means "not counted yet", and the first
  listing reconcile pass (within `LISTING_RECONCILE_INTERVAL_SECONDS`, or the next
  `npm run listing:reconcile` where the timer is off) counts every category. Until then the API
  answers `listingCount` with the category's `productCountCache`.
- Rollback: the previous build ignores the column; `ALTER TABLE Category DROP COLUMN
listingCountCache` undoes it.

## 4i. `20261206100000_public_settings_contract` (production program Phase 2, AUDIT A-147)

Data only, no schema change. The seed never rewrites an existing setting (A-008), so an install
seeded before the fix is repaired by this migration: every `AppSetting.valueType` stored as
`INT`/`INTEGER`, `BOOL`/`BOOLEAN`, `STRING` or `JSON` becomes `number`, `boolean`, `string` or `json`
(the names `setting.service` decodes - the fulfilment seed had written `INT`, so
`fulfilment.return_window_days` reached the storefront as `"7"`), and the retired public setting
`site.free_shipping_threshold` is deleted (the pricing engine reads
`pricing.free_shipping_threshold_paise`).

- Online safety: a handful of single-row updates and one delete on `AppSetting` (tens of rows);
  nothing waits on them.
- After deploying, nothing has to be run by hand. The settings cache (60 s) serves the old answer
  until it expires.
- Idempotent: running it again changes nothing (`tests/settings-contract-migration.test.ts`).
- Rollback: the previous build reads the canonical type names too, so nothing needs undoing; to
  restore the retired key, insert it again with `valueType` `number` and `isPublic` true.

## 4j. `20261206110000_checkout_session_order_number` (production program Phase 2, BC-30)

Additive: `CheckoutSession.orderNumber VARCHAR(191) NULL`, written together with `orderId` when a
placement links its order (`checkoutSessionRepository.linkOrder`), so `GET /checkout/{sessionId}`
answers `orderNumber` with no second statement. The migration backfills every session already
linked from its order; an order number never changes, so the copy cannot go stale.

- Online safety: MySQL 8 adds the nullable column in place (`ALGORITHM=INSTANT`); the backfill is
  one `UPDATE ... JOIN` over sessions that placed an order (one row per order), which takes row
  locks on those sessions only.
- After deploying, nothing has to be run by hand.
- Rollback: the previous build ignores the column (it never reads it);
  `ALTER TABLE CheckoutSession DROP COLUMN orderNumber` undoes it.

## 4k. `20261206120000_customer_admin_directory` (production program Phase 2, AG-1)

Additive: `Customer.version INT NOT NULL DEFAULT 0` (the optimistic lock the admin's block and
unblock check), `Customer.statusReason VARCHAR(500) NULL` and `Customer.statusChangedAt DATETIME(3)
NULL` (why and when an admin last changed the status), and two indexes, `Customer_name_idx` on
`Customer(name)` and `Customer_createdAt_idx` on `Customer(createdAt)`, so the admin directory
(`GET /admin/customers`) never scans the table.

- Online safety: MySQL 8 adds the three columns in place (`ALGORITHM=INSTANT`; the default fills
  `version` for every row without rewriting the table) and builds both indexes in place
  (`ALGORITHM=INPLACE, LOCK=NONE`), so customers keep signing in and checking out during
  `prisma migrate deploy`.
- After deploying, nothing has to be run by hand.
- The plans, from `tests/admin-customers.test.ts` (3,000 extra customers, `ANALYZE TABLE` first, so
  the optimizer plans as it would at shop size), MySQL 8:

  | Request                                     | type          | key                                     | rows | Extra                                    |
  | ------------------------------------------- | ------------- | --------------------------------------- | ---- | ---------------------------------------- |
  | `?q=meera@...` (email from its start)       | `range`       | `Customer_email_key`                    | 1    | Using index condition                    |
  | `?q=98200...` (phone, with and without 91)  | `range`       | `Customer_phone_key`                    | 2    | Using index condition                    |
  | `?q=Meera` (name or email from its start)   | `index_merge` | `Customer_name_idx, Customer_email_key` | 2    | sort_union; filesort of the matches only |
  | no `q` (newest first, `createdAt, id` DESC) | `index`       | `Customer_createdAt_idx`                | 20   | Backward index scan                      |

  The newest-first tiebreak runs in the sort's own direction (`id DESC`): the shared `orderBy`
  helper's `id ASC` would mix directions and force a filesort over every customer.

- Rollback: the previous build ignores the columns and the indexes; `ALTER TABLE Customer DROP
COLUMN version, DROP COLUMN statusReason, DROP COLUMN statusChangedAt`, `` DROP INDEX
Customer_name_idx ON `Customer` `` and `` DROP INDEX Customer_createdAt_idx ON `Customer` `` undo
  it.

## 4l. `20261206140000_payment_attempts` (production program Phase 3, AUDIT A-014)

Additive: one index, `Payment_providerOrderId_idx` on `Payment(providerOrderId)`. A Razorpay order
can carry several payment attempts, and every attempt now has its own `Payment` row (found or made
by `paymentRepository.attemptFor`, keyed by the existing unique `(provider, providerPaymentId)`);
webhooks, verify and reconciliation find an order's attempts by the Razorpay order id, which had no
index.

- Online safety: MySQL 8 builds a secondary index in place (`ALGORITHM=INPLACE, LOCK=NONE`), so
  checkout and webhooks keep writing payments during `prisma migrate deploy`.
- Existing rows are untouched: an order's placement row stays its first attempt, and a later
  attempt adds a row.
- After deploying, nothing has to be run by hand.
- Rollback: `DROP INDEX Payment_providerOrderId_idx ON Payment` (the code still works, scanning).

## 4m. `20261206150000_order_payment_check` (production program Phase 3, AUDIT A-015)

Additive: `Order.paymentCheckAt DATETIME(3) NULL`, when reconciliation next asks Razorpay about an
unpaid order that is still waiting for a payment (one authorised, or a failed attempt still inside
its capture window). The sweep takes due orders never checked first (NULL, meaning "at
`expiresAt`"), then the longest-waiting, so orders waiting on Razorpay never fill every bounded
batch and crowd out the rest.

- Online safety: MySQL 8 adds a nullable column with no default in place (`ALGORITHM=INSTANT`);
  existing rows read NULL, which is what they mean today.
- No index: the sweep selects `status = 'PENDING_PAYMENT' AND expiresAt < ?` on the existing
  `Order_status_expiresAt_idx`, and the check time only orders those few rows.
- After deploying, nothing has to be run by hand.
- Rollback: ``ALTER TABLE `Order` DROP COLUMN paymentCheckAt`` (the previous release never reads it).

## 4n. `20261206160000_transfer_intents` (production program Phase 3, AUDIT A-018, A-163)

Additive: `PaymentTransfer.attempt INT NOT NULL DEFAULT 1` (which send of a leg; the Razorpay
transfer carries it in its notes, so a read-back finds the transfer that attempt made),
`PaymentTransfer.sentAt DATETIME(3) NULL` (when the request carrying the leg was sent; NULL is an
intent not sent yet) and `TransferReversal.attemptedAt DATETIME(3) NULL` (when a reversal was last
sent; one with no answer is read back after it). One data statement: every transfer recorded
before this release was recorded after its request was sent, so existing rows get
`sentAt = createdAt`.

- Online safety: MySQL 8 adds the three columns in place (`ALGORITHM=INSTANT`); the UPDATE touches
  PaymentTransfer rows only (online payment has never been on, so outside development there are
  none) and locks each row briefly.
- No index: the sweep reads unsettled legs through the existing `PaymentTransfer_status_idx`.
- After deploying, nothing has to be run by hand.
- Rollback: drop the three columns (the previous release never reads them). Before rolling back,
  move any leg this release left `PENDING` with no `providerTransferId` to `FAILED` by hand, so the
  previous release's retry can send it; it has no other way to reach such a leg.

## 4o. `20261206170000_job_runner` (production program Phase 3, AUDIT A-028)

Additive, on `MaintenanceTask` (one row per scheduled job, seeded create-only by
`prisma/seed/44-maintenance-tasks.ts`): `nextRunAt DATETIME(3) NULL` (a scheduled job is not run
again before it, so it runs once per interval however many runners offer it), and the per-run
metric `lastDurationMs INT NULL`, `lastResultJson TEXT NULL` (a short JSON summary of what the run
did) and `failCount INT NOT NULL DEFAULT 0`.

- Online safety: MySQL 8 adds the four columns in place (`ALGORITHM=INSTANT`); existing rows read
  NULL and 0, which means "due now, never measured".
- After deploying: start `clearwood-worker` with the API (`pm2 start infra/ecosystem.config.cjs`
  starts both); nothing has to be run by hand. The seed adds the job rows on its next run, and the
  worker would create a missing row itself.
- Rollback: drop the four columns (the previous release never reads them); stop the worker first.

## 4p. `20261206180000_webhook_redrive` (production program Phase 3, AUDIT A-033)

Additive, on `WebhookEvent`: `nextAttemptAt DATETIME(3) NULL` (a FAILED event is not re-driven
before it: 1, 4, 16, 64 … minutes after each attempt, at most 6 hours; NULL means due now, or no
attempt left), `providerCreatedAt DATETIME(3) NULL` (Razorpay's own `created_at` for the event)
and `readBackFirst BOOLEAN NOT NULL DEFAULT false` (decided once, on acceptance: the delivery came
more than `WEBHOOK_REPLAY_WINDOW_MINUTES` after Razorpay created it, so it is processed from the
entity's current state read back from Razorpay). The re-driver's query is served by the existing
`(status, receivedAt)` index: the statuses it reads (RECEIVED, FAILED, PROCESSING) are a small
slice of the table.

- Online safety: MySQL 8 adds the three columns in place (`ALGORITHM=INSTANT`); existing rows read
  NULL, NULL and false — what an event accepted by the previous release means.
- After deploying: `clearwood-worker` must run (the `webhook-processing` job processes what the
  route stores). Events the previous release left RECEIVED, FAILED or PROCESSING are picked up by
  the re-driver within one interval; nothing has to be run by hand.
- Rollback: stop the worker, then drop the three columns. The previous release processes inline
  again and ignores events this one left RECEIVED: replay them from the admin (or deliver them
  again from the Razorpay Dashboard) before rolling back.

## 4q. `20261206190000_order_follow_up` (production program Phase 3, AUDIT A-029)

Additive, on `Order`: `confirmedPaymentId VARCHAR(64) NULL` (the payment whose capture confirmed
the order, written in the confirmation's transaction; the one its Route transfers are made from),
`followUpAt DATETIME(3) NULL` (the confirmation's follow-up steps - holds, transfers, the
confirmation email - are due from then; while a runner holds them, the end of its lease; NULL when
done), `followUpAttempts INT NOT NULL DEFAULT 0` and `followUpError VARCHAR(1000) NULL` (the last
failure, for staff), and the index `Order_followUpAt_idx` (the `order-follow-up` job reads only the
few orders whose steps are due).

- Online safety: MySQL 8 adds the four columns in place (`ALGORITHM=INSTANT`) and builds the index
  online (`LOCK=NONE`); existing orders read NULL, NULL, 0 and NULL: nothing is due. No backfill:
  an order confirmed by the previous release keeps `confirmedPaymentId` NULL, which nothing needs
  (its transfers were made inline then).
- After deploying: `clearwood-worker` must run; it sends what follows each new confirmation within
  one interval (15 s).
- Rollback: stop the worker, run `npm run job -- order-follow-up` once more so no order is left
  due (or list `followUpAt IS NOT NULL` and retry their transfers from the admin), then drop the
  index and the four columns. The previous release confirms inline again.

## 4r. `20261207090000_drop_env_only_settings` (production program Phase 3, AUDIT A-037)

Data only, no schema change: deletes the `AppSetting` row `order.number_prefix`. The order number
prefix is env-only (`ORDER_NUMBER_PREFIX`: every order number is validated against it, so it can
never change at runtime); the seed used to copy it into a row nothing read and an admin could take
for a setting. The seed no longer writes it. Every payment setting that stays a row is now read
where it acts (A-037), so after this release the admin's values, not the env, are in effect.

- Online safety: one row deleted by its unique key; nothing else is locked.
- After deploying: open `GET /api/v1/admin/payments/settings` once and confirm the values - COD
  switch, limit and fee, methods, hold, cancellation window, split - are the ones the shop wants:
  they now decide checkout. The env keys `COD_ENABLED`, `COD_MAX_ORDER_PAISE`, `COD_FEE_PAISE` and
  `CHECKOUT_HOLD_MINUTES` only seed a new install.
- Rollback: nothing to do for the row (the previous release never read it). The previous release
  reads the env again for COD and the hold.

## 4s. `20261207110000_guest_cod_limits` (production program Phase 3, AUDIT A-026, lead decision D2)

Additive: `Order.deviceId VARCHAR(64) NULL` (the guest's device - the session id of the signed cart
cookie the order was placed with; NULL when signed in) with `Order_deviceId_idx`, the index
`Order_ipAddress_placedAt_idx` (COD orders placed from one connection in 24 hours),
`CheckoutSession.contactVerifiedPhone VARCHAR(32) NULL` and `contactVerifiedAt DATETIME(3) NULL`
(the mobile number a one-time code confirmed for the session), and the table `CodGuard` (`keyHash
CHAR(64)` unique: a SHA-256 of a phone, email, device or connection a COD cap counts; a COD
placement locks the rows of its keys in its transaction before it counts, so racing placements for
one phone are counted one after another). The seed adds five create-only payment settings:
`payment.cod.max_open_per_phone` 2, `payment.cod.max_open_per_email` 2,
`payment.cod.max_open_per_device` 3, `payment.cod.max_per_ip_per_day` 5 and
`payment.cod.guest_verification` OFF.

- Online safety: MySQL 8 adds the columns in place (`ALGORITHM=INSTANT`), builds both indexes online
  (`LOCK=NONE`) and creates an empty table. Existing orders read `deviceId` NULL: they are counted
  per phone, email and connection, not per device. No backfill.
- Collation: `Order.deviceId` (a guest session id, like `Cart.sessionId`) and `CodGuard.keyHash` (a
  digest) are created `utf8mb4_bin`, so they compare bytes; both are in
  `src/db/caseSensitiveColumns.ts`, which `tests/collation.test.ts` and `npm run preflight` check
  against the live database. Prisma cannot express a column collation, so `schema.prisma` is silent
  about it.
- After deploying: run the seed (it creates the five settings, create-only), then check them in
  `GET /api/v1/admin/payments/settings`. Leave `codGuestVerification` OFF until a real OTP driver
  delivers codes: the API refuses OTP while `OTP_DRIVER=log` in production.
- Rollback: drop the table, the two indexes and the three columns; the previous release neither
  caps nor verifies. `CodGuard` rows hold nothing but hashes; delete any not used for 30 days at
  will (the purge is A-114, Phase 5).

## 4t. `20261207120000_cod_money` (production program Phase 3, AUDIT A-038, lead decision D3)

Additive: `Payment.collectedById VARCHAR(64) NULL` and `Payment.collectionReference VARCHAR(64)
NULL` (on a cash-on-delivery payment, the admin who recorded the cash as collected and the reference
they gave; `capturedAt` is when), and `Refund.payoutMethod VARCHAR(32) NULL` and
`Refund.payoutReference VARCHAR(64) NULL` (a cash-on-delivery refund paid by staff outside the
system: BANK_TRANSFER or UPI, and the UTR - never the customer's bank details). The seed adds the
create-only setting `payment.cod.collection_alert_days` 3 and the permission `payment.cod.collect`
(granted to SUPER_ADMIN and ADMIN by their role patterns).

- Online safety: MySQL 8 adds the four nullable columns in place (`ALGORITHM=INSTANT`); existing
  rows read NULL. No backfill: COD orders delivered before this release keep `paidPaise` 0 until
  staff record their cash (they are listed as COD_UNCOLLECTED once delivered more than three days).
- After deploying: run the seed (the setting and the permission), then record the cash of COD
  orders already delivered and collected (`POST /api/v1/admin/orders/{id}/cod-collected` with an
  Idempotency-Key).
- Rollback: drop the four columns. The previous release ignores recorded collections (their orders
  keep `paidPaise`) and cannot record offline COD refunds.

## 4u. `20261207130000_refund_tax_heads` (production program Phase 3, AUDIT A-036, A-075)

Additive: `RefundItem.cgstPaise`, `sgstPaise`, `igstPaise` (an item's tax per head, frozen when the
refund is requested - what its credit note prints); `Refund.shippingPaise`, `shippingCgstPaise`,
`shippingSgstPaise`, `shippingIgstPaise` and `roundingPaise` (the parts of the amount that are the
order's rather than a line's: with the items they add up to the amount); `OrderItem.refundedCgstPaise`,
`refundedSgstPaise`, `refundedIgstPaise` (a line's tax booked refunds gave back, per head); and
`Order.refundedShippingPaise`, `refundedRoundingPaise` (the delivery charge before its tax and the
rounding booked refunds gave back - each goes back once). All `INT NOT NULL DEFAULT 0`.

- Online safety: MySQL 8 adds every column in place (`ALGORITHM=INSTANT`). The backfill is four
  set-based UPDATEs over refund rows only (a few per order), safe to run with traffic.
- Backfill (best effort, refunds recorded before this release): an item's `taxPaise` is split by its
  order's treatment (IGST when the order charged IGST, else CGST = half rounded down, SGST the rest:
  the split those orders were priced with); a refund with items gets back the shipping and rounding
  its amount carries beyond them when that remainder is exactly the order's shipping, its rounding
  or both (anything else stays 0 and `refund_parts_sum_to_amount_*` names the refund); the per-head,
  shipping and rounding counters are rebuilt from the refunds already booked (PROCESSED and
  `capacityConfirmed`). Refunds without items (cancellations before this release, A-016 returns)
  keep no parts: their credit note is refused (422 CREDIT_NOTE_NOT_ISSUABLE, `details.reason`
  NO_PARTS); prepare one for an older cancellation refund by hand.
- Behaviour that follows from it: a goods refund returns the goods and their tax; the tax charged on
  the line's share of the delivery goes back with the delivery charge. A refund requested before
  this release and still waiting may therefore no longer fit its line when executed (409
  REFUND_LINE_EXCEEDED): reject it and request it again.
- Rollback: drop the columns. The previous release refunds a line's whole tax with the line and
  prints credit notes from a fresh half split again (A-036); refunds recorded meanwhile keep their
  amounts.

## 4v. `20261207140000_refund_withdrawn_units` (production program Phase 3, AUDIT A-078)

Additive: `RefundItem.withdrawnQty INT NOT NULL DEFAULT 0` - how many of an item's units had not
been put in a parcel when the refund was asked for. While the refund is live (requested through
processed) they are taken off the line's shipping, so a refund no longer has to move the order's
`status` to stop them shipping; a failed, rejected or cancelled refund gives them back. A return's
refund withdraws none.

- Online safety: MySQL 8 adds the column in place (`ALGORITHM=INSTANT`); the backfill is one
  set-based UPDATE over refund items, safe with traffic.
- Backfill: a live refund that is not a return's withdraws every unit of each line no live forward
  parcel carries. Before this release such a refund moved its order to PARTIALLY_REFUNDED or
  REFUNDED, which no parcel could leave, so those units never shipped; from this release the order
  can ship again (the state machine gives PARTIALLY_REFUNDED its fulfilment edges) and they must
  not. Lines a parcel carries keep 0.
- After deploying: run `npm run orders:refund-status --workspace backend` (a dry run listing orders
  whose `paymentStatus` disagrees with their booked refunds - a refund used to write it only when
  it could also move the status), then the same with `-- --apply`. It never changes `status`;
  existing orders keep the status they have.
- Rollback: drop the column. The previous release moves the status on every refund again (A-078)
  and ignores withdrawals; orders shipped meanwhile keep their parcels.

## 4x. `20261208110000_admin_jobs` (production program Phases 4–5, AUDIT A-132, lead decision D12)

Additive: the table `AdminJob`, one row per piece of long admin work the job runner does instead of
a request: `kind VARCHAR(64)`, `status VARCHAR(16)` (QUEUED, RUNNING, SUCCEEDED, FAILED;
`JOB_STATUSES`), `optionsJson TEXT`, `progressJson TEXT NULL`, `resultJson LONGTEXT NULL`,
`errorJson TEXT NULL`, `requestedById`, `queuedAt`, `startedAt` (the latest run), `finishedAt`,
`attempts`, the lease (`leaseOwner VARCHAR(191)`, `leaseExpiresAt`), `dedupeHash CHAR(64)` unique (a
SHA-256 of the kind and its canonical options while QUEUED or RUNNING, NULL once finished: the same
request twice queues once) and `runningKind VARCHAR(64)` unique (the kind while RUNNING: one run per
kind). Indexes `(status, queuedAt)` (the claim), `(kind, status, queuedAt)` and `(queuedAt)` (the
list).

- Online safety: one new, empty table; nothing before this release reads it. The previous release
  keeps working on the new schema (it never writes the table).
- Collation: `dedupeHash` is `utf8mb4_bin` and listed in `src/db/caseSensitiveColumns.ts`.
- After deploying: keep `clearwood-worker` running (its `admin-jobs` job runs the queue; it creates
  its `MaintenanceTask` row if the seed has not). Until it runs, a requested reindex stays PENDING
  and a queued commit QUEUED. No data step.
- Rollback: stop the worker, `DROP TABLE AdminJob`. A reindex queued but not run stays PENDING (run
  it again); an import whose commit was queued stays VALIDATED (commit it with its file through the
  synchronous route); files left in private `imports/` may be deleted.

## 4y. `20261208125000_cod_confirmation_template` (production program Phases 4–5, AUDIT A-183)

Data only: one `NotificationTemplate` row, `ORDER_CONFIRMED_COD` / `EMAIL` ("Order {{orderNumber}}
is confirmed. You pay {{amountDue}} when it is delivered."), the confirmation a cash-on-delivery
order gets instead of the payment one. It ships as a migration because a deploy runs migrations,
never the seed; every install runs it before seeding, so the seed does not repeat it.

- Create-only: `INSERT … SELECT … WHERE NOT EXISTS` on the unique (`event`, `channel`), so a row an
  admin already wrote is never touched and a second run does nothing.
- Online safety: one row; the previous release never sends the event, so it is inert until the new
  code runs.
- After deploying: nothing to run. The admin can reword it like any template.
- Rollback: `DELETE FROM NotificationTemplate WHERE event = 'ORDER_CONFIRMED_COD'`; the previous
  release sends COD orders no confirmation (as before).

## 4z. `20261208130000_outbox` (production program Phases 4–5, AUDIT A-129, lead decision D4)

Additive: the table `OutboxEvent`, one row per piece of work that follows a business write (a
search document, a cache drop and storefront revalidation, a category recount, a ProductStat
counter), written in that write's transaction and delivered after the commit:

- `topic VARCHAR(64)`, `aggregateType VARCHAR(40)`, `aggregateId VARCHAR(64)`, `payloadJson TEXT`
  (`jsonColumn`);
- `dedupeKey VARCHAR(191)` unique, `utf8mb4_bin` (it names a source row or a generated key);
- `workerOnly BOOLEAN` (the API's fast path never claims the row: a category move, a subtree above
  50 categories, a write that rebuilds more than 100 products' documents or prices);
- `status VARCHAR(16)` (PENDING, DONE, DEAD; `OUTBOX_STATUSES`), `attempts`, `nextAttemptAt`;
- the lease (`leaseOwner`, `leaseExpiresAt`), `lastError VARCHAR(1000)`, `deliveredAt`;
- indexes `(status, nextAttemptAt)` (the claim) and `(aggregateType, aggregateId)`.

Notes:

- Online safety: one new, empty table that the previous release neither reads nor writes. Until it
  is reloaded, the previous release keeps announcing its writes on its in-process bus, as before.
- Collation: `dedupeKey` is listed in `src/db/caseSensitiveColumns.ts`.
- After deploying: keep `clearwood-worker` running. Its `outbox-drain` job delivers what no API
  delivered after its response, the retries, and the worker-only rows; it creates its
  `MaintenanceTask` row if the seed has not. Check `SELECT status, COUNT(*) FROM OutboxEvent GROUP BY
status`: PENDING drains to about 0 within seconds; a DEAD row is listed under `outbox` on
  `GET /api/v1/admin/payments/attention`. No data step.
- Rollback: redeploy the previous release first. Drop the table only once no release writes it.
  Rows still PENDING are then lost work: run a full search reindex (`POST /api/v1/admin/jobs
{"kind":"search.reindex"}`) and let the listing reconciler rebuild prices.

## 4aa. `20261208200000_retention_indexes` (production program Phases 4–5, AUDIT A-114)

Additive: `CartEvent_createdAt_idx` and `LoginAttempt_createdAt_idx`, read only by the
`retention-purge` job, which deletes those rows by age.

- Online safety: MySQL 8 builds both in place without locking the tables (`ALGORITHM=INPLACE,
LOCK=NONE`); the previous release never reads them.
- After deploying: keep `clearwood-worker` running. It runs `retention-purge` hourly and
  `stuck-job-reaper` every 5 minutes, and creates their `MaintenanceTask` rows if the seed has not.
  The first runs work through the backlog 500 rows per statement and stop within 9 minutes;
  `npm run job --workspace backend -- retention-purge --force` runs one at once. Nothing by hand.
- Rollback: drop both indexes; the purge then scans those two tables.

## 4ab. `20261208210000_guest_wishlist_age_index` (production program Phases 4–5, AUDIT A-114)

Creates `Wishlist_customerId_updatedAt_idx` on (`customerId`, `updatedAt`), then drops
`Wishlist_customerId_idx`, which the new index's leftmost column replaces (for the customer foreign
key too). The purge finds a guest's lists by age through it (`customerId` NULL).

- Online safety: the create is in place without a lock and the drop is a metadata change; every
  query of the previous release by `customerId` uses the new index.
- After deploying: nothing to run.
- Rollback: create `Wishlist_customerId_idx` on (`customerId`) again, then drop the new index.

## 4ac. Fulfilment correctness (production program Phases 4–5, Part B; AUDIT A-041, A-043, A-085, A-088, A-090, UX-46) - no migration

No schema change. Deploy-relevant behaviour only:

- `RefundItem.withdrawnQty` (4v) gets a second writer. The move that voids a forward parcel (cancelled, back with us, lost) writes there the units it carried that live refunds already paid back, in its transaction under the order's lock. Existing rows are unchanged.
- A hand-arranged parcel's tracking link is stored in `Shipment.providerMetadataJson` (`jsonColumn`, key `trackingUrl`).
- Customer order messages are `OutboxEvent` rows with topic `notification.order`. An earlier release never claims that topic.
- Orders left SHIPPED or READY_TO_SHIP by an earlier RTO or LOST are re-derived the next time one of their parcels moves or a refund is booked. None changes at deploy.
- **After deploying:** run `npm run ndr:settle --workspace backend`. This is a dry run listing NDRs left OPEN, ACTION_REQUESTED or RTO on parcels already DELIVERED, RTO_DELIVERED, CANCELLED or LOST. Then run `npm run ndr:settle --workspace backend -- --apply`, and repeat while it prints `more: true`. A second run finds none. Exit 1 names failures in `failures`.
- **Rollback:** redeploy the previous release; there is nothing to undo in the schema.
  - Withdrawn units stay; the previous release reads them the same way.
  - Settled NDRs stay settled.
  - PENDING `notification.order` rows wait until this release returns. Delete them only if it will not return: `DELETE FROM OutboxEvent WHERE topic = 'notification.order' AND status = 'PENDING'`.
  - Tracking links stay in `providerMetadataJson`, where the previous release ignores them.

Also in Part B, no migration either: A-205 reads the order's history before a move to DELIVERED; A-206 changes how `npm run orders:refund-status` pages.

## 4ad. `20261209151200_retire_site_contact_settings` (production program Phases 4–5, B5; AUDIT A-185)

Data only. Where `site.contact_phone`, `site.whatsapp_number` or `site.support_email` is empty and
its old twin (`site.phone`, `site.whatsapp`, `site.email`) has a value, the value is copied over.
New installs no longer get the old keys; `GET /api/v1/settings/public` answers them as copies of
the CMS keys until Phase 8 removes them.

- **Online safety.** At most three single-row updates by unique key; idempotent
  (`settings-contract-migration.test.ts`).
- **After deploying.** Nothing. Emptying a CMS contact now removes it from the site (within the
  60 s settings cache).
- **Rollback.** Nothing to undo: the previous release reads the CMS key first; the old rows stay
  unread until Phase 8.
- **Name.** Written as `20261208131000_…` and renamed at landing so it sorts after
  `20261208210000_guest_wishlist_age_index`; only throwaway test databases applied the old name.

## 4ae. `20261209151300_pincode_range_version` (production program Phases 4–5, B6; AUDIT A-152)

Additive `ShippingPincodeRange.version INT NOT NULL DEFAULT 0`, the optimistic lock `PATCH` checks
(409 `STALE_RESOURCE`).

- **Online safety.** `ALGORITHM=INSTANT` on MySQL 8; the previous release never writes the column,
  and a range it edits keeps its version, which a later `PATCH` still checks.
- **After deploying.** Nothing.
- **Rollback.** `ALTER TABLE ShippingPincodeRange DROP COLUMN version`.
- **Name.** Written as `20261208132000_…` and renamed at landing (as 4ad).

## 4af. `20261209211400_sign_in_throttle` (production program Phases 4–5, D1; AUDIT A-020, lead decision D5)

Additive: the table `SignInThrottle` (`realm` VARCHAR(16): ADMIN, CUSTOMER, ADMIN:ALARM, CUSTOMER:ALARM; `accountKey` VARCHAR(64), the account id or `~` and a SHA-256 of an identifier no account has; `clientHash` CHAR(64) `utf8mb4_bin`, a SHA-256 of the limiter key, `*` on alarm rows; `clientLabel`; `failures`, `level`, `cooldownUntil`, `lastFailureAt`; unique (`realm`, `accountKey`, `clientHash`), index `updatedAt`), and `OtpChallenge.clientHash` CHAR(64) `utf8mb4_bin` NULL with an index (`clientHash`, `createdAt`). Both `clientHash` columns are in `caseSensitiveColumns.ts`.

- **Online safety.** A new empty table; `ALGORITHM=INSTANT` for the nullable column; the index is built online. The previous release neither reads nor writes either, and keeps locking accounts from its own columns (`failedLoginCount`, `lockedUntil`), which this release resets and no longer reads (they are dropped later, Phase 8).
- **After deploying.** Nothing: the hourly `retention-purge` keeps the table small.
- **Rollback.** `DROP TABLE SignInThrottle`; `DROP INDEX OtpChallenge_clientHash_createdAt_idx ON OtpChallenge`; `ALTER TABLE OtpChallenge DROP COLUMN clientHash`.
- **Name.** Written as `20261208160000_…`, then `20261208220000_…`; renamed at landing to sort after B5 – B6's migrations.

## 4ag. `20261209211500_otp_send_guard` (production program Phases 4–5, D1; AUDIT A-020, S3)

Additive: the table `OtpSendGuard` (`keyHash` CHAR(64) `utf8mb4_bin` unique, a SHA-256 of a destination or a client, never the number or address itself; index `updatedAt`). A one-time-code send locks its destination's and its client's rows in key order, then decides the budgets and the resend cooldown in a READ COMMITTED transaction.

- **Online safety.** A new empty table; the previous release never uses it.
- **After deploying.** Nothing (rows are written on demand and purged after a day without a send).
- **Rollback.** `DROP TABLE OtpSendGuard`.
- **Name.** Written as `20261208170000_…`, then `20261208221000_…`; renamed at landing (as 4af).

## 4ah. `20261210173400_return_pickup` (production program Phases 4–5, Part C, lead decision D2, AUDIT A-047)

Additive: `ReturnRequest.pickupBy VARCHAR(120) NULL` (who collects the goods: a courier's name, "our
van") and `ReturnRequest.pickupAt DATETIME(3) NULL` (when, UTC; a day given without a time is stored
as 00:00 IST), written only by `POST /api/v1/admin/returns/{returnNumber}/pickup`.

- Online safety: MySQL 8 adds both nullable columns in place (`ALGORITHM=INSTANT`); the previous
  release neither reads nor writes them, and existing returns read NULL (no collection recorded).
  Nothing to derive.
- After deploying: nothing to run.
- Rollback: redeploy the previous release, then `ALTER TABLE ReturnRequest DROP COLUMN pickupBy,
DROP COLUMN pickupAt`. Recorded collections are lost from the return (their audit rows keep them).

## 4ai. `20261210173500_refund_item_restocked_qty` (production program Phases 4–5, Part C, AUDIT A-165)

Additive: `RefundItem.restockedQty INT NOT NULL DEFAULT 0`, the units of a refund line put back on
sale, written only in the stock move's transaction with its RETURN ledger row
(`inventoryService.restockRefundItem`, predicated `restockedQty < qty`) or by a cancel that restocks
(A-039). `Refund.restockedAt` is now set only once every line with stock is back.

- Backfill, in the migration and idempotent: lines of refunds already marked restocked
  (`restockRequested = 1 AND restockedAt IS NOT NULL`) whose order line has a variant get
  `restockedQty = qty` (what the previous release took the mark to mean); a second run writes the
  same values. Made-to-order lines (no variant) keep 0.
- Online safety: `ALGORITHM=INSTANT` add; the backfill updates only restocked refunds' lines (few).
  The previous release never reads the column. A refund it restocks between the migration and the
  reload carries `restockedAt` with 0 on its lines: the new release reads such a refund as fully
  restocked (derived from `restockedAt`, `3e9c85c`) and never restocks a refund that carries it, so
  no post-deploy command is needed.
- After deploying: keep `clearwood-worker` running; its reconciliation run (`restocks` step) finishes
  any refund left short and the attention queue lists it until then (`REFUND_NOT_RESTOCKED`).
- Rollback: first resolve any `REFUND_NOT_RESTOCKED` entries (the previous release cannot finish
  them; each line's `restockedQty` says what went back), redeploy the previous release, then
  `ALTER TABLE RefundItem DROP COLUMN restockedQty`.

## 4aj. `20261211163800_tax_invoice_once` (production program Phases 4–5, Part C, AUDIT A-079)

Additive, on `OrderDocument`:

- `taxInvoiceOrderId VARCHAR(64) NULL`, unique — the order's id on its TAX_INVOICE, NULL on every
  other document, so an order has one tax invoice however its issues race (MySQL has no partial
  unique index; NULLs never collide).
- `dataJson MEDIUMTEXT NULL` — what the PDF prints (`InvoiceDocumentData` through `jsonColumn`),
  frozen in the issue's transaction; NULL on documents stored before this release.
- `checksum CHAR(64) NULL` (was NOT NULL), still `COLLATE utf8mb4_bin` (restated in the SQL; listed
  in `src/db/caseSensitiveColumns.ts`) — NULL until the PDF is stored after the issue's commit.

Notes:

- Online safety: one in-place rebuild of `OrderDocument` (one row per invoice or credit note) plus an
  in-place unique index, both without blocking writes (`ALGORITHM=INPLACE, LOCK=NONE`). The previous
  release keeps working during the deploy: it never reads the new columns, and writes `checksum` as
  before. It cannot read a row whose `checksum` is NULL; the new release leaves one NULL only between
  an issue's commit and the render that follows it in the same call.
- After deploying: `npm run documents:backfill-invoice-keys --workspace backend` (a dry run listing
  the invoices it would key and every order with two tax invoices), then the same with
  `-- --apply`, repeated while it prints `more: true`. It keys the earliest tax invoice of each order
  that has none keyed (one update fenced on the key being empty, 500 orders a batch, 10,000 a run);
  a second run keys nothing and changes nothing. An order whose key sits on a later tax
  invoice (two issues while a deploy reloaded) has the key moved to its earliest (one transaction
  fenced on both rows; listed under `moved`). An order listed under `duplicates` had two tax
  invoices issued, its invoice (the earliest) listed first: the accountant keeps it and cancels each
  other one with a credit note for its full value, prepared by hand (the credit-note route issues
  notes against refunds only). Exit 1 names failures. Correctness of new issues does not wait for it (they find
  unkeyed invoices too); the key is the backstop.
- Check: `SELECT COUNT(*) FROM OrderDocument WHERE checksum IS NULL` is 0 (or drains within
  seconds); a document whose PDF cannot be stored shows as a `document.render` row on the attention
  queue once DEAD.
- Rollback: first let the pending renders finish (`npm run job --workspace backend -- outbox-drain
--force` until the count above is 0), then redeploy the previous release. The schema can stay;
  to drop it: `DROP INDEX OrderDocument_taxInvoiceOrderId_key`, drop `taxInvoiceOrderId` and
  `dataJson`, and `MODIFY checksum CHAR(64) COLLATE utf8mb4_bin NOT NULL`. PENDING
  `document.render` / `notification.invoice` rows wait for this release; delete them only if it will
  not return (`DELETE FROM OutboxEvent WHERE topic IN ('document.render','notification.invoice') AND
status = 'PENDING'`).

## 4ak. `20261211174900_enquiry_erasure` (production program Phases 4–5, D6; AUDIT A-179, lead decision D8)

Additive: `Enquiry.anonymisedAt DATETIME(3) NULL` (when the person was removed from the enquiry:
account closure, the close of an enquiry of a closed account, or `RETENTION_ENQUIRY_MONTHS` after
its last change once CLOSED or SPAM), and three indexes: `Enquiry_customerId_idx` (closure and the
close path reach a customer's enquiries without a scan), `Enquiry_anonymisedAt_updatedAt_idx` (the
retention purge reads enquiries not yet anonymised by the age of their last change, and never reads
an anonymised one again) and `SearchQueryLog_customerId_idx` (closure deletes a customer's searches
without a scan).

- **Online safety.** `ALGORITHM=INSTANT` for the nullable column; the three indexes are built in
  place (`ALGORITHM=INPLACE, LOCK=NONE`). The previous release neither reads nor writes any of
  them, and NULL is true for every existing row: nothing was anonymised before.
- **After deploying.** Nothing by hand. The next hourly `retention-purge` anonymises the closed
  enquiries already past `RETENTION_ENQUIRY_MONTHS` (24), 500 a batch, one predicated statement
  each; `npm run job --workspace backend -- retention-purge --force` runs it at once. An account
  closed before this release keeps the person in its closed enquiries until they reach the
  retention (decision 5.7).
- **Rollback.** `DROP INDEX Enquiry_customerId_idx ON Enquiry`; `DROP INDEX
Enquiry_anonymisedAt_updatedAt_idx ON Enquiry`; `DROP INDEX SearchQueryLog_customerId_idx ON
SearchQueryLog`; `ALTER TABLE Enquiry DROP COLUMN anonymisedAt`. Anonymised enquiries stay
  anonymised (`[removed]`).

## 4al. `20261217184400_discount_rule_redemptions` (production program Phases 4–5, Part F; AUDIT A-272)

Additive: a new table `DiscountRuleRedemption`, one row per automatic discount rule an order's price
used (`ruleId`, `orderId`, `status` RESERVED, CONFIRMED or RELEASED, `confirmedAt`, `releasedAt`),
unique on (`ruleId`, `orderId`), indexed on (`orderId`, `status`), with a foreign key to
`DiscountRule` (ON DELETE CASCADE). Placement claims a use by a predicated increment of
`DiscountRule.usedCount` below `usageLimit` and records it here; confirmation keeps it; a release
hands it back once.

- **Online safety.** A new, empty table; the previous release neither reads nor writes it.
  `DiscountRule.usedCount` already exists and nothing wrote it before, so every rule starts this
  release with no uses counted.
- **After deploying.** Nothing by hand for the migration. Part F's other changes:
  `npm run job --workspace backend -- popularity-recompute --force` fills the popularity scores at
  once (otherwise the daily job does within a day, A-187); the categories' `listingCount` fills on
  the next listing-reconcile pass, or at once with `npm run listing:reconcile --workspace backend`
  (UX-54); `POST /api/v1/admin/jobs` `{"kind":"media.renditions.backfill"}` as a dry run, then with
  `"dryRun": false`, gives older images the new renditions (D9).
- **Rollback.** `DROP TABLE DiscountRuleRedemption` once no release writes it. `usedCount` then
  stops moving, as before; the uses counted meanwhile stay counted.

## 4am. `20261217184500_tier_price_version` (production program Phases 4–5, Part F; AUDIT A-275)

Additive: `TierPrice.version INT NOT NULL DEFAULT 0`, the tier price's optimistic lock. Every change
moves it; a change that sends the version it read is refused with 409 `STALE_RESOURCE` when another
came first (the field stays optional until the admin's final pass, Phase 8).

- **Online safety.** `ALGORITHM=INSTANT` (a column with a default, added last); existing rows start
  at 0; the previous release neither reads nor writes it.
- **After deploying.** Nothing.
- **Rollback.** `ALTER TABLE TierPrice DROP COLUMN version` once no release reads or writes it.

## 4an. `20261218025200_cms_page_publication` (production program Phases 4–5, Part G; AUDIT A-052, A-074, A-101, lead decision D3)

Written as `20261208163000_cms_page_publication`; renamed at landing so that it applies after
`20261217184500_tier_price_version` (R4). Additive: a page's rows become its draft, and customers
see the revision it points at.

- **`Page`** gets eight columns: `publishedRevisionId` and `scheduledRevisionId`, VARCHAR(64) NULL,
  with no foreign key (one back to `PageRevision` would make deletes between the two tables cycle);
  `liveSlug` VARCHAR(191) NULL, unique; `liveTitle` VARCHAR(255); `liveType` VARCHAR(64), indexed;
  `liveNoIndex` BOOLEAN; `liveAt` DATETIME(3); `scheduledSlug` VARCHAR(191), indexed.
- **`PageBlock.version`** INT NOT NULL DEFAULT 0, the block's optimistic lock (A-074).
- **`PageRevision.contentHash`** CHAR(64) `utf8mb4_bin` NULL, the sha256 of the revision's
  canonical snapshot.
- **Online safety:** MySQL 8 adds every column in place (`ALGORITHM=INSTANT`) and builds the three indexes online (`LOCK=NONE`). The unique index is built over NULLs only. The previous release reads none of the new columns.
- **Collation:** `contentHash` is `utf8mb4_bin` and is listed in `src/db/caseSensitiveColumns.ts`.
- **No data step.** A page with no revision pointer yet is served from its rows, exactly as the previous release served it and by its rule, through the one live read every public read uses. Each such page is logged once at warn.
  - It gets its live revision, unchanged, from whichever comes first:
    - the worker's `cms-snapshot-live` job (first run within two minutes of the worker's start, then hourly, 100 pages a run);
    - the page's first write in this release, which settles it before applying the edit, so the edit waits for a publish;
    - `npm run cms:snapshot-live --workspace backend`, which settles every page at once.
- **After deploying:** nothing is required: pages are served from their rows until the worker's `cms-snapshot-live` job (or `npm run cms:snapshot-live`) gives each its live revision.
- **The previous release on the new schema, during the deploy window.** It reads and writes the rows, and its edits to a live page show at once under it.
  - The job, the command or the page's first write takes up whatever it published, scheduled or unpublished in that window:
    - a `published` revision with no content hash, newer than `liveAt`;
    - a SCHEDULED page with no scheduled revision;
    - a DRAFT page still carrying pointers.
  - Until then, a page it republished after its revision was taken still shows that earlier revision. Keep CMS editing quiet during the deploy.
- **Rollback:**
  - Reload the previous release; it runs on the new schema.
  - Before that, publish or discard every page with unpublished changes: the previous release shows the rows, so any draft would go live.
  - To remove the schema too: `DELETE FROM OutboxEvent WHERE topic = 'page.schedule.due' AND status = 'PENDING'`, then drop the three indexes and the ten columns.
  - The `cms-snapshot-live` MaintenanceTask row is inert under the previous release. Revisions written meanwhile stay.

## 4ao. `20261218034300_navigation_menu_version` (production program Phases 4–5, Part F; AUDIT A-170)

Written as `20261217203100_navigation_menu_version`; renamed at landing so that it applies after
`20261218025200_cms_page_publication` (R4).

Additive: `NavigationMenu.version INT NOT NULL DEFAULT 0`, the navigation menu's optimistic lock.
Every write to the menu or one of its items moves it; an item change or a reorder that sends the
version it read is refused with 409 `STALE_RESOURCE` when another came first (the field stays
optional until the admin's final pass, Phase 8).

- **Online safety.** `ALGORITHM=INSTANT` (a column with a default, added last); existing rows start
  at 0; the previous release neither reads nor writes it.
- **After deploying.** Nothing.
- **Rollback.** `ALTER TABLE NavigationMenu DROP COLUMN version` once no release reads or writes it.

## 4ap. `20261218162200_audit_entity_label` (production program Phases 4–5, Part H's H1; AUDIT A-128, UX-76 = BC-64)

Written as `20261218055700_audit_entity_label` and renamed at landing (`bfab3a2`, R4), so that it
applies after `20261218034300_navigation_menu_version`.

Additive: `AuditLog.entityLabel VARCHAR(191) NULL`. It holds the name of the record a row is about
as it was when the row was written (a product's name, an order's number, a masked email), so a
deleted record's rows stay readable. It is clipped to its column (`db/columnSizes.ts`: 191), not
indexed (the log is filtered by entity and id, never by name) and not case-sensitive (default
collation).

- **Online safety.** `ALGORITHM=INSTANT`: a nullable column with no default, added last. The
  previous release neither reads nor writes it, and rows written before it read null.
- **After deploying.** Nothing. There is no backfill: older rows stay null, and the admin shows
  their id as before.
- **Rollback.** `ALTER TABLE AuditLog DROP COLUMN entityLabel` once no release reads or writes it.
  The names written meanwhile are lost; the rows keep their ids.

## 5. Testing note

The Vitest suite always runs against its own SQLite file (`backend/prisma/test.db`, rebuilt by
`backend/tests/global-setup.ts`). After switching to MySQL, point
`backend/vitest.config.mts` → `test.env.DATABASE_URL` at a disposable MySQL schema and keep
`migrate deploy` + `db seed` in the same global setup.
