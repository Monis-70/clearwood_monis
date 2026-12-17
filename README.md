# ClearWood Furnitures

Premium Indian furniture e-commerce. **100% in-house manufacturing, zero outsourcing, every product
manufactured individually** — with made-to-order "Make your own &lt;X&gt;" customization.

Three surfaces, one monorepo: a public **storefront**, a separate **admin panel**, and the **REST API**
they both consume.

> **Status: Prompt 1 of 17 — Foundation & config.**
> No catalog, products, payments or business UI yet. See [docs/ROADMAP.md](docs/ROADMAP.md).

---

## Prerequisites

**Node 22.12 or newer and npm. That is the entire list.** (`engines.node` is `>=22.12.0`, the
floor sanitize-html declares; `npm run preflight` checks it.)

No Docker, no MySQL, no Redis, no S3 bucket, no Razorpay account, no domain. Every external
dependency sits behind a driver interface selected by an env var, so going live later is a
configuration change, never a code change.

| Concern  | Now         | Later          | Selected by         |
| -------- | ----------- | -------------- | ------------------- |
| Database | SQLite file | MySQL 8        | `DATABASE_PROVIDER` |
| Cache    | in-memory   | Redis          | `CACHE_DRIVER`      |
| Storage  | local disk  | S3             | `STORAGE_DRIVER`    |
| Mail     | console log | SMTP           | `MAIL_DRIVER`       |
| Payments | mock        | Razorpay Route | `PAYMENT_DRIVER`    |

---

## Install and run

```powershell
npm install          # also creates backend/.env and generates the Prisma client
npm run db:migrate   # applies the init_foundation migration to backend/prisma/dev.db
npm run db:seed      # idempotent: seeds the public AppSetting rows
npm run dev          # the API; the storefront and admin panel live in their own repositories
```

> `npm install` copies `backend/.env.example` to `backend/.env` if it does not exist.

## Ports (reserved — never change)

| Service              | URL                   |
| -------------------- | --------------------- |
| Backend API          | http://localhost:7180 |
| Storefront           | http://localhost:7181 |
| Admin panel          | http://localhost:7182 |
| _(reserved)_ Adminer | 7183                  |
| _(reserved)_ MySQL   | 3380                  |
| _(reserved)_ Redis   | 6380                  |

## Endpoints so far

| Endpoint                                                                                               | Purpose                                                                                         |
| ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| `GET /health`                                                                                          | liveness — touches no dependency                                                                |
| `GET /ready`                                                                                           | readiness — `SELECT 1` + cache ping; 503 only when the DB is down (cache down = 200 `degraded`) |
| `GET /api/v1/version`                                                                                  | app name, version, env and the **active driver** for each dependency                            |
| `GET /api/v1/settings/public`                                                                          | flat key/value map of every public `AppSetting` (optional `?group=`)                            |
| `GET /api/v1/catalog/categories/tree`                                                                  | the whole category tree, nested (`?depth=`, `?includeInactive=`)                                |
| `GET /api/v1/catalog/categories/:slug`                                                                 | one category with breadcrumbs, children and **inherited** attributes                            |
| `GET /api/v1/catalog/attributes`                                                                       | attribute dictionary, paginated (`?categorySlug=`, `?filterableOnly=`)                          |
| `GET /api/v1/navigation/:key`                                                                          | a whole menu — `MAIN`, `FOOTER_PRIMARY`, `FOOTER_SECONDARY`, `MOBILE`, `TOP_BAR`                |     | `POST /api/v1/admin/auth/login` | admin realm sign-in — sets `cw_adm_*` cookies |
| `… /admin/auth/{refresh,logout,logout-all,me,change-password,forgot-password,reset-password,sessions}` | admin session management                                                                        |
| `… /admin/{users,roles,permissions,audit-logs}`                                                        | permission-gated RBAC administration                                                            |
| `GET /api/v1/admin/catalog/categories`                                                                 | guard-chain proof — reuses the Prompt 2 category service                                        |
| `POST /api/v1/auth/{register,login,otp/request,otp/verify}`                                            | storefront sign-up and sign-in (password or OTP)                                                |
| `… /auth/{refresh,logout,me,change-password,forgot-password,reset-password,email/*}`                   | storefront session management                                                                   |     | `GET /docs`                     | branded Swagger UI                            |
| `POST /api/v1/admin/media/upload`                                                                      | multipart upload — validates, stores, generates renditions, dedupes                             |
| `… /admin/media/{config,gc,bulk-delete,:id,:id/replace,:id/reprocess,:id/restore,:id/permanent}`       | the media library (permission-gated by `media.asset.*`)                                         |
| `… /admin/media-folders`                                                                               | the media folder tree; system folders are protected                                             |
| `… /admin/products/:productId/media`                                                                   | attach / update / reorder / detach product imagery                                              |
| `GET /api/v1/catalog/products/:slug/gallery`                                                           | public, resolved gallery (`?variantId=`, `?attributeValueId=`, `?device=`)                      |
| `GET /media-signed/*`                                                                                  | HMAC-verified private asset delivery (the local stand-in for a presigned GET)                   |
| `… /admin/catalog/categories{,/tree,/:id,/:id/move,/reorder,/:id/delete-impact}`                       | category CRUD, tree moves and delete-impact previews                                            |
| `… /admin/catalog/{attribute-groups,attributes,attribute-values}`                                      | the attribute dictionary, with in-use guards                                                    |
| `… /admin/catalog/{brands,tax-classes,collections,price-adjustments}`                                  | supporting catalog entities (tax classes sit on `pricing.tax.*`)                                |
| `… /admin/catalog/products{,/:id,/:id/duplicate,/:id/publish,/:id/publish-blockers}`                   | product CRUD, duplication and the publish gate                                                  |
| `… /admin/catalog/products/:id/variants{,/matrix/preview,/matrix/generate}`                            | variant CRUD and the variant matrix                                                             |
| `… /admin/catalog/variants/:id/inventory{,/adjust}`                                                    | ledger-backed stock history and adjustments                                                     |
| `… /admin/catalog/{bulk,import/:entity,import/jobs,export/:entity}`                                    | bulk actions and CSV import/export                                                              |
| `GET /openapi.json`                                                                                    | generated OpenAPI 3.0 document                                                                  |

---

## How to verify Prompt 1

Run these in order from the repo root. Every command must succeed.

### 1. Types, lint and tests

```powershell
npm run typecheck    # shared and backend, zero errors
npm run lint         # eslint ., zero problems
npm test             # 17 shared tests + 14 backend tests, all passing
npm run build        # shared -> backend, all green
```

Expected tail of `npm test`:

```
 ✓ tests/money.test.ts (17 tests)
 Test Files  1 passed (1)
 ✓ tests/health.test.ts (3 tests)
 ✓ tests/api.test.ts (5 tests)
 ✓ tests/errors.test.ts (6 tests)
 Test Files  3 passed (3)
```

### 2. The API

Start it with `npm run dev` (or `npm run dev:backend`), then:

```powershell
curl http://localhost:7180/health
curl http://localhost:7180/ready
curl http://localhost:7180/api/v1/version
curl http://localhost:7180/api/v1/settings/public
```

Expected output:

```jsonc
// GET /health
{"success":true,"data":{"status":"ok","uptime":12.34,"timestamp":"2026-01-01T00:00:00.000Z"},"meta":null}

// GET /ready
{"success":true,"data":{"status":"ready","timestamp":"...","dependencies":{
  "database":{"status":"up","driver":"sqlite","latencyMs":0},
  "cache":{"status":"up","driver":"memory","latencyMs":0}}},"meta":null}

// GET /api/v1/version
{"success":true,"data":{"name":"ClearWood Furnitures","version":"0.1.0","env":"development",
  "drivers":{"db":"sqlite","cache":"memory","storage":"local","mail":"log","payment":"mock"}},"meta":null}

// GET /api/v1/settings/public (an excerpt)
{"success":true,"data":{
  "fulfilment.return_window_days":7,
  "payment.split.enabled":true,
  "pricing.free_shipping_threshold_paise":5000000,
  "site.contact_phone":"+91 99999 99999",
  "site.name":"ClearWood Furnitures",
  "site.support_email":"care@clearwood.local",
  "site.usp_line":"100% in-house manufacturing. Zero outsourcing.",
  "site.whatsapp_number":"919999999999"},"meta":null}
```

Note that `fulfilment.return_window_days` is a **number** and `payment.split.enabled` is a
**boolean** — the `valueType` column drives the decoding, which is how settings stay typed without
a JSON column (D3). `pricing.free_shipping_threshold_paise` is **5000000 paise = ₹50,000**, the
threshold the pricing engine applies (D5: money is always integer paise); the old
`site.free_shipping_threshold` was retired (A-147). The contact details are the CMS keys, first
seeded from `SUPPORT_PHONE`, `WHATSAPP_NUMBER` and `SUPPORT_EMAIL`; `site.phone`, `site.whatsapp`
and `site.email` are deprecated copies of them until Phase 8, and `site.currency`,
`site.gst_percent` and `address.indian_states` are no longer created (A-185: nothing read them).

### 3. The error envelope

```powershell
curl http://localhost:7180/api/v1/nope                            # 404 NOT_FOUND
curl "http://localhost:7180/api/v1/settings/public?group=NOT%20OK" # 422 VALIDATION_ERROR + details
curl -X POST http://localhost:7180/api/v1/version -H "Content-Encoding: gzip" -d plain  # 400 MALFORMED_BODY
```

```jsonc
{
  "success": false,
  "error": {
    "code": "NOT_FOUND",
    "message": "Route GET /api/v1/nope does not exist",
    "details": null,
    "traceId": "b3f1…",
  },
}
```

Every error carries a `traceId` that matches the `x-request-id` response header and the log line.

A full request collection lives in [docs/api/00-foundation.http](docs/api/00-foundation.http)
(VS Code REST Client) and covers CORS preflight, a blocked origin, malformed JSON and the bodies the
parsers refuse (an undecodable or unsupported encoding: 400 or 415, never a 500) as well.

### 4. The browser

| Open                       | Expect                                                                               |
| -------------------------- | ------------------------------------------------------------------------------------ |
| http://localhost:7180/docs | Swagger UI, ClearWood colours, 4 endpoints, 5 schemas                                |
| http://localhost:7181      | ivory storefront shell, **green "Online"** badge, driver list read live from the API |
| http://localhost:7182      | dark "ClearWood Admin" shell, same green badge, visually distinct                    |

A green badge on both apps proves the CORS allowlist, the credentialed requests and the response
envelope unwrapping all work end to end.

### 5. Database

```powershell
npm run db:studio     # Prisma Studio: AppSetting has 9 rows, AuditLog is empty
npm run db:seed       # run it again — still 9 rows (the seed is idempotent)
```

---

## How to verify Prompt 2 (catalog domain)

```powershell
npm run db:migrate    # applies catalog_core
npm run db:seed       # structure + demo catalog (SEED_DEMO defaults to on in development)
npm run db:seed       # run it a second time — every row count is identical
npm run db:studio     # inspect Category / Attribute / Product / NavigationItem
```

Expected seed output (the table is printed at the end of every run):

```
[seed:settings]     9 settings upserted
[seed:tax-classes]  4 tax classes upserted
[seed:attributes]   5 groups, 14 attributes, 95 values upserted
[seed:categories]   111 categories and 48 attribute links upserted
[seed:collections]  5 collections upserted
[seed:navigation]   4 menus and 128 items upserted
[seed:demo-catalog] 14 products, 49 variants, 84 media links upserted
```

Then, with `npm run dev` running:

```powershell
curl "http://localhost:7180/api/v1/catalog/categories/tree?depth=1"
curl http://localhost:7180/api/v1/catalog/categories/fabric-sofas
curl "http://localhost:7180/api/v1/catalog/attributes?categorySlug=fabric-sofas"
curl http://localhost:7180/api/v1/navigation/MAIN
```

What to look for:

| Check                 | Expectation                                                                                                             |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Tree                  | 12 roots, 111 categories in total; `sofas` has 21 children; `depth=1` returns only the roots                            |
| Kinds                 | `all-sofas` → `ALL`, `special-collection-sofas` → `SPECIAL_COLLECTION`, `make-your-own-sofas` → `MAKE_YOUR_OWN`         |
| Breadcrumbs           | `fabric-sofas` has `path` `sofas/fabric-sofas` and breadcrumbs `["sofas","fabric-sofas"]`                               |
| Attribute inheritance | `fabric-sofas` defines nothing of its own yet returns COLOUR, FABRIC, SEATER, LEG_TYPE, FILLING, ARM_STYLE from `sofas` |
| Attribute override    | `leather-sofas` returns FABRIC with `inheritedFrom: "leather-sofas"` and `isRequiredForCategory: true`                  |
| Navigation            | `MAIN` → `Furnitures` → `All Products` + 11 category groups; three `LEAD_FORM` items carry their `leadFormKey`          |
| Media                 | http://localhost:7180/media/seed/kabir-3-seater-fabric-sofa-01.svg renders (URLs come from the StorageDriver)           |
| Idempotency           | a second `npm run db:seed` changes no row count, and an edited category name survives                                   |

The full request collection is in [docs/api/02-catalog.http](docs/api/02-catalog.http).

---

## How to verify Prompt 3 (auth, RBAC, sessions, audit)

```powershell
npm run db:migrate    # applies auth_rbac
npm run db:seed       # 86 permissions, 5 roles, the bootstrap admin, 3 demo customers
npm run db:seed       # again — counts unchanged, and a revoked grant is NOT restored
npm run dev
```

Expected tail of the seed:

```
[seed:permissions]    86 permissions upserted (15 dangerous)
[seed:roles]          5 roles upserted (SUPER_ADMIN=86, ADMIN=79, CATALOG_MANAGER=36, ORDER_MANAGER=15, CONTENT_MANAGER=24)
[seed:admin-user]     bootstrap ADMIN created (admin@clearwood.local) — must change password on first login
[seed:demo-customers] 3 demo customers upserted
```

### 1. The admin panel (http://localhost:7182)

| Step                                                    | Expect                                                                                           |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Open `/` while signed out                               | redirected to `/login`                                                                           |
| Sign in with `admin@clearwood.local` / `ChangeMe@12345` | redirected to `/change-password` (the seeded account must change it)                             |
| Set a new password (min 10 chars)                       | lands on the dashboard showing your name, `ADMIN` and **79** permissions                         |
| Refresh the page                                        | still signed in — the session comes from the httpOnly cookie, not from storage                   |
| DevTools → Application → Local/Session Storage          | **empty** — no token is ever stored there                                                        |
| DevTools → Cookies                                      | `cw_adm_at` and `cw_adm_rt` are `HttpOnly`, `Path=/api/v1/admin`; only `cw_adm_csrf` is readable |
| Click **Sign out**                                      | back to `/login`, cookies cleared                                                                |

### 2. The API

```powershell
# sign in and keep the cookies
curl -i -c cookies.txt -X POST http://localhost:7180/api/v1/admin/auth/login `
  -H "Content-Type: application/json" `
  -d '{\"email\":\"admin@clearwood.local\",\"password\":\"ChangeMe@12345\"}'

# the bootstrap ADMIN must change its password first: until then -> 403 PASSWORD_CHANGE_REQUIRED
curl -b cookies.txt "http://localhost:7180/api/v1/admin/catalog/categories?depth=1"

# change it (a cookie-authenticated POST echoes the readable cw_adm_csrf cookie)
curl -b cookies.txt -X POST http://localhost:7180/api/v1/admin/auth/change-password `
  -H "Content-Type: application/json" -H "X-CSRF-Token: <value of cw_adm_csrf>" `
  -d '{\"currentPassword\":\"ChangeMe@12345\",\"newPassword\":\"<a new password>\"}'

# guard chain: authenticate(ADMIN) + requirePermission(catalog.category.read) -> 200 now
curl -b cookies.txt "http://localhost:7180/api/v1/admin/catalog/categories?depth=1"

# anonymous -> 401 NOT_AUTHENTICATED
curl -i "http://localhost:7180/api/v1/admin/catalog/categories"
```

| Check                                    | Expectation                                                                                               |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Login body                               | contains `tokens.accessToken` but **never** `refreshToken`                                                |
| Cookies                                  | `cw_adm_at`, `cw_adm_rt` (HttpOnly), `cw_adm_csrf` (readable)                                             |
| Wrong password vs unknown email          | byte-identical `401 INVALID_CREDENTIALS` bodies                                                           |
| 5 bad logins                             | 6th returns `ACCOUNT_LOCKED`; `LoginAttempt` rows written                                                 |
| Customer token on an admin route         | `401 TOKEN_INVALID` (and vice-versa)                                                                      |
| `CATALOG_MANAGER` → `POST /admin/roles`  | `403 FORBIDDEN` + an audited `PERMISSION_DENIED` row                                                      |
| Role change                              | `permissionVersion` bumps and the previous access token returns `401 TOKEN_EXPIRED`                       |
| Cookie-auth POST without `X-CSRF-Token`  | `403 CSRF_TOKEN_INVALID`; Bearer requests are exempt                                                      |
| Replayed refresh cookie                  | `401 TOKEN_REUSE` and the whole family is revoked                                                         |
| Bootstrap ADMIN before changing password | `403 PASSWORD_CHANGE_REQUIRED` everywhere except `/auth/me`, `/auth/sessions`, change-password and logout |
| `ADMIN` creates or grants `SUPER_ADMIN`  | `403 ROLE_NOT_GRANTABLE`; changing a SUPER_ADMIN is `403 ADMIN_USER_NOT_MANAGEABLE`                       |
| Disabling the last active SUPER_ADMIN    | `403 LAST_SUPER_ADMIN`, even for that SUPER_ADMIN                                                         |
| SUSPENDED / DISABLED admin               | sign-in, refresh and a live access token are all refused                                                  |
| OTP request (development)                | response carries `devCode`, so the flow is testable with no SMS provider                                  |

The full request collection is in [docs/api/03-auth.http](docs/api/03-auth.http) — it runs top to
bottom and covers the admin login, the guard chain, a 403, the customer OTP flow, refresh and logout.

> **Sessions are cookie-only in the browser.** Refresh tokens live exclusively in the httpOnly
> `cw_adm_rt` / `cw_cus_rt` cookies. The production Admin and Storefront frontends always refresh
> over those cookies; the `refreshToken` body field on `/refresh` exists solely for REST Client and
> the test suite and is rejected when `NODE_ENV=production`.

---

## How to verify Prompt 4 (media, renditions, galleries)

```powershell
$env:NODE_OPTIONS="--use-system-ca"
npm run db:migrate
npm run db:seed          # run it twice — the row counts must not move
npm run lint; npm run typecheck; npm test; npm run build
```

After seeding you should see:

| Table          | Rows |
| -------------- | ---- |
| `mediaFolder`  | 10   |
| `media`        | 84   |
| `mediaVariant` | 980  |
| `mediaUsage`   | 84   |

`mediaVariant > 0` is the proof that the demo images really went through the sharp pipeline rather
than being written straight to disk.

In the browser:

1. `npm run dev` and sign in at <http://localhost:7182> with `admin@clearwood.local` /
   `ChangeMe@12345`.
2. Click **Media** in the header to open `/media`.
3. Drag an image onto the dropzone (or just paste one from the clipboard) and watch the progress
   bar; re-drop the same file and it reports _already in library_ instead of storing it twice.
4. Click the thumbnail to open the detail drawer: renditions are listed with their real byte sizes,
   alt text/title/tags are editable, and clicking the image sets the focal point.
5. Attach it to a product, then call the public gallery with no credentials at all:
   <http://localhost:7180/api/v1/catalog/products/{slug}/gallery>. `PRIMARY` is always first, there
   is never more than one of it, and imagery belonging to another variant or colour is filtered out.

| What you try                                  | What you get                                              |
| --------------------------------------------- | --------------------------------------------------------- |
| Upload a `.png` that is really a shell script | `415` — the type comes from the magic bytes, not the name |
| Upload a file over `MAX_UPLOAD_SIZE_MB`       | `413 FILE_TOO_LARGE`                                      |
| Upload an SVG containing `<script>`           | stored sanitised, or rejected if it is still active       |
| `ORDER_MANAGER` opens the media library       | `403` — `media.asset.read` is not in that role            |
| Permanently delete an asset that is in use    | `409 MEDIA_IN_USE`; `?force=true` detaches, then deletes  |
| Tamper with a `/media-signed/*` signature     | `403 SIGNED_URL_INVALID` (or `SIGNED_URL_EXPIRED`)        |

The full request collection is in [docs/api/04-media.http](docs/api/04-media.http).

---

## How to verify Prompt 5 (admin catalog, inventory, import/export)

```powershell
$env:NODE_OPTIONS="--use-system-ca"
npm run db:migrate
npm run db:seed          # run it twice — the row counts must not move
npm run lint; npm run typecheck; npm test; npm run build
```

After seeding you should see:

| Table             | Rows |
| ----------------- | ---- |
| `brand`           | 3    |
| `inventoryLedger` | 46   |
| `productRelation` | 0    |
| `slugRedirect`    | 0    |

`inventoryLedger > 0` with balances that match `productVariant.stockQty` is the proof that stock
only ever moved through the ledger.

In the browser:

1. `npm run dev`, sign in at <http://localhost:7182>, then open **Catalog → Categories**.
2. Create "Recliner Sofas" under Sofas, drag it to a new position, and set a banner with the
   existing MediaPicker.
3. Load <http://localhost:7180/api/v1/catalog/categories/tree> — the new node is already there with
   the right path and position, with no restart and no cache flush.
4. Delete throwaway nodes with each strategy and read the impact preview first.

| What you try                                         | What you get                                                                |
| ---------------------------------------------------- | --------------------------------------------------------------------------- |
| `PATCH` with a `version` someone else already bumped | `409 STALE_RESOURCE` carrying the current version                           |
| Delete a category that still has children            | `409 CATEGORY_IN_USE` with the child and product counts                     |
| Rename a slug twice                                  | two redirect rows, both pointing at the final slug — never chained          |
| Delete an attribute value a variant uses             | `409 ATTRIBUTE_IN_USE` with the referencing counts                          |
| Generate a matrix over the cap                       | `422 VARIANT_MATRIX_TOO_LARGE`                                              |
| Publish a product with a broken image                | `422 PRODUCT_NOT_PUBLISHABLE` listing every blocker at once                 |
| Two simultaneous stock adjustments                   | both land, or the loser gets `409 INVENTORY_CONFLICT` — never a lost update |
| Release more stock than is reserved                  | clamped to the reservation; `reservedQty` never goes negative               |
| Retry a create with the same `Idempotency-Key`       | the original response, replayed with `Idempotent-Replay: true`              |
| Export a product named `=cmd()`                      | the cell is written as `'=cmd()` so no spreadsheet executes it              |
| Import inventory without `catalog.inventory.update`  | `403` before a single row is parsed                                         |

The full request collection is in
[docs/api/05-admin-catalog.http](docs/api/05-admin-catalog.http).

---

## How to verify Prompt 6 (pricing engine)

```powershell
$env:NODE_OPTIONS="--use-system-ca"
npm run db:migrate
npm run db:seed          # run it twice — the row counts must not move
npm run lint; npm run typecheck; npm test; npm run build
```

After seeding you should see:

| Table                  | Rows |
| ---------------------- | ---- |
| `customerGroup`        | 4    |
| `shippingZone`         | 4    |
| `shippingPincode`      | 40   |
| `shippingPincodeRange` | 6    |
| `shippingRate`         | 12   |
| `coupon`               | 5    |
| `tierPrice`            | 8    |
| `priceAdjustment`      | 8    |

In the browser:

1. `npm run dev`, sign in at <http://localhost:7182>, then open **Pricing → Price simulator**.
2. Pick a demo sofa. Switch the fabric option from Cotton to Genuine Leather and watch the unit
   price move — the new `ATTRIBUTE_VALUE` adjustment appears in the waterfall by name.
3. Set the quantity to 5. A `TierPrice` row takes over the unit base; the trace says which one.
4. Apply `WELCOME10` and enter pincode `400001`. Shipping, GST and rounding all appear as their own
   components, and the components sum **exactly** to the grand total.
5. Change a price adjustment under the admin, then re-run the public quote — the new number is
   served immediately, which is the cache invalidation working.

| What you try                               | What you get                                                        |
| ------------------------------------------ | ------------------------------------------------------------------- |
| Quote the same cart twice                  | an identical `contextHash` and an identical total                   |
| An expired coupon                          | `isValid:false` with rejection code `EXPIRED` — never a 500         |
| A coupon below its minimum subtotal        | rejection code `MIN_SUBTOTAL_NOT_MET`, with the shortfall reported  |
| More concurrent redemptions than the limit | the surplus gets `409 COUPON_EXHAUSTED`; `usedCount` never overruns |
| An unserved pincode                        | `isServiceable:false` with no rates, and the quote still calculates |
| A Maharashtra buyer vs. a Karnataka buyer  | CGST + SGST in the first case, IGST in the second                   |
| A component list that does not sum         | a 500 from the engine's own invariant assertion — it fails loudly   |

The full request collection is in [docs/api/06-pricing.http](docs/api/06-pricing.http).

---

## How to verify Prompt 7 (storefront catalog, facets, search, PDP)

```powershell
$env:NODE_OPTIONS="--use-system-ca"
npm run db:migrate
npm run db:seed          # run it twice — the row counts must not move
npm run lint; npm run typecheck; npm test; npm run build
```

After seeding you should see:

| Table               | Rows |
| ------------------- | ---- |
| `product`           | 71   |
| `productVariant`    | 165  |
| `searchDocument`    | 190  |
| `searchSynonym`     | 27   |
| `productStat`       | 71   |
| `collectionProduct` | 58   |

`collectionProduct > 0` is the proof that AUTOMATIC collection rules are finally being evaluated —
the table was empty from Prompt 2 until now.

With `npm run dev` running:

1. `GET http://localhost:7180/api/v1/catalog/products?categorySlug=sofas` — facets come back with
   non-zero counts, and `pricingBasis` is `DEFAULT_GROUP`.
2. Add `&attributeValueIds=<a colour id>` — every other facet's counts change; the colour facet's do
   not, because a dimension is counted with its own selection removed.
3. `GET /api/v1/catalog/products/kabir-3-seater-fabric-sofa?pincode=400001` and compare
   `data.price.grandTotalPaise` with `POST /api/v1/pricing/quote` for the same selection. They are
   the same number, because the PDP returns the Prompt 6 breakdown verbatim.
4. `GET /api/v1/search?q=couch` returns sofas — the synonym is doing the work.
5. Rename a product slug in the admin, then `GET /api/v1/catalog/resolve?path=/<old-slug>` — it
   answers `REDIRECT` with `statusCode: 301`.
6. Open <http://localhost:7182/search/analytics> and the queries you just ran are listed, with the
   zero-result ones offering a one-click "create synonym".

| What you try                              | What you get                                                    |
| ----------------------------------------- | --------------------------------------------------------------- |
| Filter by a category with children        | Products in the descendants too, via the materialised path      |
| Two values of one attribute               | OR — the union                                                  |
| One value each from two attributes        | AND — the intersection                                          |
| Page through any sort                     | No duplicate and no missing row, guaranteed by an `id` tiebreak |
| Cursor from a different filter set        | `422` — the cursor is fingerprinted against its filters         |
| `limit=200`                               | `422` — capped by `catalog.max_page_size`                       |
| `sort=RELEVANCE` with no `q`              | `422` — relevance needs something to be relevant to             |
| `q=a`                                     | `422 SEARCH_QUERY_TOO_SHORT`                                    |
| `q='; DROP TABLE Product; --`             | A harmless three-word search; the table is untouched            |
| Re-request a listing with `If-None-Match` | `304`                                                           |
| Edit a product in the admin               | The next public call already shows it, index included           |
| An invalid operator in a collection rule  | `422` before anything reaches Prisma                            |

The full request collection is in [docs/api/07-storefront.http](docs/api/07-storefront.http).

---

## How to verify Prompt 8 (cart, wishlist, addresses)

1. As a **guest** on <http://localhost:7181>, add a sofa in Beige/Cotton, then the same sofa in
   Beige/Leather — two lines. Add Beige/Cotton again: the quantity becomes 2 and no third line
   appears. That is the `lineKey` doing its job.
2. Apply `WELCOME10` and enter pincode `400001`. The ETA and the discount both appear.
3. `POST /api/v1/pricing/quote` with the same items, coupon and pincode. Every component —
   subtotal, discount, shipping, tax, rounding and grand total — matches the cart exactly, because
   the cart returns the engine's breakdown verbatim.
4. Log in as `aarav.mehta@example.com` / `CustomerDemo@2026`. The guest lines merge into the
   existing account cart, overlapping quantities are summed, and the guest cart ends up `MERGED`
   rather than deleted.
5. Open <http://localhost:7182/carts> as an admin and find that cart, plus the seeded abandoned one.
   The detail drawer shows a **live** re-quote, not the stored snapshot.

| What you try                                | What you get                                                      |
| ------------------------------------------- | ----------------------------------------------------------------- |
| `GET /cart` as a brand-new visitor          | An empty cart and **no** cookie — a read never mints an identity  |
| First `POST /cart/items`                    | An httpOnly, signed `cw_cart` cookie                              |
| Tamper with one byte of that cookie         | A fresh empty cart, silently. Never a 500, never an explanation   |
| Ten parallel identical adds                 | One line, quantity 10                                             |
| Two simultaneous quantity updates           | Both applied, or one `409 CART_CONFLICT`. Never a lost update     |
| Add anything at all                         | `ProductVariant.reservedQty` is unchanged — carts never reserve   |
| A line whose stock ran out                  | A BLOCKING `OUT_OF_STOCK` issue, and checkout is disabled         |
| `POST /cart/validate?autoFix=true`          | Quantities clamped, with every change listed in `fixes[]`         |
| A price that moved since you added the line | A `priceChanges[]` entry; the price shown is still the live one   |
| `POST /cart/merge` twice                    | `merged: true`, then `merged: false` — nothing changes            |
| Another customer's address id               | `404`, not `403` — ids cannot be enumerated                       |
| A shared wishlist link                      | Products only; no name, email or customer id anywhere in the body |
| `/admin/carts` as a CATALOG_MANAGER         | `403` — the gate is `order.customer.read`                         |

The full request collection is in [docs/api/08-cart.http](docs/api/08-cart.http).

---

## How to verify Prompt 9A (orders, payments, the Route split)

Run the API with `PAYMENT_DRIVER=mock` — no Razorpay account and no network are needed.

1. As a guest on <http://localhost:7181>, add something to the cart and go to `/checkout`. Fill in
   the address, then pick a payment method.
2. `POST /api/v1/admin/payments/split-simulate` with `{ "amountPaise": 600000 }`, or open
   <http://localhost:7182/payments/split-rules> and type 6000 into the simulator. Both answer
   **PRIMARY ₹5,000 + PARTNER_A ₹1,000**, summing to exactly ₹6,000.
3. Open the seeded orders at <http://localhost:7182/admin/orders> via the API, or
   `GET /api/v1/admin/orders/:id` — the detail carries the payments, the transfers, the allocations,
   the reservations and a **ledger check that must come back `ok: true`**.
4. Replay that order's webhook from `/api/v1/admin/webhooks/:id/replay`. Nothing changes: no second
   state transition, no second transfer, no second ledger row.
5. Abandon a checkout you have placed but not paid, then look at the variant's `reservedQty` — it is
   back where it started, and the coupon slot has been returned.

| What you try                                    | What you get                                                           |
| ----------------------------------------------- | ---------------------------------------------------------------------- |
| Send `amountPaise` in the place body            | `422` — the schema is strict, so a client price cannot be ignored      |
| Change a product price after an order is paid   | The order renders byte-identically; it replays a frozen snapshot       |
| Change the price BETWEEN init and place         | `409 PRICE_CHANGED` with the new breakdown. No order, no holds taken   |
| Place an order                                  | `reservedQty` rises by exactly the ordered quantity                    |
| Pay for it                                      | The reservation is consumed into an `ORDER_FULFILLED` ledger row       |
| Let the payment window lapse                    | The sweep releases the stock and the coupon; a paid order is untouched |
| Deliver the same webhook 5× at once             | One state change, four `DUPLICATE` rows, one ledger row                |
| Deliver a webhook BEFORE the verify call        | The order confirms anyway; the later verify is a happy no-op           |
| Deliver an unsigned webhook                     | `400`, and nothing is stored as valid                                  |
| A payout leg fails after a successful capture   | Payment stays `CAPTURED`, order stays `CONFIRMED`, transfer `FAILED`   |
| `POST /admin/orders/:id/retry-transfers`        | Only the failed legs are retried; the ledger reconciles                |
| COD above `COD_MAX_ORDER_PAISE`                 | `422 COD_LIMIT_EXCEEDED`                                               |
| COD below it                                    | Confirmed with no provider call and no transfers                       |
| Track an order with the wrong email             | `404` — the same answer as a number that never existed                 |
| `/admin/orders` as a CATALOG_MANAGER            | `403`. As an ORDER_MANAGER, `200`                                      |
| A split-rule write as an ORDER_MANAGER or ADMIN | `403` — only SUPER_ADMIN holds `payment.*`                             |
| A second active REMAINDER rule                  | `409 DUPLICATE_REMAINDER_RULE`                                         |

The full request collection is in
[docs/api/09a-orders-payments.http](docs/api/09a-orders-payments.http).

---

## Prompt 10A — CMS verification

| Do this                                                     | You should see                                                               |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `GET /api/v1/content/home`                                  | 13 blocks, each hydrated: product cards priced, categories and FAQs resolved |
| Repeat with the returned `ETag` as `If-None-Match`          | `304` with no body                                                           |
| `GET /api/v1/content/home?device=MOBILE`                    | `DESKTOP_ONLY` blocks gone                                                   |
| `GET /api/v1/content/pages/privacy-policy`                  | A `RICH_TEXT` block whose HTML was sanitised when it was saved               |
| `GET /api/v1/content/pages/<a draft slug>`                  | `404` — never `403`; a draft does not exist for the public                   |
| Publish a page with no blocks                               | `422 PAGE_NOT_PUBLISHABLE` listing **every** blocker at once                 |
| Publish a page whose block points at a deleted product      | `422` with `BLOCK_REFERENCE_MISSING` and the offending ids                   |
| Save a `CUSTOM_HTML` block containing `<script>`            | Stored sanitised; the original survives in `rawConfig` for editing           |
| Rename a page's slug, then `GET /api/v1/catalog/resolve`    | `type: REDIRECT`, `statusCode: 301`                                          |
| Restore revision 1                                          | A **new** revision is written; the count goes up, never down                 |
| Add a nav item of type `PAGE` pointing at a draft           | `422` — the main navigation may not contain a 404                            |
| Add a nav item with url `//evil.example.com`                | `422` — a protocol-relative URL resolves off-site                            |
| Reorder the MAIN menu, then `GET /api/v1/navigation/MAIN`   | The new order, on the very next call                                         |
| `PUT /api/v1/admin/content/settings` with a `payment.*` key | `422` — the content screen is not a back door                                |
| `GET /sitemap-pages.xml`                                    | Published pages only; `noIndex` and drafts absent, `lastmod` present         |
| `GET /robots.txt`                                           | Rendered from settings, with the sitemap URL                                 |

The full request collection is in [docs/api/10a-cms.http](docs/api/10a-cms.http) — it runs top to
bottom and includes the whole admin walkthrough.

---

## Redis foundation — verification

Nothing here is needed for local development: `CACHE_DRIVER=memory` remains the default. To try
the shared cache locally, run any Redis 7 on the reserved port 6380, for example
`docker run -d --name clearwood-redis -p 127.0.0.1:6380:6379 redis:7.4-alpine`.

```powershell
npm run lint; npm run typecheck --workspace backend; npm run check
cd backend; npx vitest run                                   # Redis suites report as skipped
$env:CLEARWOOD_TEST_REDIS_URL="redis://127.0.0.1:6380"        # localhost only
npx vitest run tests/redis-integration.test.ts tests/redis-app.test.ts
```

| Do this                                                                                        | You should see                                               |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `CACHE_DRIVER=redis`, `REDIS_URL=redis://127.0.0.1:6380`, `GET /ready`                         | `status: ready`, cache `driver: redis`, `up`                 |
| Stop Redis, `GET /ready`                                                                       | HTTP 200, `status: degraded`; the storefront keeps answering |
| Start Redis again                                                                              | a `redis ready` log line; `/ready` back to `ready`           |
| `GET /api/v1/catalog/products/<slug>`, then `redis-cli -p 6380 --scan --pattern 'cw:sf:pdp:*'` | the cached product page                                      |
| Edit that product in the admin, scan again                                                     | no keys: every worker rebuilds it from MySQL                 |
| `TRUST_PROXY=true` and start the API                                                           | `Invalid environment configuration` naming `TRUST_PROXY`     |

---

## Prompt 3 (catalog integrity) — verification

```powershell
cd backend
npx vitest run tests/catalog-integrity.test.ts tests/catalog-integrity-migration.test.ts tests/cache-driver.test.ts tests/cache-invalidation.test.ts tests/query-budgets.test.ts
$env:CLEARWOOD_CATALOG_BASELINE="1"; npx vitest run tests/catalog-scale-baseline.test.ts   # prints [scale] timings + EXPLAIN
```

| Do this                                                    | You should see                                                                              |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Create two variants with the same options (any order)      | second is 409 `VARIANT_COMBINATION_EXISTS`                                                  |
| `set-default` on two variants at once                      | exactly one `isDefault` row afterwards                                                      |
| Soft-delete a product, create a new one with the same name | the new product gets the original slug                                                      |
| Restore the deleted one                                    | it gets `<slug>-2`                                                                          |
| Edit a product image                                       | only that product's `sf:pdp:<slug>:*` keys, listings, suggestions and CMS pages are dropped |

---

## Prompt 4 (storefront listing) — verification

```powershell
cd backend
npx vitest run tests/storefront-listing.test.ts tests/storefront-api.test.ts tests/query-budgets.test.ts tests/search.test.ts
$env:CLEARWOOD_LISTING_BENCHMARK="1"; npx vitest run tests/catalog-listing-benchmark.test.ts   # [bench] lines: wall, queries, db time, rows read, bytes
```

| Do this                                                                     | You should see                                                                                     |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `GET /api/v1/catalog/products?categorySlug=sofas&includeFacets=false` twice | the second answer served from `sf:list:grid:anon:*`                                                |
| Change a variant price in the admin, then `sort=PRICE_ASC`                  | the card shows the new price at once; its position follows once `ProductListingIndex` is refreshed |
| Set `catalog.show_out_of_stock` to `false`                                  | out-of-stock products disappear from every grid                                                    |
| `GET /api/v1/catalog/filters?categorySlug=sofas`                            | facets from SQL aggregates only (about 6 queries on the seed)                                      |

## Prompt 5 (catalog correctness) — verification

```powershell
cd backend
npx vitest run tests/catalog-correctness.test.ts tests/listing-index-migration.test.ts tests/storefront-listing.test.ts
npm run listing:reconcile          # one leased pass: {"ran":true,"windows":…,"repriced":…,…}
$env:CLEARWOOD_LISTING_BENCHMARK="1"; $env:CLEARWOOD_LISTING_BENCHMARK_PRODUCTS="50000"; $env:CLEARWOOD_LISTING_BENCHMARK_REBUILD="1"
npx vitest run tests/catalog-listing-benchmark.test.ts
```

| Do this                                                             | You should see                                                                                                                 |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Set a product `CATALOG_ONLY`, then `SEARCH_ONLY`                    | CATALOG_ONLY: in its category and its page, absent from `/search`; SEARCH_ONLY: the reverse for listings, its page still opens |
| `POST /api/v1/catalog/products/batch` with a draft's id             | the draft is not in the answer                                                                                                 |
| Give a customer group `discountBp: 1000`, sign in as a member       | cards, PDP and `/pricing/quote` show 10% off, with one `CUSTOMER_GROUP` component; `pricingBasis` names the group              |
| Create a price rule starting in two minutes, wait, `sort=PRICE_ASC` | within `LISTING_RECONCILE_INTERVAL_SECONDS` of its start the order follows the new price, with no admin write                  |
| `npm run listing:reconcile` twice at once                           | one prints `"ran":true`, the other `"ran":false` (or both true, one after the other - never overlapping)                       |
| Reserve the last unit of a variant                                  | it leaves `inStockOnly` grids at once; a release brings it back                                                                |
| A grid page's `image.sources`                                       | SMALL, MEDIUM and SQUARE renditions only (PROJECT_CONTEXT §51); the PDP gallery keeps every rendition                          |

## Dynamic catalog + admin catalog management — verification

```powershell
cd backend
npx vitest run tests/catalog-management.test.ts tests/seed-idempotency.test.ts tests/catalog.test.ts
npm run db:seed                    # twice: the second run creates nothing and changes nothing
```

Requests in `docs/api/05b-catalog-management.http`.

| Do this                                                                  | You should see                                                                                                                      |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| Deactivate `sofas` in the admin                                          | the whole Sofas subtree leaves the tree, menus, listings, search and category pages; reactivating brings back exactly what was live |
| `PUT /admin/catalog/settings` `{"newArrivalDays": 7}`                    | `/catalog/products?categorySlug=new-arrivals` shrinks to the last week's launches plus flagged products, no cache flush             |
| Publish a product with a `publishAt` two minutes ahead                   | `publication: SCHEDULED` in the admin list; within a reconcile interval of that time it lists, searches and shows its badges        |
| `SET_MERCHANDISING` with `featuredUntil` in the past                     | its search boost and FEATURED badge drop at the next reconcile pass                                                                 |
| Reorder `/admin/catalog/categories/:id/products`                         | `sort=CURATED` on that category follows the new order at once                                                                       |
| `POST /api/v1/enquiries` with `formKey: contract-work`                   | 201 with a reference; the enquiry is in `/admin/enquiries`, never in an order                                                       |
| Re-run the seed after moving, deactivating or deleting a seeded category | every admin change is still there; nothing deleted comes back                                                                       |

## Catalog hardening — verification

```powershell
cd backend
npx vitest run tests/catalog-hardening.test.ts tests/seed-idempotency.test.ts
npm run db:seed                    # after editing a tax rate and deleting a menu item: both stay as you left them
```

Requests in `docs/api/05c-catalog-hardening.http`.

| Do this                                                                                | You should see                                                                                     |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Change a tax class rate or the default customer group, delete a menu item, re-seed     | the rate, the single default and the deletion all survive; nothing is re-created                   |
| Import a PRODUCT CSV that changes a price and a category                               | listing, PDP, search and category counts follow at once; menus and settings caches are not dropped |
| `PUT /admin/catalog/products/:id/relations` with the same product twice under one type | 422, `details.repeated`; a deleted product is refused too                                          |
| Open that product's PDP                                                                | `relationGroups` in type order; hidden or draft targets never appear                               |
| `GET /catalog/products/:slug/related?type=ALTERNATIVE` with none curated               | `[]` - never the category fallback                                                                 |
| File a product under `custom-hotel-furniture`                                          | 422 `CATEGORY_NOT_PURCHASABLE` (admin, bulk and import alike)                                      |
| `GET /catalog/categories/contract-based-work/landing`                                  | `category.kind: SERVICE`, `leadFormKey: contract-work`, no products                                |
| Turn the SALE badge off in catalog settings                                            | it leaves cards, the PDP, search results and cached CMS product blocks at once                     |

## Storefront media contract (Prompt 02A) — verification

```powershell
cd backend
npx vitest run tests/storefront-media-contract.test.ts tests/cms-seo-navigation.test.ts tests/query-budgets.test.ts tests/api.test.ts
$env:CLEARWOOD_MEDIA_MEASURE="1"; $env:CLEARWOOD_MEDIA_MEASURE_OUT="$env:TEMP\media-measure.json"
npx vitest run tests/media-contract-measure.test.ts   # statements and bytes per path, cold, seed and media
```

Contract and measurements in PROJECT_CONTEXT §51; requests in `docs/api/07-storefront.http` (6a, 6b,
10-11b) and `docs/api/10a-cms.http`.

| Do this                                                                                    | You should see                                                                                          |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/content/home`                                                                 | every media object and every `sources[]` entry carries an absolute `url` from the storage driver        |
| `GET /api/v1/catalog/products?limit=24`                                                    | each card has `image` and `hoverImage` (or `null`), both with SMALL, MEDIUM and SQUARE sources          |
| `PUT /api/v1/admin/content/settings` `{"site.usp_lines": ["Made in-house", "Solid wood"]}` | `GET /api/v1/settings/public` returns the same array; a list for a string setting is 422 naming the key |
| `PATCH /api/v1/admin/catalog/categories/:id` with `bannerMediaId` and `iconMediaId`        | its landing's `category.bannerMedia`, the tree's `iconMedia`: resolved images, ids unchanged            |
| Replace that image in the media library                                                    | the next landing and tree read shows the new URL, with no cache flush                                   |
| Soft-delete it                                                                             | the image fields turn `null`; the `*MediaId` fields keep the id                                         |

---

## Production program Phase 1 (P0 fixes, docs/AUDIT.md) — verification

Phase 1 closed A-001 – A-010, A-016, A-017, A-160 and A-161; `docs/AUDIT.md` §8 lists the commit and the
failing-first test for each. It adds one migration (two indexes on `Order`, DB_MIGRATION_PLAN §4g):
apply it before starting the API.

```powershell
cd backend
npm run db:deploy                           # prisma migrate deploy (20261205090000_order_guest_contact_index)
npx vitest run tests/documents.test.ts tests/repo-hygiene.test.ts tests/seed-idempotency.test.ts tests/orders-api.test.ts tests/admin-inventory-import.test.ts tests/auth-customer.test.ts tests/pricing-fixture.test.ts tests/cart-api.test.ts tests/pricing-api.test.ts tests/catalog-correctness.test.ts tests/fulfilment-api.test.ts tests/refund-execution.test.ts tests/refund-hardening.test.ts tests/refund-reservation.test.ts tests/returns.test.ts
npm run documents:privatise                 # dry run: lists invoices/credit notes still in public storage
npm run documents:privatise -- --apply      # moves them (copy, verify SHA-256, delete the public copy)
```

The phase gate also asks for at least 85 % of lines in every module the phase touched (A-159). The
whole suite with coverage writes `backend/coverage/coverage-summary.json` (per-file line totals) and
an HTML report in `backend/coverage/`:

```powershell
# from admin_clearwood: the whole suite, a throwaway database per file, with coverage
.\local-stack\stack.ps1 backend-test --coverage
```

The tests written for that gate: `auth-account`, `auth-account-production`, `idempotency`,
`app-security`, `payments-webhooks`, `payments-admin`, `payments-reconciliation`, `payments-refunds`,
`fulfilment-provider`, `fulfilment-admin`, `fulfilment-admin-documents`, `returns-admin`,
`wishlist-api`, `checkout-session`, `cart-maintenance` and the engine steps added to `pricing-engine`
(all under `backend/tests/`).

| Do this                                                                                                                                              | You should see                                                                                                            |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Issue an invoice, then `GET /media/documents/{orderId}/{INV-…}.pdf` (any case, encoding or slash)                                                    | `404` in the error envelope; the PDF sits in `<LOCAL_UPLOAD_DIR>-private` (A-009)                                         |
| `GET /api/v1/admin/documents/{documentNumber}/download` or `/api/v1/me/orders/{n}/invoice` as its owner                                              | `200 application/pdf`, checksum-verified                                                                                  |
| `npm run documents:privatise -- --apply` twice                                                                                                       | the first run moves every public copy; the second reports nothing to move                                                 |
| Change the split rule `partner-fixed-1000`, turn the split switch in `PUT /api/v1/admin/payments/settings`, delete a pincode, then `npm run db:seed` | every edit and deletion survives; nothing is re-created (A-008)                                                           |
| Send `POST /api/v1/checkout/{id}/place` twice at once (double click), with and without an `Idempotency-Key`                                          | both answer 201 with the same order number, provider and `providerOrderId`; one order exists (A-003)                      |
| Register `{ email, password }`, keep its cookies, then sign in to that email by OTP from another client                                              | the OTP answer says `claimed: true`; the first client's refresh and password both answer 401 (A-001)                      |
| `PATCH /api/v1/auth/me` with a new phone and no `phoneCode`                                                                                          | `422 CONTACT_VERIFICATION_REQUIRED`; with a `CONTACT_CHANGE` code it saves the phone as verified (A-001)                  |
| Fire 25 wrong `POST /api/v1/auth/otp/verify` at once for one code                                                                                    | at most 4 answer `OTP_INVALID`, the rest `OTP_ATTEMPTS_EXCEEDED`; the code is burnt (A-002)                               |
| `POST /api/v1/cart/items { productId, variantId, optionValueIds: [an id that variant does not carry] }`                                              | `422 VARIANT_OPTIONS_MISMATCH`; an older line holding such an id is priced and ordered without it (A-006)                 |
| Apply a coupon with a ₹20,000 minimum to a bigger cart, remove lines below ₹20,000, then `POST /api/v1/checkout/init`                                | the breakdown has no `appliedCouponCode` and no `COUPON` component; switching a coupon off does the same (A-004)          |
| As a guest who has ordered before, apply `WELCOME10` and `POST /api/v1/checkout/init` with the same phone                                            | no `appliedCouponCode`; `issues` has `COUPON_INVALID` with `meta.rejectionCode: FIRST_ORDER_ONLY` (A-005)                 |
| Stock 1: place a prepaid order, then pay it while another checkout tries to reserve the same piece                                                   | the other checkout gets `409 INSUFFICIENT_STOCK`; stock 0, reserved 0, one `ORDER_FULFILLED` row (A-010)                  |
| COD order with two lines: draft a parcel per line, cancel the first, draft its line again (`docs/api/09b-fulfilment.http`)                           | the live parcels' `codAmountPaise` add up to `duePaise`, on one parcel; two drafts at once do the same (A-007)            |
| Request a refund of one unit, then the same unit again before executing the first; complete an inspected return twice at once                        | the second request is `422`; one completion wins, the other `409 RETURN_ALREADY_COMPLETING`; stock +1, one refund (A-017) |
| Place a prepaid order, cancel it, then deliver its `payment.captured` webhook                                                                        | the order stays `CANCELLED`; a full refund is `REQUESTED` and listed in `/admin/payments/attention` (A-016)               |

---

## Production program Phase 2 (storefront contract, contract hygiene) — verification

Phase 2 delivers the storefront's 02B asks, contract hygiene and the checkout and account asks
(`docs/AUDIT.md` §8 lists the commits; the system design they build toward is
`docs/SYSTEM_DESIGN.md`; each contract change is in `docs/CONTRACT_CHANGES.md`, each cross-repo ask
in `docs/BC_REGISTER.md`, and each client's re-pin in `docs/handoff/`). New migrations,
in order: `20261206090000_category_listing_count` (DB_MIGRATION_PLAN §4h),
`20261206100000_public_settings_contract` (§4i, data only),
`20261206110000_checkout_session_order_number` (§4j) and
`20261206120000_customer_admin_directory` (§4k) - apply them before starting the API.

```powershell
cd backend
npm run db:deploy
npx vitest run tests/catalog.test.ts tests/sitemap-live.test.ts tests/http-cache-headers.test.ts tests/storefront-media-contract.test.ts tests/category-listing-count.test.ts tests/query-budgets.test.ts tests/rate-limit-bc5.test.ts tests/rate-limit-credentials.test.ts tests/cms-hydration.test.ts tests/orders-api.test.ts tests/storefront-api.test.ts tests/api.test.ts tests/settings-contract-migration.test.ts tests/catalog-hardening.test.ts tests/contract-registers.test.ts tests/cms-resolve-selection.test.ts tests/search.test.ts tests/seed-publish-gate.test.ts tests/republish-date.test.ts tests/cart-api.test.ts
```

| Do this                                                                                                                                                                                                                                                                          | You should see                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /api/v1/navigation/MAIN`                                                                                                                                                                                                                                                    | every CATEGORY item's `url` is `/{slug}`, the path of its entry in `/sitemap-categories.xml` (BC-4)                                                                                                                                                                                                                                  |
| Hide a product, schedule another, deactivate a parent category, then `GET /sitemap-products.xml` and `/sitemap-categories.xml`                                                                                                                                                   | none of them listed; `GET /sitemap-products-99.xml` and `-0.xml` answer 404 and create no cache entry (BC-6)                                                                                                                                                                                                                         |
| `GET /api/v1/catalog/products` anonymously, then with the customer cookies                                                                                                                                                                                                       | `Cache-Control: public, max-age=60, …`, then `private, max-age=60`; `GET /api/v1/content/home` without `device` says `Vary: User-Agent` (BC-7)                                                                                                                                                                                       |
| Set a 1200 × 1500 image as a category icon, `GET /api/v1/catalog/categories/tree`                                                                                                                                                                                                | the node's `iconMedia.sources` are SMALL, MEDIUM and LARGE; `/navigation/MAIN` icons stay THUMB and SMALL (BC-11)                                                                                                                                                                                                                    |
| `GET /api/v1/catalog/categories/tree` and `GET /api/v1/catalog/products?categorySlug=sofas&limit=1`                                                                                                                                                                              | `sofas.listingCount` equals the listing's `totalCount` (sub-categories included); `productCountCache` is unchanged (BC-12)                                                                                                                                                                                                           |
| With `INTERNAL_SSR_TOKEN` set and `RATE_LIMIT_MAX=1`, call `GET http://127.0.0.1:7180/api/v1/catalog/products` three times with `x-cw-internal: <token>`, then twice without                                                                                                     | the three pass, then 200 and 429; the token from any non-loopback address is counted (BC-5)                                                                                                                                                                                                                                          |
| `POST /api/v1/auth/login` with `{"identifier":"a@example.com","password":"x","email":"decoy@example.com"}`                                                                                                                                                                       | 422 `VALIDATION_ERROR` naming the unknown key `email` (A-019)                                                                                                                                                                                                                                                                        |
| With `AUTH_RATE_LIMIT_MAX=10`, `POST /api/v1/auth/otp/verify` eleven times for one `destination` that has no code outstanding, changing its case and padding each time                                                                                                           | ten 400 `OTP_INVALID`, then 429 `RATE_LIMITED`; another destination still answers 400 (A-019)                                                                                                                                                                                                                                        |
| Sign in as a customer, then `POST /api/v1/auth/change-password` five times with a wrong `currentPassword`, then once with the right one                                                                                                                                          | five 401 `INVALID_CREDENTIALS`, then 401 `ACCOUNT_LOCKED`; signing in now also answers `ACCOUNT_LOCKED` until `LOGIN_LOCK_MINUTES` pass (A-019)                                                                                                                                                                                      |
| `GET /api/v1/content/home?device=ALL` with an iPhone User-Agent, then with a desktop one                                                                                                                                                                                         | the same ETag, no `Vary: User-Agent`; every block has `deviceVisibility` and mobile-only and desktop-only blocks are both there; `?device=TABLET` is 422 (BC-8)                                                                                                                                                                      |
| `GET /api/v1/content/announcement?device=MOBILE` with a desktop User-Agent                                                                                                                                                                                                       | the bar meant for mobile, no `Vary: User-Agent`; without `device` it is still chosen by the User-Agent (BC-8)                                                                                                                                                                                                                        |
| Place a COD order for an in-stock piece (it confirms at once), note the variant's stock, then `POST /api/v1/me/orders/{orderNumber}/cancel` (or `POST /api/v1/admin/orders/{id}/cancel`)                                                                                         | `GET` before says `cancellable: true`; after, the stock is back by the quantity, the inventory history has one CANCELLATION row for the order, the hold is `RETURNED`, the order says `cancellable: false, cancelBlockedReason: CANCELLED`; cancelling again is 409 with `details.reason: CANCELLED` and moves nothing (BC-9, A-039) |
| With `CACHE_DRIVER=redis` against a Redis on `allkeys-lru`: `NODE_ENV=production npm run preflight`; then `redis-cli CONFIG SET maxmemory-policy noeviction` and again. Run `CLEARWOOD_TEST_REDIS_URL=redis://127.0.0.1:6381 npx vitest run tests/redis-integration.test.ts`     | `FAIL redis never evicts … allkeys-lru; set maxmemory-policy noeviction`, then `PASS … maxmemory N bytes`; the Redis tests prove every key (the cache epoch included) has a TTL (A-176)                                                                                                                                              |
| `GET /api/v1/catalog/resolve?path=/sof%C3%A1`                                                                                                                                                                                                                                    | 200 `{ type: NOT_FOUND, statusCode: 404 }` (it was 422); `?path=/products/kabir-3-seater-fabric-sofa` still resolves the product (A-153)                                                                                                                                                                                             |
| `GET /api/v1/settings/public` after `npm run db:deploy`                                                                                                                                                                                                                          | `fulfilment.return_window_days` is the number `7`; there is no `site.free_shipping_threshold`; `pricing.free_shipping_threshold_paise` is `5000000` (A-147)                                                                                                                                                                          |
| On a MANUAL collection ordered C, A, B: `PUT /api/v1/admin/catalog/collections/{id}/products` with A, B, C, D, then `GET` the same path and `GET /api/v1/catalog/products?collectionSlug={slug}`                                                                                 | both list C, A, B, D: the kept products hold their places and D is added at the end (A-059)                                                                                                                                                                                                                                          |
| `GET /openapi.json` (or browse `/docs`)                                                                                                                                                                                                                                          | `/api/v1/cart/reorder`, `/api/v1/wishlists/{id}/items/{itemId}/move-to-cart`, `/api/v1/me/addresses/{id}`, `/api/v1/auth/logout` and the other routes the storefront calls are documented; `docs/openapi-debt.json` counts 133, all under `/api/v1/admin` except `/openapi.json` and `/media-signed/*` (A-155)                       |
| `docs/BC_REGISTER.md`, then `npm run docs:handoff --workspace backend`                                                                                                                                                                                                           | one row per ask, BC-1 to BC-39, AG-1 and AG-2, each with owner repo, status, closing commit and phase; the command prints `unchanged` for both `docs/handoff/*.md` (after a new CONTRACT_CHANGES row it prints `updated` and the row appears in each client's words) (A-157)                                                         |
| Any cart write the storefront sends (`PATCH`/`DELETE /api/v1/cart/items/{lineId}`, the three line moves, `POST /api/v1/cart/reorder`, `DELETE /api/v1/cart`, `PUT /api/v1/cart/pincode`, `POST`/`DELETE /api/v1/cart/coupon`) with `If-Match: <a version older than the cart's>` | 409 `CART_CONFLICT` with `details.currentVersion` and the cart unchanged; with the current version it succeeds and the version moves (BC-24 regression test)                                                                                                                                                                         |
| `GET /api/v1/checkout/{sessionId}` before and after `POST …/place`                                                                                                                                                                                                               | `orderNumber` is `null`, then the placed order's number (the same one place answered) (BC-30)                                                                                                                                                                                                                                        |
| `POST /api/v1/checkout/init` with `customerNote`, then `PATCH` it, then `POST …/place` with another `customerNote`                                                                                                                                                               | each answer carries the latest note as `customerNote`; the placed order's note is the one sent with place (BC-36)                                                                                                                                                                                                                    |
| `POST /api/v1/checkout/init` for a small cart, for four storage benches (above ₹50,000), and to pincode 751001                                                                                                                                                                   | the COD method's `unavailableCode` is `null`, `LIMIT` and `PINCODE`; with `COD_ENABLED=false` it is `DISABLED`, and the online method is `ONLINE_UNAVAILABLE` whenever online payment is off (BC-37)                                                                                                                                 |
| `POST /api/v1/checkout/init` as a guest with no `contact`, with `contact: {}`, then with only an email                                                                                                                                                                           | 422 `CONTACT_REQUIRED` (`details.field` `contact.email`) twice and no session, then 201; a landline is 422 `VALIDATION_ERROR` (BC-31)                                                                                                                                                                                                |
| `PATCH /api/v1/checkout/{sessionId}` to an address at a pincode marked not delivered to; `POST …/init` to Mumbai from a cart whose delivery check holds that pincode                                                                                                             | 422 `NOT_SERVICEABLE` with `details.pincode` and the session unchanged; then 201 and a ready checkout, the cart's pincode now Mumbai's (BC-33)                                                                                                                                                                                       |
| `GET /api/v1/track/shipments/{awb}` eleven times in a minute from one client, with any AWBs                                                                                                                                                                                      | the 11th is 429 `RATE_LIMITED` with `RateLimit-Policy: 10;w=60`; another client is unaffected (BC-32; the suite proves the wiring and the limiter, which tests otherwise skip)                                                                                                                                                       |
| `GET /api/v1/me/orders/{orderNumber}/shipments` and `.../documents` as the order's customer, then `GET /openapi.json`                                                                                                                                                            | each parcel has exactly the keys of `ShipmentTrackingDto` (`timeline[]`, `items[].variantName`) and each document exactly those of `OrderDocumentDto`; the `ShipmentTracking` and `OrderDocument` schemas list the same keys (BC-34)                                                                                                 |
| `PUT /api/v1/admin/content/settings` with `{"checkout.assisted_enquiry_form": "bulk-order", "shipping.typical_eta_days": {"min": 3, "max": 6}}`, then `GET /api/v1/settings/public`; then the same PUT with both `null`                                                          | both keys appear (the estimate as an object) only after the first PUT and are gone after the `null` one; `{"min": 7, "max": 3}` is 422 and writes nothing; while a form key is set, `POST /api/v1/enquiries` with it is 201 (BC-35, BC-38)                                                                                           |
| `POST /api/v1/auth/login` with a guest `cw_cart` cookie whose cart has a line, then again without one                                                                                                                                                                            | `mergeReport.merged` is true with `added + incremented` 1 and the cookie is cleared in the same answer; without the cookie, `mergeReport: null`; register and OTP verify answer the same field (BC-26)                                                                                                                               |
| Sign in twice as one customer, `GET /api/v1/auth/sessions` with the first session, then `POST /api/v1/auth/sessions/revoke-others` and a refresh with the second                                                                                                                 | two sessions, `isCurrent` on the first, `meta.total` 2; revoke-others answers `{"sessionsRevoked": 1}` and the second's refresh is 401 `TOKEN_INVALID`; `DELETE /api/v1/auth/sessions/{another customer's id}` is 404 (BC-27)                                                                                                        |
| With `DEV_OUTBOX_ENABLED=true` (not production): `POST /api/v1/auth/forgot-password` for a customer, then `GET /api/v1/dev/outbox?to={email}&limit=1`; then without the flag; then `npm run check:production` with the flag on                                                   | `data[0].token` resets the password through `POST /api/v1/auth/reset-password`; without the flag the route is 404; check:production fails naming `DEV_OUTBOX_ENABLED` (BC-28)                                                                                                                                                        |
| Signed in, `POST /api/v1/auth/me/close` with `{"confirm": "close my account", "password": "<password>"}` and the CSRF header; then sign in again, and register again with the same email                                                                                         | `{"closed": true}` and the cookies cleared; the customer row is `CLOSED` with no name, email or phone, its addresses, wishlists and recently viewed are gone, its orders unchanged; the old sign-in is 401 `INVALID_CREDENTIALS` and the same email registers a new account (BC-29)                                                  |
| As an Order Manager, `GET /api/v1/admin/customers?q=aarav`, then `POST /api/v1/admin/customers/{id}/status` with `{"status": "BLOCKED", "reason": "...", "version": 0}` and the CSRF header                                                                                      | the customer is found by name, email or phone; after the block their `GET /api/v1/auth/me` is 401 `ACCOUNT_DISABLED` and every refresh token is revoked; a stale `version` is 409 `STALE_RESOURCE`; the audit log has the reason (AG-1)                                                                                              |

The phase gate's 85 % of lines in every touched file (A-159) needed three more test files:
`admin-content-walk`, `admin-catalog-walk` and `env-validation` (under `backend/tests/`); run them
with the rest through `.\local-stack\stack.ps1 backend-test --coverage` from `admin_clearwood`.

---

## Production program Phase 3 (Razorpay behind its flag, the money ledger, the worker) — verification

Phase 3 makes online payment production-complete behind `RAZORPAY_ENABLED=false`, records COD money,
corrects the GST documents and moves scheduled work into `clearwood-worker` (`docs/AUDIT.md` §8 lists
the commits; each contract change is in `docs/CONTRACT_CHANGES.md`, each cross-repo ask in
`docs/BC_REGISTER.md`).

| Do this                                                                                                                                                                                                                                                                                                                             | You should see                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /api/v1/admin/orders/{id}/status { "status": "CANCELLED" }` on a confirmed order (also `EXPIRED`, `PAYMENT_FAILED`, `REFUNDED`, `PARTIALLY_REFUNDED`)                                                                                                                                                                         | `422 STATUS_REQUIRES_ACTION` with `details.action` (`CANCEL` or `REFUND`) and `details.use` naming the cancel or refunds route; the order is unchanged (A-030)                                                                                                                                                                                                                       |
| Point `RAZORPAY_API_BASE` at a server that resets the connection after reading a refund POST (the suite's fake Razorpay: `npx vitest run tests/razorpay-driver.test.ts tests/razorpay-flows.test.ts`)                                                                                                                               | one POST, carrying `X-Refund-Idempotency: cw-refund-<refund id>-<attempt>` (a retry after a refund Razorpay failed sends a new attempt number, because a reused key would replay the failure); the refund is `PENDING_VERIFICATION` with its capacity held, and reconciliation books the one refund Razorpay made (A-011)                                                            |
| Deliver two signed `payment.captured` bodies for two orders with the same `created_at`, each with its own `x-razorpay-event-id`; then deliver the first again twice at once                                                                                                                                                         | both orders `CONFIRMED`; the redeliveries are two `DUPLICATE` rows named `<event id>:dup:<uuid>`. Without the header an event is identified by `sha256:<hash of the raw body>`, never by `event:created_at` (A-012)                                                                                                                                                                  |
| With the fake Razorpay answering refunds `pending` (`npx vitest run tests/razorpay-flows.test.ts -t A-013`): execute a refund, then deliver `refund.processed`, then the earlier `refund.created`; on another, deliver `refund.failed` after it was booked                                                                          | the first is `PROCESSING` with nothing booked until `refund.processed`, then `PROCESSED` and booked, and stays so; the second is `FAILED`, the order's `refundedPaise` and the line's `refundedQty` are back where they were, and the attention queue lists it (A-013)                                                                                                               |
| With the fake Razorpay (`npx vitest run tests/razorpay-flows.test.ts -t A-014`): place an online order, deliver `payment.failed` for one payment and then a capture for a second payment on the same Razorpay order; on another order, deliver `payment.failed` and then a late capture of that same payment                        | after the failure the order is still `PENDING_PAYMENT`, its stock hold `RESERVED` and the attempt `FAILED`; both orders end `CONFIRMED` - the first with two payments (`FAILED`, then `CAPTURED`), the second with one, `CAPTURED` (A-014)                                                                                                                                           |
| With the fake Razorpay (`npx vitest run tests/razorpay-flows.test.ts -t A-015`): place online orders; pay one at Razorpay with every webhook lost, authorise another, fail a third; lapse their holds and run `POST /api/v1/admin/orders/reconcile`                                                                                 | the paid order is `CONFIRMED`, its stock sold; the others stay `PENDING_PAYMENT` with their holds (`waiting`) until Razorpay captures the authorised one (in `MANUAL` mode reconciliation captures it, once) or the failed one's capture window ends (default 4320 minutes) (A-015)                                                                                                  |
| With the fake Razorpay (`npx vitest run tests/razorpay-flows.test.ts -t A-018`): pay an online order (Razorpay answers its transfers `pending`), refund one unit, then have Razorpay process the transfers                                                                                                                          | the legs stay `PENDING` and the refund's shares wait on them (`AWAITING_TRANSFER`, nothing reversed); once processed each share is reversed and every leg's reservation is back to 0 (A-018, A-163)                                                                                                                                                                                  |
| Lose the answer to a transfer request (or to a reversal); once it is overdue (10 minutes), run `POST /api/v1/admin/orders/reconcile`                                                                                                                                                                                                | each leg (or reversal) is read back by the notes it carries and recorded as Razorpay holds it; nothing is sent a second time (A-018)                                                                                                                                                                                                                                                 |
| `POST /api/v1/admin/orders/{id}/retry-transfers` twice at once on failed legs; `POST /api/v1/admin/reversals/{id}/retry` with an `Idempotency-Key`, then again with the same key, then without one                                                                                                                                  | each leg is sent once; the reversal is `PROCESSED`, the repeat replays it (`Idempotent-Replay: true`), and the third is 409 `REVERSAL_NOT_RETRYABLE` (A-018)                                                                                                                                                                                                                         |
| With the fake Razorpay (`npx vitest run tests/razorpay-flows.test.ts -t A-032`): deliver `payment.authorized`, hold it once it has read the payment, deliver `payment.captured`, then let the authorisation finish                                                                                                                  | the payment stays `CAPTURED` and the order `CONFIRMED`: every payment status write is predicated on the statuses allowed before it (A-032)                                                                                                                                                                                                                                           |
| With the fake Razorpay (`npx vitest run tests/razorpay-flows.test.ts -t A-034`): one refund awaiting verification and another reserved on the same order; run two verifications at once, and book one processed refund twice at once                                                                                                | Razorpay is asked once and the refund booked once: `refundedPaise` rises by that refund alone and the other refund's reservation is intact (A-034)                                                                                                                                                                                                                                   |
| `npx vitest run tests/job-runner.test.ts`: two job runners offer `payment-reconciliation` while an unpaid order's hold has lapsed; then hold the job's lease and press Reconcile (`POST /api/v1/admin/orders/reconcile`)                                                                                                            | the order is `EXPIRED` and its hold released within one interval, `runCount` rose by exactly 1 and the run left its metric on the row; the click answers 409 `RECONCILIATION_RUNNING`, and runs once the lease is free (A-028)                                                                                                                                                       |
| `npm run job --workspace backend -- payment-reconciliation --force`, then `npm run dev:worker --workspace backend`                                                                                                                                                                                                                  | one leased run printed as JSON; the worker logs `clearwood-worker started` and one `job run completed` line per job run; `JOBS_IN_PROCESS=true` with `NODE_ENV=production` refuses to start (A-028)                                                                                                                                                                                  |
| `npx vitest run tests/razorpay-flows.test.ts -t A-033`: deliver a signed `payment.captured` whose transfer call takes 6 s, then run `npm run job -- webhook-processing`                                                                                                                                                             | answered `RECEIVED` in under a second with the order still `PENDING_PAYMENT`; after the run it is `CONFIRMED`, the transfer was sent once and the event is `PROCESSED` (A-033)                                                                                                                                                                                                       |
| Make storing an event fail, then outlast `WEBHOOK_ACK_DEADLINE_MS`, and deliver it again; hold an event's lease and replay it (`POST /api/v1/admin/webhooks/:id/replay`)                                                                                                                                                            | 503 `WEBHOOK_NOT_STORED` twice, then `DUPLICATE` and one confirmation; the replay is 409 `WEBHOOK_BUSY` while the lease is live and processes it once it has run out; a delivery older than the replay window is applied from Razorpay's current state (A-033)                                                                                                                       |
| `npx vitest run tests/razorpay-flows.test.ts -t A-029`: fail a capture's confirmation part-way, then replay it; deliver the capture of an order a crash left waiting with its payment CAPTURED                                                                                                                                      | the failed event leaves the payment uncaptured and the order `PENDING_PAYMENT`; the replay confirms it once (one history row) with its transfers and one email; the stuck order is `CONFIRMED` by the next delivery (A-029)                                                                                                                                                          |
| Pay with `POST /api/v1/checkout/verify`, then run `npm run job -- order-follow-up` (or let the worker run)                                                                                                                                                                                                                          | verify answers `CONFIRMED` with the units sold but no transfer and no email yet; the job sends the transfers and one `ORDER_CONFIRMED` email, and after a failed step retries 1, 4, 16 … minutes on with `followUpError` set (A-029)                                                                                                                                                 |
| `npx vitest run tests/razorpay-flows.test.ts -t A-031`: verify a payment Razorpay reports authorised, failed, or cannot report (503); verify one for an order cancelled first                                                                                                                                                       | `PAYMENT_PENDING` with the payment AUTHORIZED and the hold kept (MANUAL: the next reconciliation run captures and confirms it); `PAYMENT_FAILED` with the order payable; a 200 `PAYMENT_PENDING`, never a 5xx; `REFUND_REQUESTED` with `refundPaise` (A-031)                                                                                                                         |
| `npx vitest run tests/razorpay-flows.test.ts -t A-040`: put orders into the A-029, A-032, A-027 and A-017 end states; cancel an order whose payment Razorpay captures later with its webhooks lost, then reconcile                                                                                                                  | each fails its named ledger check, every check carries `unit`; reconciliation records the closed order's money and asks for its refund once (`refundsRequested`), and the attention queue lists it as CAPTURE_ON_CLOSED_ORDER with its `orderId` (A-040, BC-40 – BC-42)                                                                                                              |
| `npx vitest run tests/checkout-session.test.ts tests/placement-concurrency.test.ts -t "A-027\|A-083"`: fail the split's insert during a place; deactivate the primary split account and place; place sixteen orders at once with `connection_limit=8`                                                                               | a 5xx with no order, no hold, no coupon slot, and the next place succeeds; nothing held when the split cannot be computed; all sixteen placed, each with its hold and split (before: they starved the pool) (A-027, A-083)                                                                                                                                                           |
| `PUT /api/v1/admin/payments/settings {"codEnabled":false}`, then `GET /api/v1/checkout/{id}` and `POST /api/v1/checkout/{id}/place {"paymentProvider":"COD"}` (A-037)                                                                                                                                                               | methods[] COD has `unavailableCode` DISABLED and place answers 422 COD_UNAVAILABLE; with `{"codEnabled":true,"codFeePaise":4900}` COD's `feePaise` is 4900, its `grandTotalPaise` includes the fee and its tax, and the placed order's `shippingPaise` carries it                                                                                                                    |
| `PUT /api/v1/admin/payments/settings {"codMaxOpenPerPhone":2}`, then a third guest COD checkout for the same phone; with `{"codGuestVerification":"OTP"}` (development), `POST /api/v1/checkout/{id}/contact/code` and `.../contact/verify {"code":<devCode>}` (A-026)                                                              | the third session lists COD with `OPEN_ORDER_LIMIT` and place answers 422 COD_UNAVAILABLE; with OTP on, COD is `CONTACT_UNVERIFIED` until the code is verified, then offered (`contactPhoneVerified` true)                                                                                                                                                                           |
| `POST /api/v1/admin/orders/{id}/cod-collected` with an `Idempotency-Key` on a delivered COD order, then a refund on it executed with `{"payout":{"method":"UPI","reference":"UTR412345678901"}}` (A-038)                                                                                                                            | the COD payment is CAPTURED, the order `paidPaise` = its total and `duePaise` 0 with status, stock and transfers unchanged; the refund is PROCESSED with `payoutReference` and no provider refund                                                                                                                                                                                    |
| Quote a Maharashtra address for a line whose taxable value is odd in paise; refund one unit of a three-unit paid order three times (`POST /api/v1/admin/orders/{orderNumber}/refunds`, approve, execute), then `POST /api/v1/admin/refunds/{id}/credit-note` and `GET /api/v1/admin/orders/{id}/ledger-check` (A-036, A-075, A-076) | `taxSplit` CGST equals SGST; the three refunds' tax adds up to the line's goods tax exactly (the delivery's tax goes back with the delivery); the credit note prints each head as stored, a delivery row when the delivery went back, and totals the refund; the ledger runs `refund_tax_heads_match_*`, `refunded_*_within_invoice` and `refund_parts_sum_to_amount_*`, all passing |
| Refund the stool of a paid stool-and-bench order before dispatch (`POST /api/v1/admin/orders/{orderNumber}/refunds`, approve, execute), then `POST /api/v1/admin/orders/{orderNumber}/shipments {"manual":true}` and move it to DELIVERED; `npm run orders:refund-status --workspace backend` (A-078)                               | the order stays CONFIRMED with `paymentStatus` PARTIALLY_REFUNDED and is not cancellable (REFUNDED); the parcel carries the bench alone (`remaining[]` shows the stool `withdrawn` 1); delivered, the order is DELIVERED and FULFILLED; the script lists orders whose `paymentStatus` disagrees with their refunds and changes nothing without `-- --apply`                          |
| Place an online order while Razorpay cannot be reached (the mock's `timeout` scenario: 504, the order PAYMENT_FAILED), then `POST /api/v1/checkout/init` on the same cart and place again; then place once more (A-080)                                                                                                             | init answers the same session with `orderId` null; the second place creates a new order with `requiresPayment` true, a `providerOrderId` and `prefill`; the third answers that same order with identical fields                                                                                                                                                                      |
| `npx vitest run tests/predicated-writes.test.ts -t A-164`: two `PATCH /api/v1/admin/payments/split-rules/{id}` (and split-accounts) sent together from the same `version` (A-164)                                                                                                                                                   | one answers 200, the other 409 STALE_RESOURCE `{expected, actual}`; the row's version moved by one                                                                                                                                                                                                                                                                                   |
| `npm run build`, then `CACHE_DRIVER=redis npm run preflight` in backend/; and `CLEARWOOD_TEST_REDIS_URL=redis://127.0.0.1:6380 npx vitest run tests/redis-integration.test.ts tests/cache-driver.test.ts -t A-180` (A-180)                                                                                                          | `[build] release 0.1.0+<commit> -> dist/release.json`; `PASS  cache keys carry the release (A-180) — 0.1.0+<commit> (stamped by npm run build)`; the tests: a release never reads another release's entries, an edit from either release drops both, the view window is shared                                                                                                       |
| `npx vitest run tests/refund-reservation.test.ts tests/predicated-writes.test.ts -t "retried without room\|money status"` (the Phase 3 sweep, class 3)                                                                                                                                                                              | a FAILED refund retried without room stays FAILED with no lock and no provider call; no payment, refund, transfer, reversal or webhook-event status is written by a plain update                                                                                                                                                                                                     |
| `npx vitest run tests/orders-api.test.ts -t "cash on delivery"` (the Phase 3 sweep, class 5)                                                                                                                                                                                                                                        | a COD placement that dies at its confirmation gives every held unit back once the order expires; one whose sale fails for a moment answers 201 CONFIRMED and the worker makes the sale                                                                                                                                                                                               |
| `npx vitest run tests/orders-api.test.ts -t "still on its way at the cancel"` (the Phase 3 sweep, class 4)                                                                                                                                                                                                                          | a paid order of 2 with a 1-unit restocking refund approved, then cancelled, then the refund executed: stock back to where it started, not one more                                                                                                                                                                                                                                   |
| `npx vitest run tests/fulfilment-api.test.ts -t "counts only parcels going out"` (the Phase 3 sweep)                                                                                                                                                                                                                                | a line of 2 with 1 delivered and a return parcel carrying it back reports `shipped: 1, remaining: 1`                                                                                                                                                                                                                                                                                 |
| `npx vitest run tests/fulfilment-api.test.ts -t "owes a unit again"` (the Phase 3 sweep, class 5)                                                                                                                                                                                                                                   | bench delivered, stool refunded (FULFILLED), the refund then reported failed: paymentStatus CAPTURED, fulfillmentStatus PARTIALLY_FULFILLED, the stool remaining 1                                                                                                                                                                                                                   |
| `npx vitest run tests/orders-api.test.ts -t "cancel died before it did"` (the Phase 3 sweep, class 5)                                                                                                                                                                                                                               | a paid order cancelled by a process that died before asking for its refund: one reconciliation run asks for it (REQUESTED, the full amount, `…/CANCEL/REFUND`), a second asks for nothing more                                                                                                                                                                                       |
| `npx vitest run tests/orders-api.test.ts -t "closed order still keeps"` (the Phase 3 sweep, class 7)                                                                                                                                                                                                                                | a hold left RESERVED on a cancelled order is RELEASED (reason RECONCILED_ORPHAN) by one reconciliation run, and the variant's reservedQty is back where it was                                                                                                                                                                                                                       |
| `npx vitest run tests/shopper-refund.test.ts tests/orders-api.test.ts -t "money going back\|customer cancels, and still refunds"` (Phase 3: the storefront's refund words)                                                                                                                                                          | a cancelled paid order says `refund: { state: REQUESTED, pendingPaise: <total>, refundedPaise: 0, lastProcessedAt: null }`; the state follows the least settled refund                                                                                                                                                                                                               |
| `POST /api/v1/admin/refunds/{id}/execute` that Razorpay refuses, then `GET /api/v1/admin/audit-logs?entity=Refund&entityId={id}`                                                                                                                                                                                                    | 502 `REFUND_PROVIDER_FAILED`; the audit log holds a CRITICAL row naming the admin with `meta.outcome` FAILED and `meta.error.code` REFUND_PROVIDER_FAILED (A-188)                                                                                                                                                                                                                    |
| `npm run check:production` with random values for the app's secrets and `RAZORPAY_ENABLED=true`, no Razorpay keys                                                                                                                                                                                                                   | exit 1 naming `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` and `RAZORPAY_WEBHOOK_SECRET` (not set); production refuses to boot the same way (D4)                                                                                                                                                                                                                                         |

## Production program Phases 4–5 (manual fulfilment, P1 correctness, the clients' asks) — verification

Phases 4 and 5 make the shop that runs today (cash on delivery, manual shipping, staff-operated
returns, the catalogue, the CMS, the admin) correct under concurrency, crashes, retries and bad
input (`docs/AUDIT.md` §8 "Phases 4–5" lists the commits per Part; each contract change is in
`docs/CONTRACT_CHANGES.md`, each cross-repo ask in `docs/BC_REGISTER.md`).

| Do this                                                                                                                                                                                                                                                                        | You should see                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npx vitest run tests/error-handler.test.ts` (A-053): a Prisma error for an unreachable, slow or exhausted database, a raw query failing with MySQL 2013, a value longer than its column (P2000), a missing table (P2021)                                                      | 503 `SERVICE_UNAVAILABLE` with a `Retry-After` header, logged at error (never 400 `DATABASE_ERROR`); 422 `VALUE_TOO_LONG` with `details.field`; 500 `DATABASE_ERROR` for the schema fault                                                                                                                                                                                               |
| `POST /api/v1/admin/cms/pages` (also stores and help articles) with a slug another record uses (UX-58)                                                                                                                                                                         | 409 `SLUG_TAKEN` with `details.field: "slug"`                                                                                                                                                                                                                                                                                                                                           |
| Start the API or any `npm run` script without `NODE_ENV`; `POST /api/v1/auth/otp/request` in development with and without `OTP_DEV_CODE_ENABLED=true` (A-022)                                                                                                                  | the process refuses to boot and names `NODE_ENV`; `devCode` is echoed only with the switch on; `npm run check:production` refuses `NODE_ENV` other than `production`, `DEV_OUTBOX_ENABLED=true`, `JOBS_IN_PROCESS=true` and `OTP_DEV_CODE_ENABLED=true`, while `npm run preflight` outside production accepts the development switches                                                  |
| `npx vitest run tests/request-context.test.ts tests/notifications.test.ts` (A-023): sign in with a 2 KB `User-Agent`, a 300-character `Referer` and a malformed `X-Forwarded-For`; send an email whose subject outgrows its log column                                         | 200 and one audit row whose `userAgent` is clipped to its column and whose IP is valid or null; a sign-in identifier longer than its column answers 401 and keeps its attempt; the email is sent and its log row holds the clipped subject                                                                                                                                              |
| `npx vitest run tests/errors.test.ts tests/app-security.test.ts` (A-024): a gzip body that does not decode, a `Content-Encoding: br` body, a `charset=latin1` JSON body, a form of 1001 fields, a body cut off mid-request                                                     | 400 `MALFORMED_BODY`, 415 `UNSUPPORTED_CONTENT_ENCODING`, 415 `UNSUPPORTED_CHARSET`, 413 `PAYLOAD_TOO_LARGE`, 400 `REQUEST_ABORTED`; never 500                                                                                                                                                                                                                                          |
| `POST /api/v1/admin/media/upload` with a PDF, an MP4, an iPhone `.heic` photo and a `.mov`; attach the PDF as a gallery image (`POST /api/v1/admin/products/{id}/media`) (A-024 and its siblings)                                                                              | the PDF and MP4 answer 201 `DOCUMENT`/`VIDEO`, `READY`, `variants: []`, stored as uploaded; the HEIC and the MOV answer 415 `UNSUPPORTED_FILE_TYPE`; the attach answers 422 `MEDIA_KIND_NOT_ALLOWED` with `details.field: "items.0.role"` and `allowedRoles`                                                                                                                            |
| `node --version`, then `npm run preflight` on a Node older than 22.12.0 (A-024 sibling); `npm audit --omit=dev`                                                                                                                                                                | preflight refuses the older Node by its full version; the audit lists only the advisories AUDIT Appendix G triages (Phases 4–5 table)                                                                                                                                                                                                                                                   |
| `npx vitest run tests/documents.test.ts`, and `npm test --workspace shared` (A-035): issue an invoice at 2027-03-31T19:00:00Z (00:30 IST on 1 April)                                                                                                                           | the invoice is numbered in the 2027-28 series and dated 01/04/2027; every date a person reads is the IST day                                                                                                                                                                                                                                                                            |
| `GET /api/v1/admin/reports?type=SALES&from=2027-03-01&to=2027-03-31` and the admin lists' date filters (A-082 and its class); `from=2027-02-30`                                                                                                                                | the range covers 00:00 IST on 1 March up to, not including, 00:00 IST on 1 April; an impossible date or zone-less date-time is 422 `VALIDATION_ERROR`                                                                                                                                                                                                                                   |
| `GET /api/v1/search?q=कुर्सी` after naming a product "आराम कुर्सी"; then `?q=कीमत` (A-189)                                                                                                                                                                                     | `normalizedQuery` is `कुर्सी` and the product is found; the second search, which shares only the letter क, does not list it                                                                                                                                                                                                                                                             |
| `GET /api/v1/admin/roles`; delete an admin who holds a role, then `DELETE /api/v1/admin/roles/{id}` (UX-75)                                                                                                                                                                    | every role answers `adminCount`; a role held by an admin answers 409 with `details.holders` equal to it; once its only holder is deleted it answers `adminCount: 0` and deletes with 200                                                                                                                                                                                                |
| `GET /api/v1/admin/notifications/logs?limit=20` (UX-16)                                                                                                                                                                                                                        | each row tied to an order answers its `orderNumber` (`CW/…`) and `shipmentId`; a row about no order answers `orderNumber: null`                                                                                                                                                                                                                                                         |
| Place a cash-on-delivery order (`POST /api/v1/checkout/{id}/place {"paymentProvider":"COD"}`), then `GET /api/v1/admin/notifications/logs` (A-183)                                                                                                                             | one row for the order, `ORDER_CONFIRMED_COD`, whose email says the amount due on delivery; no ORDER_PLACED and no ORDER_CONFIRMED                                                                                                                                                                                                                                                       |
| Sign in to the admin from Chrome on Windows and from an iPhone, refresh the first an hour later, then `GET /api/v1/admin/auth/sessions` and `POST /api/v1/admin/auth/logout-all` (A-178, UX-77)                                                                                | the first session's `createdAt` is its sign-in and `lastUsedAt` its renewal; the second's `lastUsedAt` is null; `deviceLabel` is "Chrome on Windows" and "Safari on iPhone"; logout-all answers `sessionsRevoked: 2`                                                                                                                                                                    |
| `npx vitest run tests/checkout-session.test.ts -t A-132`: place an online order while Razorpay never answers                                                                                                                                                                   | 502 `PAYMENT_PROVIDER_UNAVAILABLE` (`details.outcome` UNKNOWN) within the budget, never 500 or 400 (A-132)                                                                                                                                                                                                                                                                              |
| `npx vitest run tests/request-deadline.test.ts`                                                                                                                                                                                                                                | the signal aborts at `REQUEST_DEADLINE_MS` or when the client goes away; Razorpay, the mock, Shiprocket and an awaited revalidation stop there and send nothing after it; no deadline outside a request (A-132)                                                                                                                                                                         |
| `POST /api/v1/admin/search/reindex?entityType=BRAND`, then `GET /api/v1/admin/jobs/{id}` every 2 s (worker running, or `JOBS_IN_PROCESS=true`)                                                                                                                                 | 202 at once, `PENDING`; then RUNNING with `progress`, then SUCCEEDED with `result {total, processed, written, failed, errors}` (A-132)                                                                                                                                                                                                                                                  |
| `POST /api/v1/admin/jobs {"kind":"collections.evaluate-all"}` twice at once; `{"kind":"nope"}`; as an admin without `catalog.collection.update`                                                                                                                                | both 202 with one `id`; 422 with `details.field`; 403 with a PERMISSION_DENIED audit row (D12)                                                                                                                                                                                                                                                                                          |
| Validate an import (`POST /api/v1/admin/catalog/import/{entity}`, dry run), then `POST /api/v1/admin/jobs {"kind":"catalog.import.commit","options":{"importJobId":"<id>"}}`                                                                                                   | 202; the import COMPLETED from its kept file, nothing attached; a worker stopped mid-commit resumes it after the 60 s lease (A-132)                                                                                                                                                                                                                                                     |
| `npx vitest run tests/event-outbox.test.ts` (A-129)                                                                                                                                                                                                                            | a write and its outbox row commit together or not at all; a failed delivery is retried after a back-off and is DEAD after `OUTBOX_MAX_ATTEMPTS`; the API's fast path and the drain race for one row and deliver it once; a category move and a write reaching more than 100 products are left to the worker                                                                             |
| Rename a product (`PATCH /api/v1/admin/catalog/products/{id}`), then `GET /api/v1/search?q=<the new name>` a second later; `SELECT status, COUNT(*) FROM OutboxEvent GROUP BY status`                                                                                          | the product is found under its new name; its outbox row is DONE and none is left PENDING (A-129)                                                                                                                                                                                                                                                                                        |
| With no worker and `JOBS_IN_PROCESS=false`, change a price list (`PATCH /api/v1/admin/pricing/price-lists/{id}`); then start the worker (`npm run dev:worker`)                                                                                                                 | 200 at once; the listing prices stay as they were and the row stays PENDING while no worker runs, then follow the change within about 10 s of the worker starting (A-129)                                                                                                                                                                                                               |
| `GET /api/v1/admin/payments/attention` after an outbox row went DEAD (`npx vitest run tests/event-outbox.test.ts -t "DEAD row"`)                                                                                                                                               | `outbox[]` lists it as `OUTBOX_DEAD` with its topic, record, attempts, error and a `reason` that says nothing retries it; `canRetry: false` (A-129)                                                                                                                                                                                                                                     |
| `npm test --workspace shared`, then `npx vitest run tests/pricing-api.test.ts tests/admin-content-walk.test.ts` with `TZ=UTC` (the Part A sweep, S4): save a price adjustment with `startsAt: "2027-04-01T10:00"`, then with `"04/01/2027 10:00"` and `"2027-02-30T10:00:00Z"` | the first is stored as `2027-04-01T04:30:00.000Z` (10:00 IST, whatever the server's zone); the other two answer 422 `VALIDATION_ERROR`; a window end sent as `2027-04-01` keeps the whole IST day                                                                                                                                                                                       |
| `POST /api/v1/auth/change-password` with a weak `newPassword`; `POST /api/v1/auth/register` with a 192-character email (the Part A sweep, S5 and overflow)                                                                                                                     | 422 `VALIDATION_ERROR` with `details.field: "newPassword"`; 422 whose issue on `email` says `too_big` with `maximum: 191`, before any database work                                                                                                                                                                                                                                     |
| `npx vitest run tests/request-column-limits.test.ts tests/cms-faq-help.test.ts`                                                                                                                                                                                                | every write schema's cap fits its column; a help article of 21,846 Hindi characters answers 422 `too_big` with `maximum: 21845`, never `VALUE_TOO_LONG` from MySQL                                                                                                                                                                                                                      |
| `npm run check:production` with `NODE_ENV=production` and `CSRF_ENABLED=false`, then with `SEED_DEMO=true` (the Part A sweep, S6)                                                                                                                                              | both refused, naming the key; unset, both pass                                                                                                                                                                                                                                                                                                                                          |
| `npx vitest run tests/retention.test.ts tests/retention-register.test.ts` (A-114)                                                                                                                                                                                              | every operational table's expired rows go and its live ones stay (a live session's sign-in row, a PENDING outbox event, a guest list a valid cookie can read); a model without a retention entry fails the register test                                                                                                                                                                |
| `POST /api/v1/admin/jobs {"kind":"retention.purge","options":{}}` as a holder of `system.setting.update`, then `GET /api/v1/admin/jobs/{id}` (A-114)                                                                                                                           | 202, then SUCCEEDED with `result {unfinished: false, deleted, tables, anonymised, failed: {}}`; asked while the hourly run holds the lease: FAILED `RETENTION_PURGE_RUNNING`                                                                                                                                                                                                            |
| Stop the worker while an import commits; start it again 30 minutes later, or run `npm run job --workspace backend -- stuck-job-reaper --force` once the import has been silent that long (A-114)                                                                               | the import is FAILED with one error on row 0, "This import stopped part-way: the server restarted while it ran. …"; an import a job-form commit still holds a lease on is left alone                                                                                                                                                                                                    |
| As a guest, fill the default wishlist to its cap, then save one more product (`POST /api/v1/wishlists/{id}/items`), and add something to the cart (A-202)                                                                                                                      | the refused save answers 422 `WISHLIST_FULL` with no `Set-Cookie`; the cart add answers 201 and renews `cw_cart`                                                                                                                                                                                                                                                                        |
| `npx vitest run tests/allowed-actions.test.ts` (D10)                                                                                                                                                                                                                           | every action offered in every status the walk reaches is accepted by its route; every action not offered is refused                                                                                                                                                                                                                                                                     |
| `GET /api/v1/admin/orders/{id}` for a confirmed order, then draft a parcel and `GET /api/v1/admin/shipments/{shipmentNumber}` (D10)                                                                                                                                            | the order lists SHIP, CANCEL, REFUND…; the parcel lists CHANGE_STATUS with `toStatuses` never including AWB_ASSIGNED or PICKUP_SCHEDULED, plus ASSIGN_AWB and CANCEL                                                                                                                                                                                                                    |
| `POST /api/v1/admin/orders/{orderNumber}/shipments` with no `Idempotency-Key`, then twice with one key (A-042)                                                                                                                                                                 | 422 `VALIDATION_ERROR` naming `details.header`; then 201, and the same parcel again with `Idempotent-Replay: true`                                                                                                                                                                                                                                                                      |
| `POST …/shipments {"manual":true,"courierName":"Delhivery","awbNumber":" dl 123 ","trackingUrl":"https://…"}`, then the same AWB and courier on another order (UX-46)                                                                                                          | 201 AWB_ASSIGNED, `awbNumber` "DL 123", `trackingUrl` on the admin parcel and in `GET /api/v1/me/orders/{orderNumber}/shipments`; the second answers 409 `AWB_TAKEN` naming the first parcel and order, and nothing is drafted                                                                                                                                                          |
| `POST /api/v1/admin/shipments/{n}/status {"status":"AWB_ASSIGNED"}`; on a manual parcel with an AWB, `POST …/pickup` with one day, another day, then the same day again (A-041)                                                                                                | 422 `STATUS_REQUIRES_ACTION` (`details.action` ASSIGN_AWB, `use` the AWB route); 200, 200 with the new day stored, timelined and audited; then 409 `PROVIDER_OPERATION_DUPLICATE`                                                                                                                                                                                                       |
| Move a parcel PICKED_UP → IN_TRANSIT → RTO_INITIATED → RTO_DELIVERED (A-043)                                                                                                                                                                                                   | the order is PROCESSING, `allowedActions` lists SHIP, and a new draft ships the units                                                                                                                                                                                                                                                                                                   |
| Prepaid one-unit order with its parcel IN_TRANSIT: refund the unit (`POST /api/v1/admin/orders/{orderNumber}/refunds`), then RTO_DELIVERED (A-043, R2)                                                                                                                         | SHIP is not offered; a draft answers 422 `SHIPMENT_EMPTY`; the refund's item has `withdrawnQty` 1                                                                                                                                                                                                                                                                                       |
| `POST …/cancel` on a parcel OUT_FOR_DELIVERY (A-087)                                                                                                                                                                                                                           | 200, CANCELLATION_REQUESTED; the order stays SHIPPED                                                                                                                                                                                                                                                                                                                                    |
| Parcel UNDELIVERED, then DELIVERED; `GET /api/v1/admin/ndr`; `POST /api/v1/admin/ndr/{id}/action`; on another parcel UNDELIVERED → OUT_FOR_DELIVERY, act on its NDR (A-088)                                                                                                    | the first NDR is RESOLVED with a History row (`GET /api/v1/admin/audit-logs?entity=NdrRecord&entityId=…`) and acting on it answers 409 `NDR_ALREADY_RESOLVED`; the second answers 422 `NDR_NOT_ACTIONABLE`, and nothing is written or asked of the courier                                                                                                                              |
| `POST /api/v1/admin/shipments/{shipmentNumber}/status {"status":"DELIVERED","occurredAt":"<the day 10 days ago, YYYY-MM-DD>"}`, then a step dated tomorrow (A-090)                                                                                                             | the parcel's `deliveredAt` is 00:00 IST that day; the future step answers 422 naming `occurredAt`, and nothing moves                                                                                                                                                                                                                                                                    |
| `npx vitest run tests/status-transitions.test.ts -t "7-day window"` (A-090)                                                                                                                                                                                                    | delivered on 10 March IST: returns are open to the end of 17 March IST and closed from 00:00 IST on 18 March                                                                                                                                                                                                                                                                            |
| First parcel PICKED_UP; then RTO and a new parcel PICKED_UP; then OUT_FOR_DELIVERY → UNDELIVERED → OUT_FOR_DELIVERY; then repeat a status; `GET /api/v1/admin/notifications/logs` (A-085)                                                                                      | two ORDER_SHIPPED rows (the second naming the new AWB), two OUT_FOR_DELIVERY rows, nothing for the repeat; the `OutboxEvent` keys are `notify:<event>:<shipmentEventId>`                                                                                                                                                                                                                |
| An order DELIVERED with two lines: request two returns, then complete and refund the first (A-084)                                                                                                                                                                             | the order stays RETURN_REQUESTED                                                                                                                                                                                                                                                                                                                                                        |
| `npm run ndr:settle --workspace backend`, then `-- --apply`, then `-- --apply` again (A-088)                                                                                                                                                                                   | the dry run lists them and changes nothing; apply settles each (RESOLVED or CLOSED, each with a History row); the second apply finds none (`checked: 0`)                                                                                                                                                                                                                                |
| `npx vitest run tests/status-transitions.test.ts -t "at once"` (the parallel proofs)                                                                                                                                                                                           | two moves from one reading: one 200, one 409 `SHIPMENT_CHANGED`; two dockets for one parcel: one 200, one 409 `AWB_ALREADY_ASSIGNED` with the winner's number stored; two orders booking one docket: one 201, one 409 `AWB_TAKEN`; approve and reject together: one 200, one 409 `RETURN_CHANGED`; two drafts of one unit: one 201, one 422                                             |
| `GET /api/v1/admin/audit-logs?entity=Order&entityId={id}` after placing, confirming, shipping and cancelling an order (UX-45)                                                                                                                                                  | one UPDATE row per status change with `meta.from` and `meta.to`; the admin's cancel recorded as that admin at WARNING                                                                                                                                                                                                                                                                   |
| `npx vitest run tests/status-transitions.test.ts -t A-205`                                                                                                                                                                                                                     | an order an old refund left PARTIALLY_REFUNDED, derived back to DELIVERED, writes no second ORDER_DELIVERED; a legacy order delivered for the first time gets one                                                                                                                                                                                                                       |
| `npm run orders:refund-status --workspace backend -- --apply`, twice (A-206)                                                                                                                                                                                                   | the first run corrects every order it lists; the second lists none                                                                                                                                                                                                                                                                                                                      |
| `POST /api/v1/admin/orders/{id}/status {"status":"PROCESSING","note":"…"}`, then as its customer `GET /api/v1/me/orders/{orderNumber}/timeline` and `POST /api/v1/orders/track`; again with `"isCustomerVisible":true` (A-200)                                                 | the PROCESSING entry is there with `note` and `actorName` null; marked, the note shows; `GET /api/v1/admin/orders/{id}` keeps the note, the admin's email and `noteIsCustomerVisible`                                                                                                                                                                                                   |
| `POST /api/v1/admin/orders/{id}/cancel {"reason":"OUT_OF_STOCK","note":"…"}`, then the customer's `GET /api/v1/me/orders/{orderNumber}` and timeline; another order with `"isCustomerVisible":true` (A-200)                                                                    | `cancelReason` null, the CANCELLED entry's `note` and `actorName` null; marked, `cancelReason` OUT_OF_STOCK and the note show, still with no name                                                                                                                                                                                                                                       |
| As its customer, read an order staff cancelled before this release (its CANCELLED entry SYSTEM, `metaJson` null): `GET /api/v1/me/orders/{orderNumber}`, its timeline, `POST /api/v1/orders/track` (A-200)                                                                     | `cancelReason` null and the CANCELLED entry's `note` null on all three; `GET /api/v1/admin/orders/{id}` keeps both                                                                                                                                                                                                                                                                      |
| Cancel a paid order as staff without `isCustomerVisible`, then `POST /api/v1/admin/refunds/{id}/approve` and `…/execute`; as its customer `GET /api/v1/me/orders/{orderNumber}` (A-200)                                                                                        | `cancelReason` null, and still OUT_OF_STOCK for an order cancelled with `"isCustomerVisible":true`; the timeline's CANCELLED → CANCELLED entry says "… paise refunded"                                                                                                                                                                                                                  |
| `POST /api/v1/orders/track` for an order with an entry its customer wrote under their name, then the customer's `GET /api/v1/me/orders/{orderNumber}/timeline` (A-200)                                                                                                         | the track answer's `actorName` is null on every entry; the owner's timeline still names them on their own entry                                                                                                                                                                                                                                                                         |
| `GET /api/v1/track/shipments/%20dl%20123%20` for a parcel booked as `" dl 123 "` with a `trackingUrl`; `GET /api/v1/admin/shipments?awb=dl%20123` (BC-47)                                                                                                                      | 200 with `awbNumber` "DL 123" and its `trackingUrl` (null for a parcel without one); the queue lists the parcel; a docket stored lower-case before B4 is found typed as it was stored                                                                                                                                                                                                   |
| `GET /api/v1/admin/shipping/settings`; then `PUT` it with `{"defaultProviderCode":"SHIPROCKET"}` and with `{"codEnabled":false}` (A-185)                                                                                                                                       | 200 with `defaultProviderCode`, `defaultPickupLocationCode`, `returnWindowDays` and `options`; 422 `SHIPPING_PROVIDER_DISABLED` with `details.field`; 422 `VALIDATION_ERROR` (that field belongs to the payment settings); nothing saved                                                                                                                                                |
| `npm run check:production` with `NODE_ENV=production` and `SHIPPING_DRIVER=mock` (A-089)                                                                                                                                                                                       | refused, naming `SHIPPING_DRIVER`; `manual` passes                                                                                                                                                                                                                                                                                                                                      |
| `GET /api/v1/admin/pricing/shipping-pincode-ranges?pincode=560001`; `PATCH …/{id}` with an old `version` (A-152)                                                                                                                                                               | the ranges holding the pincode, the one that applies first (narrowest, then newest); 409 `STALE_RESOURCE`                                                                                                                                                                                                                                                                               |
| `POST /api/v1/pricing/quote` for a cart above the free-delivery threshold (BC-44)                                                                                                                                                                                              | a `SHIP_<method>` component with `kind` SHIPPING, `amountPaise` 0 and `meta.free` THRESHOLD; the totals unchanged                                                                                                                                                                                                                                                                       |
| `GET /api/v1/track/shipments/%E0%A4%A`; then a manual parcel cancelled with a typed reason, looked up by its AWB (BC-47)                                                                                                                                                       | 422 `VALIDATION_ERROR` (never 500); the parcel, its timeline in the standard words with `location` null, and none of the typed reason                                                                                                                                                                                                                                                   |
| `npx vitest run tests/sign-in-throttle.test.ts` (A-020)                                                                                                                                                                                                                        | five wrong passwords from one client answer 401, the sixth 429 `SIGN_IN_COOLDOWN` with `Retry-After` 60; after it, one wrong then the right password signs in; an open session is never refused; failures from 11 clients raise one alarm and lock nobody                                                                                                                               |
| `POST /api/v1/auth/otp/request` for one number ten times at once (A-020)                                                                                                                                                                                                       | one code is sent; nine answer 429 `OTP_RESEND_TOO_SOON` with `details.resendAfterSeconds`                                                                                                                                                                                                                                                                                               |
| `GET /api/v1/admin/customers/{id}/sign-in-throttles`, then `DELETE` it as a SUPER_ADMIN (ADM-45)                                                                                                                                                                               | each browser or network with its failures and cooldown; then `{ cleared }` and a SIGN_IN_THROTTLE_CLEARED audit row                                                                                                                                                                                                                                                                     |
| `npm run auth:clear-lock --workspace backend -- --email <admin email>` on the server (A-020)                                                                                                                                                                                   | every cooldown of that admin cleared and audited (actor SYSTEM, the OS user); exit 1 for no such account, 2 for a wrong command line                                                                                                                                                                                                                                                    |
| `npx vitest run tests/auth-customer.test.ts -t A-212`: register with an email and a phone, then prove both by a one-time code at the same moment                                                                                                                               | both 200: one `claimed: true` keeps the account (that identifier proven, the other and the password gone); the other `isNewAccount: true` with an account of its own, and its session reads only that one; the registrant's session answers 401                                                                                                                                         |
| Sign up with a one-time code, then `POST /api/v1/auth/change-password {"newPassword":"…"}`; again without `currentPassword`, more than five times; then sign in with that password (BC-76)                                                                                     | 200 and `hasPassword: true`; then 401 `INVALID_CREDENTIALS` with `details.field: "currentPassword"` each time, never 429 `SIGN_IN_COOLDOWN`; the sign-in succeeds. `POST /api/v1/admin/auth/change-password` without `currentPassword` stays 422                                                                                                                                        |
| `npx vitest run tests/auth-account.test.ts tests/auth-admin.test.ts -t "A-212 sibling"`: one reset link sent twice at once; one invite accepted twice at once, and once while its admin is being disabled                                                                      | each time one 200 and one 400 `RESET_TOKEN_INVALID`, and only the winner's password signs in; the disabled invitee stays DISABLED                                                                                                                                                                                                                                                       |
| `POST /api/v1/checkout/{sessionId}/abandon` while that session's placement is still running (the Part B sweep)                                                                                                                                                                 | 409 `CHECKOUT_PLACEMENT_IN_PROGRESS` and nothing changes; after the placement answers, the session is linked to its order                                                                                                                                                                                                                                                               |
| `npx vitest run tests/search.test.ts -t "unpublished during a rebuild"` (the Part B sweep, A-206 class)                                                                                                                                                                        | every product still published is built, also when one of a page is unpublished while the rebuild runs                                                                                                                                                                                                                                                                                   |
| `npx vitest run tests/fulfilment-provider.test.ts -t BC-65`: draft, book, schedule, move, sync and cancel parcels, then `GET /api/v1/admin/shipments`, `/{shipmentNumber}` and `/api/v1/admin/orders/{orderNumber}/shipments`                                                  | every answer parses with the strict `shipmentDtoSchema`: `orderNumber`, `package`, `version`, the courier's ids and words, `pickupLocationCode`, `pickupTokenNumber`, `lastSyncedAt`, the items' and events' `id`, and `courierName`, `openNdrs` as before; `/openapi.json`'s `Shipment` lists the same fields (BC-65)                                                                  |
| `npx vitest run tests/fulfilment-provider.test.ts -t BC-66`: a parcel UNDELIVERED, `GET /api/v1/admin/ndr`, then `POST /api/v1/admin/ndr/{id}/action {"action":"REATTEMPT"}`                                                                                                   | every row parses with the strict `ndrRecordDtoSchema` (`orderNumber`, `orderId`, `providerNdrId`, `createdAt`, `updatedAt`, and the deprecated `shipment`), the decision with `ndrActionResultDtoSchema` (`providerAccepted`); `/openapi.json` documents `NdrRecord` and `NdrActionResult` (BC-66)                                                                                      |
| `npx vitest run tests/payments-admin.test.ts -t needs-attention`: a Route leg Razorpay refused in words ending with a full stop, then `GET /api/v1/admin/payments/attention`                                                                                                   | its TRANSFER_FAILED `reason` reads "…: The linked account is not activated yet. Check the linked account, then retry the order's transfers." with one full stop (transfer-failed-copy); REVERSAL_FAILED, WEBHOOK_FAILED and FOLLOW_UP_FAILING quote their cause the same way                                                                                                            |
| `GET /api/v1/shipping/serviceability/999999`; add an active zone with priority 100 (`POST /api/v1/admin/pricing/shipping-zones`), ask again; raise it to 101 and ask again (zone-fallback)                                                                                     | `matchedBy` DEFAULT and `zoneCode` REST_OF_INDIA twice; then the new zone: the default zone is the active one with the highest `priority`, the oldest of equal ones                                                                                                                                                                                                                     |
| Deliver an order, then raise a return (`POST /api/v1/admin/orders/{orderNumber}/returns` with an `Idempotency-Key`, `docs/api/09b-fulfilment.http` step 7a); send the same key again; send none (A-047)                                                                        | 201 REQUESTED, the order RETURN_REQUESTED, an audit `CREATE` row naming you; the same return with `Idempotent-Replay: true`; 422 without a key                                                                                                                                                                                                                                          |
| Raise a return on an order delivered longer ago than the return window (`fulfilment.return_window_days`); again with `"outsideWindow": true` (09b step 7b)                                                                                                                     | 422 `RETURN_WINDOW_CLOSED` with `closedAt`; then 201 and a WARNING audit row; the order's `allowedActions` show `RAISE_RETURN` with `outsideWindow: true`                                                                                                                                                                                                                               |
| `POST /api/v1/admin/returns/{returnNumber}/pickup {"pickupAt":"2026-12-12"}` (09b step 7c); the same after completion (D2)                                                                                                                                                     | `pickupAt` reads back `2026-12-11T18:30:00.000Z`; then 409 `RETURN_NOT_EDITABLE`                                                                                                                                                                                                                                                                                                        |
| `POST /api/v1/admin/returns/{returnNumber}/cancel` on an approved return (09b step 7d)                                                                                                                                                                                         | CANCELLED; the order DELIVERED again                                                                                                                                                                                                                                                                                                                                                    |
| Approve, receive, inspect (RESELLABLE, `restock: true`) and complete a return of every unit of a free-delivery online order; approve and execute its refund; then `POST /api/v1/admin/orders/{id}/status {"status":"RETURNED"}` (A-048, A-165)                                 | the order RETURNED, the stock back, the payment status REFUNDED; then 422 `STATUS_REQUIRES_ACTION`                                                                                                                                                                                                                                                                                      |
| As the customer, `GET /api/v1/me/orders/{orderNumber}` (09b step 14a; D2)                                                                                                                                                                                                      | the return with its refund, and no note, reason or staff name                                                                                                                                                                                                                                                                                                                           |
| `npx vitest run tests/returns.test.ts -t R-1`; or by hand: two returns of one unit each on three units of one line whose total does not divide by 3, both approved, received and inspected, the later-raised one completed first                                               | each refund pays exactly its return's `approvedAmountPaise`; the two approved amounts differ by the line's leftover paisa; the return taking the order's last units carries the rounding (R-1, A-186)                                                                                                                                                                                   |
| Approve a return of 3, receive and inspect 2, complete it (`docs/api/09b-fulfilment.http` step 8)                                                                                                                                                                              | the refund pays for 2; `refundedAmountPaise` is that; its `reasonNote` reads "Return {n}: 2 of the 3 approved units arrived, so this refund is ₹…, not the ₹… approved."; the completion's audit row is a WARNING (R-1)                                                                                                                                                                 |
| With a return open, `POST /api/v1/admin/orders/{id}/status {"status":"DELIVERED"}` (09b step 7c1)                                                                                                                                                                              | 409 `RETURN_OPEN` naming the return; the order's `allowedActions` offer no `CHANGE_STATUS`; nothing moves (A-048)                                                                                                                                                                                                                                                                       |
| Complete a return, raise another and reject it; `GET /api/v1/admin/orders/{id}`, then as the customer `GET /api/v1/me/orders/{orderNumber}/timeline`                                                                                                                           | the last entry "{returnNumber} rejected" is team-only; the shopper's timeline never says the rejected return was completed (A-048)                                                                                                                                                                                                                                                      |
| `GET /api/v1/admin/returns/{returnNumber}` (09b step 7c2); `npx vitest run tests/returns-admin.test.ts -t BC-65`                                                                                                                                                               | every admin return answer parses with the strict `returnRequestDtoSchema`; `/openapi.json`'s `ReturnRequest` lists the same 31 fields (BC-65 sibling)                                                                                                                                                                                                                                   |
| With `FEATURE_CUSTOMER_RETURNS=true`, `GET /api/v1/me/orders/{orderNumber}/returns` as its customer (09b step 14b; `npx vitest run tests/customer-returns.test.ts`)                                                                                                            | each entry has exactly the 8 `ShopperReturnDto` keys; no `pickupBy`, reason, inspection note or staff name (D2)                                                                                                                                                                                                                                                                         |
| A return holds 1 of 3 units: `POST /api/v1/admin/orders/{orderNumber}/refunds/preview`, then `/refunds`, for all 3 (`npx vitest run tests/returns.test.ts -t S-1`)                                                                                                             | 409 `REFUND_UNITS_IN_RETURN` naming the return, "2 can be refunded here"; the order's `allowedActions` offer no `REFUND` while every unit left is held (A-219)                                                                                                                                                                                                                          |
| `npx vitest run tests/documents.test.ts tests/concurrency-numbering.test.ts` (A-079)                                                                                                                                                                                           | two issues of one order's invoice at once (also with the order lock skipped) leave one TAX_INVOICE and both answer it; an issue whose insert fails gives its number back; ten allocations in transactions, every third rolled back, hold 1..6                                                                                                                                           |
| `POST /api/v1/admin/orders/{orderNumber}/documents/invoice` twice at once; then stop storage (or `npx vitest run tests/documents.test.ts -t "storing the PDF fails"`) and issue another (A-079)                                                                                | both 201 with one `documentNumber` and one INVOICE_ISSUED email; with storage down, 201 with `checksum` `""` and `sizeBytes` 0, its download 503 `DOCUMENT_NOT_READY` with `Retry-After`; once storage is back the `document.render` outbox row (or the download) stores it, and the next invoice takes the next number                                                                 |
| `npm run documents:backfill-invoice-keys --workspace backend`, then `-- --apply` twice (A-079)                                                                                                                                                                                 | the dry run lists the invoices it would key (`keyed`), the keys it would move to an earlier invoice (`moved`) and any order with two tax invoices (`duplicates`), and changes nothing; apply does them; the second apply keys and moves none and lists the same duplicates                                                                                                              |
| `npx vitest run tests/documents.test.ts -t "BC-68"`                                                                                                                                                                                                                            | a credit note's answers and the order's document lists (admin and shopper) name its refund in `refundId`; the invoice answers null                                                                                                                                                                                                                                                      |
| `npx vitest run tests/documents.test.ts -t "invoiced twice before A-079"`                                                                                                                                                                                                      | with two legacy tax invoices, a repeat of the issue, the shopper's download, a credit note's invoice and the backfill's list all name the keyed one, else the earliest                                                                                                                                                                                                                  |
| `npx vitest run tests/concurrency-numbering.test.ts`                                                                                                                                                                                                                           | the first tax invoices of a new year: the issue holding the first number fails while two wait, and both waiting issues succeed with 1 and 2 (before `acc4aab`, one died with MySQL 1213); ten allocations in transactions, every third rolled back, hold 1..6 with no deadlock                                                                                                          |
| `npx vitest run tests/documents.test.ts -t "decision 2"`                                                                                                                                                                                                                       | an order whose key sits on its later invoice: the dry run lists the move and changes nothing, apply moves the key to the earliest (and a repeat of the issue then answers the earliest), a second apply moves nothing; a move whose key left meanwhile changes nothing (A-079)                                                                                                          |
| As the order's customer, `GET /api/v1/me/orders/{orderNumber}/documents`, then `GET /api/v1/me/orders/{orderNumber}/documents/{id}` with a credit note's `id` (`docs/api/09b-fulfilment.http` step 14c); the same with another order's document `id`, and signed out (BC-77)   | the credit note's PDF, whose SHA-256 is its `checksum`; 404 `NOT_FOUND`; 401                                                                                                                                                                                                                                                                                                            |
| `npx vitest run tests/app-security.test.ts tests/env-validation.test.ts` (A-021): `GET /api/v1/admin/auth/me` with an admin cookie and `Origin: <WEB_ORIGIN>`; `POST /api/v1/auth/login` with `Origin: <ADMIN_ORIGIN>`; `GET /api/v1/version` from the admin; no Origin        | 403 `CORS_ORIGIN_NOT_ALLOWED`, no `Access-Control-Allow-Origin`, for the first two (their preflights alike); the version answers the admin's origin; with no Origin the cookie answers 200. An origin in both realms, or a `CORS_ORIGINS` entry neither lists, refuses to boot                                                                                                          |
| `npm run check:production` with `NODE_ENV=production`, `ADMIN_ORIGIN=http://localhost:3000` and `WEB_ORIGINS=https://www.<domain>,*`; then without `WEB_ORIGIN` (A-021)                                                                                                        | `ADMIN_ORIGIN` must be https and must not be a local address; `WEB_ORIGINS` must list exact origins, never `*`; then `WEB_ORIGIN` not set. The API itself still boots on a local origin (loopback-only until the domain exists)                                                                                                                                                         |
| `npx vitest run tests/pricing-api.test.ts -t A-182`: `POST /api/v1/admin/pricing/coupons/bulk-generate` twice at once, the two batches drawing the same code; then a batch whose every redraw lands on a taken code                                                            | both 201, four distinct codes, the clashing one drawn again (codes from `crypto.randomInt`, written in index order: no deadlock); then 409 `COUPON_CODES_EXHAUSTED` with `details.field: "prefix"` and none of that batch stored                                                                                                                                                        |
| `npx vitest run tests/auth-customer.test.ts -t A-182`: register (`POST /api/v1/auth/register`) and sign up with a one-time code while another account holds the first referral code drawn                                                                                      | both succeed; `customer.referralCode` is `CW` and 16 hex digits (64 random bits; it was 8 digits), the second draw - a clash is drawn again, never a failed sign-up                                                                                                                                                                                                                     |
| `GET /api/v1/admin/customers?q=<a part from the middle of a name>&limit=2`, then `&page=2` (BC-61, UX-66)                                                                                                                                                                      | every customer whose name holds it anywhere, in name order, two to a page with `meta.total`; a `q` with an @, or of digits, still matches an email or a phone from its start                                                                                                                                                                                                            |
| `GET /api/v1/admin/pricing/customer-groups/{id}/members` for a group with a closed account among its members (BC-50, UX-15)                                                                                                                                                    | each member's `name`, `email`, `phone` and `status` beside its `customerId`; the closed one CLOSED with no name or contact; `/openapi.json` documents `CustomerGroupMember`                                                                                                                                                                                                             |
| Block a customer, unblock them, then `GET /api/v1/admin/customers/{id}/status-history`; close another account and read its history (BC-45)                                                                                                                                     | two rows, newest first, each with `from`, `to`, the `reason` and the staff member who made it; the closure ACTIVE → CLOSED by CUSTOMER with `actorName` null; a block whose audit row cannot be stored changes nothing                                                                                                                                                                  |
| `GET /api/v1/admin/customers/{id}/addresses`, `/groups` and `/wishlists` for a customer with two addresses, two groups and two lists, one of each deleted besides (BC-45)                                                                                                      | the default shipping address first; the higher-priority group first; each list's `name` and `itemCount`, no items or prices; nothing deleted, nothing of another customer's; `meta` on each                                                                                                                                                                                             |
| A customer with a CLOSED, a SPAM and a QUOTED enquiry and two searches closes the account (`POST /api/v1/auth/me/close`); `GET /api/v1/admin/enquiries/{id}` for each (A-179)                                                                                                  | the CLOSED and SPAM ones read `[removed]` for name, email, phone, company, message and note, with `anonymisedAt`; the QUOTED one is unchanged until it closes; the searches are gone; the closure's audit row counts both                                                                                                                                                               |
| Then close the QUOTED one (`PATCH /api/v1/admin/enquiries/{id} {"status":"CLOSED","version":n}`); close an enquiry of an open account too (A-179)                                                                                                                              | the first answers `[removed]` throughout with `anonymisedAt` and its audit row records the status move and no note; the second closes with its details kept                                                                                                                                                                                                                             |
| With a CLOSED enquiry last changed 25 months ago and a CONTACTED one as old, `npm run job --workspace backend -- retention-purge --force` (A-179, `RETENTION_ENQUIRY_MONTHS`)                                                                                                  | the closed one reads `[removed]` with `anonymisedAt`, its product, status and dates kept; the open one is unchanged; the run's `anonymised.Enquiry` counts it and `deleted` does not                                                                                                                                                                                                    |
| `npx vitest run tests/allowed-actions.test.ts -t A-210`                                                                                                                                                                                                                        | every refund status and every NDR status: each listed action succeeds through its route, each other one is refused with its code; the attention queue lists what the order detail lists (A-210)                                                                                                                                                                                         |
| `GET /api/v1/admin/orders/{id}` with a REQUESTED refund; approve it; `GET /api/v1/admin/ndr` for an UNDELIVERED parcel; decide RETURN                                                                                                                                          | the refund lists APPROVE, the approve answer lists EXECUTE; the NDR lists REATTEMPT, RETURN, CONTACT_BUYER, FAKE_ATTEMPT; the RETURN answer lists none (A-210)                                                                                                                                                                                                                          |
| `npx vitest run tests/fulfilment-api.test.ts -t A-209`                                                                                                                                                                                                                         | a derivation failing once after a refund's booking or failure is retried from its outbox row: DELIVERED with one ORDER_DELIVERED message; PARTIALLY_FULFILLED with the unit owed again (A-209)                                                                                                                                                                                          |
| On a UTC server, `POST /api/v1/admin/ndr/{id}/action {"action":"REATTEMPT","reattemptDate":"2026-12-12"}`; again with `"12/12/2026"`                                                                                                                                           | the courier is asked for 00:00 IST on 12 December (Shiprocket `deferred_date` 2026-12-12); 422 VALIDATION_ERROR naming `reattemptDate` (BC-72)                                                                                                                                                                                                                                          |
| With FEATURE_CUSTOMER_RETURNS=true, `POST /api/v1/me/orders/{orderNumber}/returns` with `"resolution":"STORE_CREDIT"`                                                                                                                                                          | 422 VALIDATION_ERROR naming `resolution`, no return raised (A-220)                                                                                                                                                                                                                                                                                                                      |
| `PUT /api/v1/admin/payments/settings {"cancellationWindowHours":6}`, then `GET /api/v1/settings/public?group=order`                                                                                                                                                            | `order.cancellation_window_hours` 6 at once; with the row missing or unreadable, the default the cancel then enforces; `fulfilment.return_window_days` likewise under `?group=fulfilment` (BC-75)                                                                                                                                                                                       |
| `npm test --workspace shared`                                                                                                                                                                                                                                                  | 120 passed; every request date, `reattemptDate` and `pickupAt` included, is read as India reads it (BC-72, D2)                                                                                                                                                                                                                                                                          |
| `npx vitest run tests/returns.test.ts -t "the Part C sweep"`                                                                                                                                                                                                                   | a FAILED refund by hand whose unit a return took meanwhile: its retry answers 409 REFUND_UNITS_IN_RETURN without `field`, stays FAILED, nothing reserved; the return then refunds the unit once (`07294dd`)                                                                                                                                                                             |
| `npx vitest run tests/orders-api.test.ts -t "the Part C sweep"`                                                                                                                                                                                                                | a paid order with a drafted parcel, cancelled: the draft is CANCELLED with an audit row and offers nothing, packing it answers 409 SHIPMENT_TRANSITION_INVALID; a cancel and a pack at once: exactly one lands (`84cfcca`)                                                                                                                                                              |
| `npx vitest run tests/orders-api.test.ts -t "an order with a live parcel follows it"`                                                                                                                                                                                          | a SHIPPED order whose parcel is IN_TRANSIT offers no CHANGE_STATUS and a hand DELIVERED answers 409 ORDER_FOLLOWS_PARCELS naming the parcel; the parcel's DELIVERED makes it DELIVERED with one ORDER_DELIVERED message; with its only parcel cancelled, staff move it by hand to DELIVERED (`86aab16`)                                                                                 |
| `npx vitest run tests/documents.test.ts -t "the Part C sweep"`                                                                                                                                                                                                                 | a credit note for 2 of 3 units prints each at the rate its invoice printed; its Taxable and tax add up to the refund (`048b21c`)                                                                                                                                                                                                                                                        |
| `npx vitest run tests/returns.test.ts -t "class 4"`                                                                                                                                                                                                                            | a completed return whose restock failed once: two reconciliation runs put both units back on sale, one RETURN ledger row (`1cad25f`)                                                                                                                                                                                                                                                    |
| Block a customer with a reason, unblock them, add them to a customer group; the customer closes the account (`POST /api/v1/auth/me/close`); `GET /api/v1/admin/customers/{id}` and `/groups` (A-232)                                                                           | `statusReason` null and no group; `/status-history` still lists the block and the unblock with their reasons; the closure's audit row counts `groupMembershipsRemoved`                                                                                                                                                                                                                  |
| `npx vitest run tests/auth-customer.test.ts -t "A-212 class"`: register an email with a number, ask for a reset link for the email, prove the number by a code, then use the link                                                                                              | 400 RESET_TOKEN_INVALID; the number does not sign in with the link's password                                                                                                                                                                                                                                                                                                           |
| Suspend an admin and let them back in (`PATCH /api/v1/admin/users/{id}` `status`), then call `GET /api/v1/admin/auth/me` with the access token from before (`npx vitest run tests/auth-admin.test.ts -t "A-223 class"`)                                                        | 401 TOKEN_EXPIRED; their old refresh cookie 401; a fresh sign-in 200                                                                                                                                                                                                                                                                                                                    |
| `npx vitest run tests/auth-account.test.ts -t "A-212 class"`                                                                                                                                                                                                                   | every race with a closure writes nothing on the closed account; a closure sent twice is one row in the status history; a blocked account's confirmation link leaves it blocked                                                                                                                                                                                                          |
| Add a product, trash it, then `GET /api/v1/cart` and `POST /api/v1/checkout/init`                                                                                                                                                                                              | 200 with the line `"UNAVAILABLE"`, priced 0, a BLOCKING `UNAVAILABLE` issue; init is 422 `CART_NOT_CHECKOUT_READY` until the line is removed or saved (A-049)                                                                                                                                                                                                                           |
| Add a CATALOG_ONLY product to the cart and to a wishlist                                                                                                                                                                                                                       | 201 both; HIDDEN, draft or scheduled products are 404 (A-050)                                                                                                                                                                                                                                                                                                                           |
| Change a line's price, read the cart twice, then `POST /api/v1/cart/price-changes/acknowledge`                                                                                                                                                                                 | `priceChanges` on both reads; gone after acknowledging, and `version` moved (A-095)                                                                                                                                                                                                                                                                                                     |
| `npx vitest run tests/cart-api.test.ts -t "A-096\|A-093"`                                                                                                                                                                                                                      | ten identical adds give one line, all 201; two simultaneous merges merge once (A-096, A-093)                                                                                                                                                                                                                                                                                            |
| `npx vitest run tests/predicated-writes.test.ts -t A-092`                                                                                                                                                                                                                      | one 200 and one 409 `CART_CONFLICT` with `details.currentVersion` (A-092)                                                                                                                                                                                                                                                                                                               |
| Fill a cart to `CART_MAX_LINES` counting saved lines and add one more; exceed a product's max across two option lines; boot with `CART_MAX_LINES` > `PRICING_MAX_QUOTE_ITEMS`                                                                                                  | 422 `CART_TOO_MANY_LINES`; 422 `CART_QTY_LIMIT` or the quantity lowered to what fits; boot refused naming `CART_MAX_LINES` (A-097)                                                                                                                                                                                                                                                      |
| Add the same sofa with `{"dims":{"width":180}}` and `{"dims":{"width":240}}`                                                                                                                                                                                                   | two lines (A-094)                                                                                                                                                                                                                                                                                                                                                                       |
| Add with a 1 MB, 6-level or 51-key `customization`                                                                                                                                                                                                                             | 422 `CUSTOMIZATION_TOO_LARGE`, nothing stored (A-025)                                                                                                                                                                                                                                                                                                                                   |
| Three cookieless `GET /api/v1/wishlists`, then `POST /api/v1/wishlists/default/items`                                                                                                                                                                                          | `[{"id":"default",…}]` and no row; the save is 201 with the list's own id (A-201)                                                                                                                                                                                                                                                                                                       |
| `POST /api/v1/me/recently-viewed` for two products, then `GET /api/v1/me/recently-viewed`                                                                                                                                                                                      | 202 twice; newest first; another product's variant is 404 (A-169)                                                                                                                                                                                                                                                                                                                       |
| `npx vitest run tests/wishlist-api.test.ts -t "last place\|two lists"`                                                                                                                                                                                                         | one 201 and one 422 (`WISHLIST_FULL` / `WISHLIST_LIMIT_REACHED`)                                                                                                                                                                                                                                                                                                                        |
| Three cookieless `POST /api/v1/cart/validate`, then `GET /api/v1/cart`                                                                                                                                                                                                         | no cart stored and no `cw_cart` cookie set; the answer is an empty cart at version 0 (A-066 class)                                                                                                                                                                                                                                                                                      |
| Save addresses up to `ADDRESS_MAX_PER_CUSTOMER`, then two more at once                                                                                                                                                                                                         | one 201 at most for the last place, then 422 `ADDRESS_LIMIT_REACHED` with `limit` and `field` (A-097 class)                                                                                                                                                                                                                                                                             |
| As a guest add a line, move the cart's `lastActivityAt` back 7 h, then `POST /api/v1/admin/jobs {"kind":"carts.cleanup"}` (or wait for the hourly `cart-cleanup`), then `GET /api/v1/cart` with the same cookie, then add another line (A-051)                                 | the cart is ABANDONED and still answers its line with the same `id` and `version`; the add lands on it and it is ACTIVE again; a signed-in customer's cart is never EXPIRED however long it waits                                                                                                                                                                                       |
| `POST /api/v1/admin/jobs {"kind":"carts.cleanup","options":{"dryRun":true}}`, poll it, then the same without `dryRun`; then `{"kind":"carts.cleanup","options":{"abandonAfterHours":1}}` (A-172)                                                                               | the dry run's `result` (`dryRun: true`, counts, `sample`) equals the real run's but for `dryRun`, and nothing changed in between - not the carts, not `cart-cleanup`'s `nextRunAt`; the last is 422 `VALIDATION_ERROR` with `details.field` and `details.min`                                                                                                                           |
| `POST /api/v1/admin/carts/cleanup {}` while the hourly `cart-cleanup` runs; then `GET /docs` (A-116, A-172)                                                                                                                                                                    | 409 `CART_CLEANUP_RUNNING` and nothing changes; the route is marked deprecated in favour of the job form                                                                                                                                                                                                                                                                                |
| `npx vitest run tests/cart-cleanup.test.ts` (A-116, S8, A-254)                                                                                                                                                                                                                 | an idle cart behind 600 empty carts is marked; a cart whose change fails is counted in `failed` and changed by the next run; an EXPIRED, MERGED or unlinked cart past `RETENTION_ANALYTICS_DAYS`, and a CONVERTED one that long after its conversion (its order reading as before), is deleted with its lines and events, counted first by a dry run; never one inside the guest window |
| `GET /api/v1/cart` and `POST /api/v1/checkout/init` with a piece made in-house and one that is not (BC-78)                                                                                                                                                                     | each cart line and each `breakdown.lines[]` answer `manufacturedInHouse` true or false                                                                                                                                                                                                                                                                                                  |
| Open a checkout with a saved delivery address, then `PATCH /api/v1/checkout/{id}` with only `sameAsShipping: false` and a `billingAddressId` (A-168)                                                                                                                           | the session keeps `shippingAddressId`; the order's shipping address names the saved address it came from                                                                                                                                                                                                                                                                                |
| Save a product as a guest, sign in, then `GET /api/v1/admin/wishlists/stats` (A-168)                                                                                                                                                                                           | the product counts once; items on deleted lists count for nothing                                                                                                                                                                                                                                                                                                                       |
| `npx vitest run tests/auth-account.test.ts -t "A-246"`: forgot-password for an account with a proven number and an unproven email; a reset on an account with nothing proven                                                                                                   | no mail and no stored link, the same 200 as an unknown address; the reset proves the email, removes the unproven number and ends every session; that number's next code sign-in gets an account of its own (`249d512`, `9830acc`)                                                                                                                                                       |
| The same file: a reset held after spending its link while the number's owner proves it by a code, or while the holder proves a number on the profile                                                                                                                           | 400 RESET_TOKEN_INVALID, nothing set, and the number does not sign in with the link's password (`9830acc`); a link mailed before a number was proven stays dead after the address is proven (`c5b2921`)                                                                                                                                                                                 |
| `docs/api/03-auth.http` steps 26b - 26d                                                                                                                                                                                                                                        | a fresh account with an email and a number gets the link; redeeming it makes `emailVerified` true and `phone` null                                                                                                                                                                                                                                                                      |
| `npx vitest run tests/auth-account.test.ts -t "A-246 sibling"`: a holder with a proven number asks for a confirmation link; it is opened signed out, by another account, by the holder's cookie without its CSRF echo, then by the holder signed in                            | 401 EMAIL_VERIFY_SIGN_IN_REQUIRED three times, nothing set and the link unspent (no reset link goes to the address meanwhile); then 200 with `emailVerified: true`, and a reset link is mailed (`4208963`)                                                                                                                                                                              |
| The same file: a signed-out confirmation held after its read while the holder proves a number                                                                                                                                                                                  | 401, nothing set, the link unspent; the holder's session then confirms it (`4208963`)                                                                                                                                                                                                                                                                                                   |
| `npx vitest run tests/seed-idempotency.test.ts` (A-121): change and delete roles, system folders, pages, CMS content and the demo rows, then seed again                                                                                                                        | everything stays as it was changed; only what is missing is written, once (`e68ec15`, `ba0bcf7`)                                                                                                                                                                                                                                                                                        |
| Upload an image, make the upload fail (a full disk), then upload the same file again (A-055, S5)                                                                                                                                                                               | 503 `STORAGE_UNAVAILABLE` with `Retry-After: 60`, the asset FAILED with "Upload the file again"; the second upload answers 201 with the same asset, READY (`9d5ec28`, `0be7faa`)                                                                                                                                                                                                        |
| `POST /api/v1/admin/media/upload` with a PNG whose header is damaged (S5)                                                                                                                                                                                                      | 422 `MEDIA_UNPROCESSABLE` naming the file; no row and no file stored (`32d08ea`)                                                                                                                                                                                                                                                                                                        |
| `POST /api/v1/admin/jobs` `{"kind":"media.renditions.backfill"}`, then with `{"dryRun": false}` (D9, BC-46)                                                                                                                                                                    | the dry run's `result` counts the images, renditions and bytes a real run would write; the real run gives older images FULL_BLEED and MOBILE_LARGE; a second run writes nothing (`9f294a1`)                                                                                                                                                                                             |
| `POST /api/v1/admin/products/{productId}/media` with two good images and one deleted one; `PATCH /api/v1/admin/media-folders/{id}` with a parent under the folder itself                                                                                                       | 404 naming `items.2.mediaId` and no image attached; 409 `MEDIA_FOLDER_CYCLE` and the folder where it was (`b52e8b5`, `dded443`)                                                                                                                                                                                                                                                         |
| Validate an INVENTORY import whose `stockQty` is below a variant's reserved units, and a PRODUCT import with a price cell of -100                                                                                                                                              | both refused at the dry run on their columns ("3 units are reserved; stock cannot drop below that"; the price is not an amount from 0.00 to 21474836.47) (`fadecc7`, `5fe8f4c`)                                                                                                                                                                                                         |
| `npx vitest run tests/wishlist-api.test.ts -t "same version\|same moment"` (A-092, A-096 classes)                                                                                                                                                                              | of two renames from one version one 200 and one 409 STALE_RESOURCE; two shares at once answer one link that opens the list                                                                                                                                                                                                                                                              |
| `npx vitest run tests/cart-maintenance.test.ts -t "same version"` (A-092 class)                                                                                                                                                                                                | of two address edits from one version one 200 and one 409 STALE_RESOURCE                                                                                                                                                                                                                                                                                                                |
| `npx vitest run tests/cart-api.test.ts -t "A-066\|A-092"`                                                                                                                                                                                                                      | a refused add or coupon opens no cart; autoFix keeps a change made meanwhile; a stale move to the wishlist saves nothing                                                                                                                                                                                                                                                                |
| `npx vitest run tests/checkout-session.test.ts -t "A-066\|A-096\|A-092\|being placed"`                                                                                                                                                                                         | a checkout with no cart opens none; two inits meet on one session; two amendments both land; an init or an amendment during a placement is 409 CHECKOUT_PLACEMENT_IN_PROGRESS and changes nothing                                                                                                                                                                                       |
| Create a CART rule (FIXED 200000 when `cartSubtotalPaise` ≥ 5000000), then `POST /api/v1/pricing/quote` for 1 and 2 sofas (A-167)                                                                                                                                              | above the threshold: `RULE_<code>` components totalling −200,000 and the rule in `appliedRuleIds`; below it: neither                                                                                                                                                                                                                                                                    |
| A CART rule `{"type":"FREE_SHIPPING"}`; then a LINE rule with FREE_SHIPPING                                                                                                                                                                                                    | `shippingPaise` 0 (COD fee kept); the LINE rule 422 `DISCOUNT_RULE_UNSUPPORTED`, `details.field` scope                                                                                                                                                                                                                                                                                  |
| `PUT /api/v1/admin/pricing/settings {"freeShippingThresholdPaise":5000000}`, then `GET /api/v1/settings/public?group=pricing` (A-146)                                                                                                                                          | the new threshold at once; a `settings.changed` outbox row committed with the write                                                                                                                                                                                                                                                                                                     |
| `GET /api/v1/admin/pricing/settings`; `PUT` it with `{"shippingTaxClassCode":"NOPE"}` (A-171)                                                                                                                                                                                  | GET answers `shippingTaxClassCode`; PUT 422 `TAX_CLASS_UNKNOWN`, nothing stored                                                                                                                                                                                                                                                                                                         |
| `GET /api/v1/admin/catalog/categories/tree`; `GET /api/v1/admin/catalog/variants/{id}/inventory` for a sold variant (UX-54)                                                                                                                                                    | Sofas' `listingCount` equals its listing's `totalCount`; the sale move answers `orderNumber` (`CW/…`)                                                                                                                                                                                                                                                                                   |
| `GET /api/v1/admin/pricing/tier-prices`; `GET /api/v1/admin/pricing/discount-rules?status=ACTIVE&scope=CART&action=FREE_SHIPPING&activeFrom=2027-10-20&activeTo=2027-10-26` (UX-71)                                                                                            | rows answer `productName`/`productSku`; only matching rules, paged                                                                                                                                                                                                                                                                                                                      |
| `npm run job -- popularity-recompute --force`; meanwhile `POST /api/v1/admin/jobs {"kind":"popularity.recompute"}` and the old route (A-187)                                                                                                                                   | `{updated}`; the job RUNNING until the run ends, then SUCCEEDED; the old route 409 POPULARITY_RECOMPUTE_RUNNING                                                                                                                                                                                                                                                                         |
| `POST /api/v1/admin/jobs {"kind":"orders.reconcile","options":{"olderThanMinutes":0}}` (A-191)                                                                                                                                                                                 | 202, then SUCCEEDED with the report in `result`; beside the worker's run it waits, and `POST /admin/orders/reconcile` answers 409 RECONCILIATION_RUNNING                                                                                                                                                                                                                                |
| `PATCH /api/v1/admin/pricing/coupons/{id}` with `endsAt` before its start (A-167 sibling)                                                                                                                                                                                      | 422 VALIDATION_ERROR, `details.field` endsAt; nothing stored                                                                                                                                                                                                                                                                                                                            |
| Create an automatic coupon (10 %, `isAutoApply`), then `POST /api/v1/pricing/quote` with no code, and again with another code (A-271)                                                                                                                                          | the automatic coupon applied, `appliedCouponAutomatic: true`; the typed code replaces it                                                                                                                                                                                                                                                                                                |
| A CART rule with `usageLimit` 1; place two orders that both use it at the same moment (A-272)                                                                                                                                                                                  | one is placed with the discount; the other answers 409 `PRICE_CHANGED` with the price without the rule; `usedCount` 1                                                                                                                                                                                                                                                                   |
| `DELETE /api/v1/admin/catalog/tax-classes/{id}` of the class delivery is taxed at (A-273)                                                                                                                                                                                      | 409 `TAX_CLASS_IN_USE` naming `shippingTaxClassCode`; renaming the class still saves                                                                                                                                                                                                                                                                                                    |
| `PUT /api/v1/admin/catalog/settings` with a new `newArrivalDays` (A-274)                                                                                                                                                                                                       | the answer at once; a `collections.evaluate-all` job in the job list, and the rule categories' counts follow                                                                                                                                                                                                                                                                            |
| `PATCH /api/v1/admin/pricing/tier-prices/{id}` twice from one `version` (A-275)                                                                                                                                                                                                | 200, then 409 `STALE_RESOURCE`; a change leaving both a price and a discount is 422                                                                                                                                                                                                                                                                                                     |
| `PATCH /api/v1/admin/cms/help/categories/{id}` past the depth cap, then with a stale `version` (A-277)                                                                                                                                                                         | 422, then 409; nothing saved: the name, version, parent and paths are as they were (`ed45bb9`)                                                                                                                                                                                                                                                                                          |
| Delete a help category while an article is being created in it (A-277)                                                                                                                                                                                                         | either the delete's 409 names the article (`details.conflictsWith`), or the create answers 404 (`e0d3aa1`)                                                                                                                                                                                                                                                                              |
| `GET /api/v1/admin/cms/faqs?visibility=HIDDEN` (A-073)                                                                                                                                                                                                                         | 422 `VALIDATION_ERROR` naming `visibility` (`e24f348`)                                                                                                                                                                                                                                                                                                                                  |

---

## Repository layout

```
clearwood/
  backend/            Node 22.12+ + Express 4 + TypeScript + Prisma
    prisma/           schema.prisma, migrations/, seed.ts
      seed/           01-settings … 07-demo-catalog, media-assets, data/ (pure data files)
    src/
      config/         env (Zod), logger (pino), prisma client
      drivers/        cache | storage | mail  (interface + local impl + documented TODO stub)
      middleware/     requestId, httpLogger, validate, rateLimiter, notFound, errorHandler, asyncHandler
      routes/ controllers/ services/ repositories/    <- R1 layering
      docs/           OpenAPI registry + document
      utils/          AppError, response helpers, jsonColumn, slug
    tests/            Vitest + Supertest
  frontend/web/       React 18 + Vite + TS + Tailwind  (storefront, port 7181)
  frontend/admin/     React 18 + Vite + TS + Tailwind  (admin panel, port 7182)
  shared/             constants, enums, API + catalog types, Zod schemas, money utils, Tailwind preset
  infra/              nginx + pm2 configs (Prompt 17)
  docs/               constitution, roadmap, migration plan, api/*.http
```

## Scripts

| Script                                                      | What it does            |
| ----------------------------------------------------------- | ----------------------- |
| `npm run dev` / `npm run dev:backend`                       | the API in watch mode   |
| `npm run build`                                             | shared → backend        |
| `npm test`                                                  | shared + backend suites |
| `npm run typecheck` / `lint` / `format`                     | quality gates           |
| `npm run db:migrate` / `db:seed` / `db:studio` / `db:reset` | Prisma workflows        |

## Non-negotiables

Read [.github/copilot-instructions.md](.github/copilot-instructions.md) before contributing, and
[docs/PROJECT_CONTEXT.md](docs/PROJECT_CONTEXT.md) for the full constitution. The short version:
layered backend (routes → controller → service → repository), Zod on every input (422 on failure),
one response envelope, one error middleware, everything under `/api/v1`, everything documented in
OpenAPI, no hardcoded business values, money in integer paise, and a CORS allowlist that is never `*`.

---

## Going live later

See [docs/DB_MIGRATION_PLAN.md](docs/DB_MIGRATION_PLAN.md) for the exact SQLite → MySQL 8 procedure,
plus the matching switches for Redis, S3, SMTP and Razorpay. In every case the application code is
untouched — only `backend/.env` changes.

## Troubleshooting

| Symptom                                                               | Fix                                                                                                                                                                                                                                      |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `EADDRINUSE 7180/7181/7182`                                           | the ports are reserved; stop whatever holds them rather than changing the port                                                                                                                                                           |
| Storefront badge is red                                               | the API is not running, or neither `WEB_ORIGIN` nor `WEB_ORIGINS` lists the storefront's origin (A-021; `CORS_ORIGINS`, when set, must list it too)                                                                                      |
| Admin requests answer 403 `CORS_ORIGIN_NOT_ALLOWED`                   | the admin is served from an origin `ADMIN_ORIGIN` and `ADMIN_ORIGINS` do not list (A-021), or from the storefront's: add its exact origin to `ADMIN_ORIGINS`                                                                             |
| `Invalid environment configuration` on boot                           | the message lists every offending key; compare with `backend/.env.example`                                                                                                                                                               |
| `prisma generate` fails with `unable to get local issuer certificate` | corporate TLS interception — run installs with `$env:NODE_OPTIONS="--use-system-ca"` (Node 20+ with a system CA store) or set `NODE_EXTRA_CA_CERTS` to your root CA                                                                      |
| `npm install` reports skipped install scripts                         | run `npm approve-scripts --allow-scripts-pending` (npm 11+) so Prisma and esbuild can fetch their binaries                                                                                                                               |
| `/ready` says `degraded`                                              | Redis is unreachable; reads are served from MySQL and rate limits count per process until it returns — check `REDIS_URL`                                                                                                                 |
| Seed products refuse "Publish now" with `INVALID_CATEGORY_ATTRIBUTES` | the database was seeded before the category tree linked those attributes: `npm run catalog:backfill-category-attributes --workspace backend` lists the missing links, add `-- --apply` to create them (existing links are never changed) |
