# ClearWood — system design (production baseline)

> **What this is.** The production architecture that Phases 3 – 8 of the program in `docs/AUDIT.md`
> build toward, written in Phase 2 (2026-12-06). Every number is either **measured** (the method is
> named) or **derived** (the arithmetic is shown). Anything that is not true of `main` today is
> marked **TARGET** with the phase that delivers it. The engineering rules stay in
> `.github/copilot-instructions.md` and `docs/PROJECT_CONTEXT.md`; this file says how the pieces fit
> on the one server the owner has.
>
> **LEAD INPUT still needed:** the vCPU count of the VPS (`nproc`). Everything below is planned for
> 4 vCPU, with the 2- and 8-vCPU variants in §5.

---

## 1. Topology on the single VPS

One Ubuntu VPS: **16 GB RAM, 200 GB disk** (owner, 2026-12-06). Everything below runs on it; only
nginx listens on a public interface.

```
                 Internet ──TLS 1.2/1.3──► nginx :443                                 TARGET P7
                                            │  limit_req per IP · client_max_body_size
                                            │  proxy timeouts · gzip/brotli
                                            │  proxy_set_header X-CW-Internal "";  (strips it)
         ┌──────────────────────────────────┼──────────────────────────────────────┐
         │                                  │                                      │
   www.<domain>                       /api/v1, /media                       admin.<domain>
   storefront Next.js 16              API: PM2 cluster ×4                   admin static export
   PM2 fork ×1  127.0.0.1:7190        127.0.0.1:7180 (HOST=127.0.0.1)       files served by nginx
   │  SSR → API on loopback,          routes → controller → service →       (calls the API through
   │  x-cw-internal (BC-5)            repository (R1)                        its own vhost)
   └──────────────────────────────────►│        │
                                       ▼        ▼
                         MySQL 8 127.0.0.1:3306   Redis 7 127.0.0.1:6380
                         (4×8 pooled + worker 4   (answer caches, rate-limit
                          + 1 tunnel + 2 deploy)   counters; noeviction, §5)
                                       ▲        ▲
                                       └────────┴──── clearwood-worker  PM2 fork ×1   Phase 3
                                                      every scheduled job, each behind a
                                                      MySQL lease (MaintenanceTask row)

   /media      → today: express.static in the API (local driver); TARGET P7: nginx serves the
                 upload root directly, `expires 7d`, the API stays the fallback
   private docs → <LOCAL_UPLOAD_DIR>-private; never under nginx, never on a CDN (A-009, done)
   later media  → STORAGE_DRIVER=s3 + CDN in front of the bucket (driver exists; §5 says when)
```

| Process          | Today (verified)                                                                                                                                                                                                                                                                                                                                                                                               | Target                                                                                                                                                   |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| nginx            | not configured on the VPS (`infra/README.md`, "What is deliberately not configured"); both clients ship templates (`*/deploy/nginx/*.conf.template`) with neither `limit_req` nor the header strip                                                                                                                                                                                                             | **TARGET P7** (`infra/nginx/` pack) and storefront Prompt 14: TLS, `limit_req`, body limits, timeouts, `X-CW-Internal` stripped on every public location |
| API              | `infra/ecosystem.config.cjs`: cluster ×4, `--max-old-space-size=384`, `max_memory_restart: 512M`, `kill_timeout: 10000`, loopback bind                                                                                                                                                                                                                                                                         | unchanged; web workers run **no timers** once the worker exists                                                                                          |
| Scheduled work   | `clearwood-worker` (`src/worker.ts`, PM2 fork ×1, 512 MB, pool 4; Phase 3, A-028): webhook processing (A-033), confirmation follow-ups (A-029), payment reconciliation, refund verification, checkout-session expiry, the listing reconciler, admin jobs (A-132), the outbox drain (A-129), the retention purge and the stuck-job reaper (A-114), each leased (the job table below); web workers run no timers | cart clean-up (A-051, P5) joins the same runner; tracking polls with Shiprocket (Phase 10)                                                               |
| Storefront       | `frontend_clearwood/deploy/ecosystem.config.cjs`: fork ×1 on 7190, `max_memory_restart: 768M`                                                                                                                                                                                                                                                                                                                  | one instance while its caches live in its memory (D64); two once they move to Redis                                                                      |
| MySQL 8, Redis 7 | on the box, loopback only (`infra/README.md` §2, §2b)                                                                                                                                                                                                                                                                                                                                                          | the settings in §5                                                                                                                                       |

### The job table (A-028, D6)

One `MaintenanceTask` row per job, seeded create-only (`src/jobs/codes.ts`); `src/jobs/definitions.ts`
holds the same table and `infra/README.md` repeats it for operators. A run takes the row's lease
by compare-and-set, renews it between items (`keepAlive`), stops itself at its timeout (shorter
than the lease), isolates each item, and records its metric on the row (`runCount`, `failCount`,
`lastDurationMs`, `lastResultJson`, `lastError`) and one log line. `nextRunAt` makes it one run per
interval however many runners offer it; the admin's reconcile ignores the schedule but never a
live lease (409 `RECONCILIATION_RUNNING`).

| Job                       | Interval + jitter | Lease                       | Timeout                 | Batch | Per item                                                             |
| ------------------------- | ----------------- | --------------------------- | ----------------------- | ----- | -------------------------------------------------------------------- |
| `webhook-processing`      | 10 s + 0–5 s      | 300 s                       | 240 s                   | 50    | a stored Razorpay event, on its own lease                            |
| `order-follow-up`         | 15 s + 0–5 s      | 300 s                       | 240 s                   | 50    | an order's follow-up steps, on their lease                           |
| `outbox-drain`            | 5 s + 0–2 s       | 120 s                       | 90 s                    | 100   | an outbox event, on its own lease (A-129)                            |
| `payment-reconciliation`  | 300 s + 0–30 s    | 600 s                       | 480 s                   | 100   | an order; a payment's legs                                           |
| `refund-verification`     | 120 s + 0–15 s    | 300 s                       | 240 s                   | 100   | a refund (claimed); a reversal                                       |
| `checkout-session-expiry` | 300 s + 0–30 s    | 120 s                       | 60 s                    | 1000  | one bounded UPDATE                                                   |
| `listing-index`           | 60 s + 0–10 s     | 300 s                       | 300 s                   | —     | a re-price batch (its own lease)                                     |
| `admin-jobs`              | 5 s + 0–2 s       | 60 s per admin job, renewed | the kind's: 900–1,800 s | 1 job | an admin job (A-132, D12), on its own lease                          |
| `retention-purge`         | 3,600 s + 0–300 s | 900 s                       | 600 s (stops at 540 s)  | 500   | one table's batch, each table in turn (A-114)                        |
| `stuck-job-reaper`        | 300 s + 0–30 s    | 120 s                       | 60 s                    | 100   | one step: imports, reindexes, uploads, notifications, leases (A-114) |

**Admin jobs (A-132, lead decision D12, Phases 4–5).** Long admin work never runs in a request.
`POST /api/v1/admin/jobs` (and the search reindex route) writes an `AdminJob` QUEUED and answers 202
with its `JobStatus`. `admin-jobs` first requeues jobs whose lease expired (FAILED
`JOB_WORKER_LOST` after 3 attempts). It then claims the oldest QUEUED job of a kind with none
RUNNING, using one predicated UPDATE plus the unique `runningKind`, runs it on a 60 s lease renewed
between batches, writes its progress at most once a second, and stops it at its kind's timeout
(`JOB_TIMED_OUT`). It records `result` or `error`; one item's failure never fails its batch, and a
job with failed items ends FAILED with its result kept. One worker process runs one admin job at a
time, and across workers one per kind. Kinds: `search.reindex` 1,800 s, `catalog.import.commit`
1,800 s (resumes an IMPORTING import), `collections.evaluate-all` 900 s; later Parts add cart
clean-up (E3), popularity (F7), enquiry retention (D6), the rendition backfill (F6) and the purges
(A8). The same request (kind and options) while one is QUEUED or RUNNING answers that job.

**Webhooks (A-033).** The route stores a signed event and answers at once; it never calls Razorpay
and never processes. `webhook-processing` takes each stored event on a lease of its own
(`processingLockedAt` NULL or older than 5 minutes — the same claim an admin replay makes), and
re-drives FAILED events below `WEBHOOK_MAX_ATTEMPTS` after a backoff of 1, 4, 16, 64 … minutes
(at most 6 h) and events whose processor died. A delivery accepted more than
`WEBHOOK_REPLAY_WINDOW_MINUTES` after Razorpay created it is processed from the entity's current
state, read back from Razorpay first. **Worst-case delay of a confirmation only a webhook brings**
(the shopper closed the tab before the verify call): 15 s (interval + jitter) while the worker is
up; plus the 5-minute lease if the worker died holding the event; plus the backoff if processing
fails. Independently, `payment-reconciliation` asks Razorpay about every unpaid order past its hold,
so a captured payment is confirmed within the hold plus about 5.5 minutes even if every webhook is
lost.

---

## 2. Request paths and cache layers

```
browser ── ETag/304 ──► nginx (no proxy cache) ──► API ── Redis answer cache ── MySQL
   ▲                                                │   (wrap: single-flight per process,
   │                                                │    epoch-guarded writes, §42)
   └── storefront SSR cache ◄── revalidate tags ────┘   (BC-13: catalog, nav, cms, settings)
```

| Route class                                                                                 | Browser / HTTP                                                                                                                                                     | Redis answer cache (TTL, invalidated by)                                                                                                                                                                                                                                                                                                                       | Storefront                           |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| **Public catalog** (listing, filters, landing, PDP, tree, navigation, collections, resolve) | weak `ETag` + 304; `public, max-age=60` (lists) / `120` (PDP), `stale-while-revalidate=60`; **`private, max-age=…` when the request is signed in** (BC-7, Phase 2) | `sf:list:` grids and landings by query hash and pricing audience, `sf:facet:`, `sf:pdp:` (`STOREFRONT_CACHE_TTL_SECONDS` 120), `cat:tree:`, `cat:slug:`, `nav:` (300 s), `attr:swatch:`; dropped by the catalogue's outbox topics (`catalogCache.service`, A-129; PROJECT_CONTEXT §16, §43, §48, §53) and by the reconciler when a clock boundary passes (§47) | `catalog`, `nav` tags                |
| **Public content** (home, pages, banners, announcement)                                     | `ETag` + 304; `public, max-age=300`; `private` when signed in; **`Vary: User-Agent` when the device was inferred** (BC-7)                                          | `cms:` pages per device and audience (`CMS_CACHE_TTL_SECONDS` 300); every CMS write drops them                                                                                                                                                                                                                                                                 | `cms` tag                            |
| **Public settings, sitemap, robots**                                                        | `GET /settings/public` uncached by HTTP; the sitemap sections are cached per page number (**only real page numbers**, BC-6)                                        | `settings:` 60 s (stale after pricing/payment writes: A-146, Phase 5); `cms:sitemap:`                                                                                                                                                                                                                                                                          | `settings` tag                       |
| **Personalised** (cart, wishlist, checkout, account, orders, auth)                          | **never cached**: no `Cache-Control: public`, no ETag                                                                                                              | only request-constant configuration (pricing settings, default group, tax class, zones and rates: `price:set:`, `price:ship:`, 120 s) — never a shopper's answer                                                                                                                                                                                               | `private, no-store` (storefront D57) |
| **Admin**                                                                                   | never cached                                                                                                                                                       | none of its own (reads hit MySQL; the permission cache is per process and keyed on `permissionVersion`, §42)                                                                                                                                                                                                                                                   | —                                    |

What is **never** cached anywhere: anything behind a customer or admin session, money (quotes are
recomputed; orders render their frozen snapshot), stock decisions (checkout's locked reservation is
the only authority), tokens, OTP challenges, idempotency answers outside their ledger.

**No shared HTTP cache today.** nginx is a pass-through; the `private` and `Vary` headers of BC-7
exist so that adding one later (TARGET, after P7, only for anonymous public GETs) cannot leak a
customer group's prices or the mobile layout.

---

## 3. Consistency model: one writer per invariant

Every guarantee below is a **database** guarantee (a row lock or a predicated update), proven by a
parallel-request test. The register of predicated writes is PROJECT_CONTEXT §37
(`tests/predicated-writes.test.ts` enforces its shape).

| Invariant                                                                                               | The one writer                                                                                                                                                                                                                                                                                                                                                  | Database guarantee                                                                                                                                                                                                                                                                                                                                                                                                                        | Proof                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stockQty`, `reservedQty`, the inventory ledger                                                         | `inventory.service` only (`npm run check:stock`)                                                                                                                                                                                                                                                                                                                | `SELECT … FOR UPDATE` on the variant; reservation status compare-and-set (consume A-010, return A-039)                                                                                                                                                                                                                                                                                                                                    | `orders-api.test.ts` (parallel checkouts, cancels), `admin-inventory-import.test.ts`                                                                                                                                                  |
| `Order.status`                                                                                          | `orderStateMachine.transition`, and `moveIn` in the caller's transaction (the parcels' derived moves through `shipmentService.followParcelsIn`, A-084); every change writes its history and audit rows in the same transaction (UX-45)                                                                                                                          | compare-and-set on the current status (+ `expect`, A-016); the parcels' moves under the Order row lock                                                                                                                                                                                                                                                                                                                                    | `orders-api.test.ts`, `status-transitions.test.ts`                                                                                                                                                                                    |
| A parcel's status and what moves with it (dated column, timeline, NDRs, refunded units, COD, the order) | `shipmentService.move` / `moveIn` (status route, AWB, pickup, cancel, courier update, NDR RETURN, one-dialog booking) (A-041)                                                                                                                                                                                                                                   | Order row lock first (A-007), then `shipmentRepository.transitionStatus`: compare-and-set on the status the move was decided from (+ `expect`, e.g. `awbNumber IS NULL` for a docket)                                                                                                                                                                                                                                                     | `status-transitions.test.ts` (two moves from one reading; two dockets at once), `fulfilment-provider.test.ts`                                                                                                                         |
| A return's status                                                                                       | `return.service` steps                                                                                                                                                                                                                                                                                                                                          | `returnRepository.transitionStatus` compare-and-set + its audit row in one transaction (RETURN_CHANGED); completion claim (A-017)                                                                                                                                                                                                                                                                                                         | `status-transitions.test.ts` (approve and reject at once)                                                                                                                                                                             |
| What an order can still send back; the order's RETURN_REQUESTED / RETURNED / DELIVERED move             | `return.service` (`create`, `inStep`)                                                                                                                                                                                                                                                                                                                           | the Order row `FOR UPDATE` first, then the return's compare-and-set and the order's derived move in the same transaction (A-081, S1)                                                                                                                                                                                                                                                                                                      | `returns.test.ts`: two raises at once, one takes the last unit; a failure between the two moves neither                                                                                                                               |
| A return's price and its refund's                                                                       | `return.service` (`heldBeforeIn`) through `refundService.priceUnitsIn` and `request` (`withHeldReturns`)                                                                                                                                                                                                                                                        | the Order row `FOR UPDATE` in the raise, the approval and the refund request; one sequence per order: refunds in flight or booked, then the open REFUND returns in the order they were raised (A-186)                                                                                                                                                                                                                                     | `returns.test.ts` (two and three open returns, completed in random order), `refund-calculator.test.ts` (400 seeded orders)                                                                                                            |
| Units an open return holds are not refunded by hand                                                     | `refund.service` `request` and `preview` (`returnHoldings`, shared with `return.service`)                                                                                                                                                                                                                                                                       | read under the Order row lock the request takes; 409 `REFUND_UNITS_IN_RETURN` (A-219)                                                                                                                                                                                                                                                                                                                                                     | `returns.test.ts` (S-1)                                                                                                                                                                                                               |
| An order's status while a return is open                                                                | the return steps (`followReturnsIn`)                                                                                                                                                                                                                                                                                                                            | the hand route reads the open returns in its transaction after its compare-and-set took the Order row (`refuseWhileReturnOpen`, 409 `RETURN_OPEN`, A-048)                                                                                                                                                                                                                                                                                 | `orders-api.test.ts` (a raise racing the change)                                                                                                                                                                                      |
| A refund's units back on sale (`RefundItem.restockedQty`, `Refund.restockedAt`)                         | `inventoryService.restockRefundItem`, `refundRepository.markRestockedIfComplete`                                                                                                                                                                                                                                                                                | per line `restockedQty < qty` predicated, in the stock move's transaction with its RETURN ledger row; `restockedAt` only when no stocked line is short (A-165)                                                                                                                                                                                                                                                                            | `refund-execution.test.ts`                                                                                                                                                                                                            |
| One parcel per draft click; never more units than owed                                                  | `shipmentService.create` (`Idempotency-Key` required)                                                                                                                                                                                                                                                                                                           | idempotency record; remaining units re-derived under the Order row lock                                                                                                                                                                                                                                                                                                                                                                   | `status-transitions.test.ts` (two drafts of one unit)                                                                                                                                                                                 |
| One docket per courier (until A-117's key)                                                              | `shipmentService.assertAwbFreeIn` (one-dialog booking and the AWB route)                                                                                                                                                                                                                                                                                        | `shippingProviderRepository.lockByCodeIn` (`FOR UPDATE` on the provider row, after the order's), then a locking read of the docket's holder                                                                                                                                                                                                                                                                                               | `status-transitions.test.ts` (two orders, one docket)                                                                                                                                                                                 |
| Units off the shipping (`RefundItem.withdrawnQty`)                                                      | `refund.service` at the request; the void parcel move (`withdrawRefundedIn` → `refundRepository.withdrawUnitsIn`) after it (A-043)                                                                                                                                                                                                                              | the Order row lock both hold                                                                                                                                                                                                                                                                                                                                                                                                              | `status-transitions.test.ts` (R2), ledger check 16                                                                                                                                                                                    |
| An NDR's decision and its end                                                                           | `ndrService.act` (decision); `ndrSettlementService.settleIn` (the parcel's final move, `npm run ndr:settle`) (A-088)                                                                                                                                                                                                                                            | Order row lock; parcel re-read UNDELIVERED; compare-and-set on `status IN (OPEN, ACTION_REQUESTED, RTO)` (`decideIn`, `settleIn`)                                                                                                                                                                                                                                                                                                         | `status-transitions.test.ts`, `fulfilment-provider.test.ts`, `ndr-settle.test.ts`                                                                                                                                                     |
| One message per order event                                                                             | the transaction that makes the change (`notification.order`, A-085)                                                                                                                                                                                                                                                                                             | `outbox.enqueue(tx, …)`, unique `dedupeKey`                                                                                                                                                                                                                                                                                                                                                                                               | `status-transitions.test.ts`, `checkout-session.test.ts`                                                                                                                                                                              |
| One order per checkout session                                                                          | `checkoutSessionRepository.claimForPlacement` / `linkOrder` (A-003)                                                                                                                                                                                                                                                                                             | predicated claim with a lease                                                                                                                                                                                                                                                                                                                                                                                                             | `orders-api.test.ts`: 8 parallel places → 1 order                                                                                                                                                                                     |
| One placement or one give-up per checkout session                                                       | `checkoutSessionRepository.claimForPlacement` (A-003); `checkoutSessionRepository.abandon` (the Part B sweep, S1)                                                                                                                                                                                                                                               | both compare-and-set from ACTIVE, or a PLACING claim past its lease; an abandon while a placement holds the session answers 409 `CHECKOUT_PLACEMENT_IN_PROGRESS` and changes nothing; an ended session keeps its status                                                                                                                                                                                                                   | `checkout-session.test.ts` (an abandon during a placement)                                                                                                                                                                            |
| Money in and out (capture, refunds, reversals)                                                          | checkout `confirmPayment`, `refundService`, `refundReservation`                                                                                                                                                                                                                                                                                                 | the confirmation's one transaction (payment and order compare-and-sets, A-029); reservation `paid >= refunded + reserved + amount`; execution claim                                                                                                                                                                                                                                                                                       | `razorpay-flows.test.ts`, `refund-execution.test.ts`, `refund-reservation.test.ts`                                                                                                                                                    |
| Coupon usage                                                                                            | `couponRedemptionService`                                                                                                                                                                                                                                                                                                                                       | `usedCount < usageLimit` under the coupon row lock (A-005)                                                                                                                                                                                                                                                                                                                                                                                | `pricing-api.test.ts`                                                                                                                                                                                                                 |
| COD amount on parcels                                                                                   | `shipment.service` `planCod`                                                                                                                                                                                                                                                                                                                                    | Order row lock, always first in the transaction (A-007)                                                                                                                                                                                                                                                                                                                                                                                   | `fulfilment-api.test.ts`                                                                                                                                                                                                              |
| OTP guesses                                                                                             | `otpService`                                                                                                                                                                                                                                                                                                                                                    | `claimAttempt`, `consume` (A-002)                                                                                                                                                                                                                                                                                                                                                                                                         | `auth-customer.test.ts`                                                                                                                                                                                                               |
| One ACTIVE cart per owner; line quantity; cart version                                                  | `cart.service`                                                                                                                                                                                                                                                                                                                                                  | unique `activeOwnerKey`; quantity compare-and-set; version moves on every change (BC-24; A-092 P5)                                                                                                                                                                                                                                                                                                                                        | `cart-api.test.ts`                                                                                                                                                                                                                    |
| Order numbers                                                                                           | `orderSequenceRepository`                                                                                                                                                                                                                                                                                                                                       | `lastNumber` compare-and-set with retries                                                                                                                                                                                                                                                                                                                                                                                                 | `orders-api.test.ts`, `concurrency-numbering.test.ts`                                                                                                                                                                                 |
| GST document numbers (tax invoice and credit-note series), shipment and return numbers                  | `documentSequenceRepository.next`, inside the transaction that inserts the document (A-079); a new series created, committed on its own, before the issuing transaction opens (`invoiceService.prepareSeries` → `documentSequenceRepository.ensure`, the shape of `codGuardRepository.ensure`); shipment and return numbers in a short transaction of their own | one `INSERT … ON DUPLICATE KEY UPDATE lastNumber = lastNumber + 1` holds the series row to the commit: concurrent issues queue on it and a rollback gives the number back; a series row created inside a transaction that rolls back would leave the allocations waiting for it deadlocked, one that exists only queues them                                                                                                              | `concurrency-numbering.test.ts` (10 transactions on a new series, every third rolled back: 1..6; the first tax invoices of a year, the issue holding the first number failing while two wait: both take 1 and 2), `documents.test.ts` |
| One tax invoice per order; one credit note per refund                                                   | `invoiceService.issueInvoice` / `issueCreditNote`                                                                                                                                                                                                                                                                                                               | the Order row lock first, the existing document re-read under it; unique `OrderDocument.taxInvoiceOrderId` / `refundId` as the backstop: a collision answers the document that won. The order's invoice, wherever one is read (a repeat of the issue, the shopper's download, a credit note's invoice), is its keyed one, else its earliest (`ITS_INVOICE_FIRST`); the backfill keys the earliest and moves a key off a later one (A-079) | `documents.test.ts` (two issues at once, with and without the lock; an order invoiced twice before A-079)                                                                                                                             |
| A document's stored PDF                                                                                 | `invoiceService.ensureStored` (the issuing call, `document.render`, a download)                                                                                                                                                                                                                                                                                 | completion fenced on `checksum IS NULL`; the PDF a pure function of `OrderDocument.dataJson` (PDFKit's dates and trailer ID from the frozen issue instant), so every render is the same file                                                                                                                                                                                                                                              | `documents.test.ts` (three renders at once; a re-render 1.1 s later is byte-identical)                                                                                                                                                |
| Refresh-token rotation                                                                                  | `refreshTokenRepository.claim`                                                                                                                                                                                                                                                                                                                                  | `usedAt IS NULL AND revokedAt IS NULL`; reuse revokes the family                                                                                                                                                                                                                                                                                                                                                                          | `auth-*.test.ts`                                                                                                                                                                                                                      |
| Admin edits                                                                                             | `repositories/versioned.updateVersioned`                                                                                                                                                                                                                                                                                                                        | `version = <caller's>` → 409 `STALE_RESOURCE` (split accounts and rules claim it in the write, A-164; the remaining gaps are A-170)                                                                                                                                                                                                                                                                                                       | `predicated-writes.test.ts`                                                                                                                                                                                                           |
| Listing index and every scheduled job                                                                   | the lease holder of its `MaintenanceTask` row                                                                                                                                                                                                                                                                                                                   | compare-and-set on `leaseExpiresAt`                                                                                                                                                                                                                                                                                                                                                                                                       | `listing-reconciler*.test.ts`                                                                                                                                                                                                         |
| Each outbox event delivered and settled once                                                            | `outboxDelivery.deliver` (the API's fast path and `outbox-drain`)                                                                                                                                                                                                                                                                                               | the claim is one predicated UPDATE leasing rows to a per-round token; DONE, retry and DEAD are fenced on `id`, that token and PENDING (A-129)                                                                                                                                                                                                                                                                                             | `event-outbox.test.ts` (the fast path races the drain on one row)                                                                                                                                                                     |
| ProductStat counters                                                                                    | the outbox's counter topics                                                                                                                                                                                                                                                                                                                                     | keyed on their source row (an order line, a cart event); applied in the acknowledgement's transaction; `wishlistCount` recounted under `FOR UPDATE`                                                                                                                                                                                                                                                                                       | `orders-api.test.ts`, `cart-api.test.ts`, `wishlist-api.test.ts`                                                                                                                                                                      |

Rules: no outbound call or cache drop inside a transaction (Appendix C of AUDIT: holds for all 44
transactions). The work that follows a write is an outbox row written in that write's transaction
and delivered after the commit (A-129, below); a lost delivery is retried from its row, and a
reconciler still repairs what a row cannot describe, never by trusting an event (§45). Part B adds transactions (the parcel move, the NDR decision, the one-dialog booking, the NDR settlement); none of them calls out: the courier is asked before the move (AWB, pickup, cancel) or after the commit (an NDR decision).

### Work after a write: two outboxes, never a third (A-129, lead decision D4)

Every side effect of a business write is durable work, recorded in the write's own transaction by
one of two mechanisms, side by side:

|                  | `OutboxEvent` (A-129, Phases 4–5)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `Order.followUpAt` (A-029, Phase 3)                                                                                                                               |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Carries          | search documents, cache drops and storefront revalidation, category recounts, the ProductStat counters: whatever follows a catalogue, content, cart, wishlist or order-confirmation write, and the customer's order messages (`notification.order`: placed, payment failed, shipped, out for delivery, delivered, cancelled; A-085); a GST document's PDF (`document.render`, keyed `document.render:<documentId>`) and the tax invoice's email (`notification.invoice`, keyed `notify:INVOICE_ISSUED:<orderId>`; its delivery stores the PDF first; A-079) | an order's own steps once it is confirmed: the holds become the sale, the coupon is spent, the Route transfers, the confirmation email; proven on the money paths |
| Written          | `outbox.enqueue(tx, { topic, aggregateType, aggregateId, payload, dedupeKey })` inside the write's transaction (`runInTransaction`); a duplicate `dedupeKey` is skipped                                                                                                                                                                                                                                                                                                                                                                                     | the order's compare-and-set sets `followUpAt`                                                                                                                     |
| Delivered        | after the response, by the API that wrote it (`middleware/outboxScope.ts`, `OUTBOX_FAST_PATH_BUDGET_MS` 3 s, never worker-only rows); everything else by `outbox-drain`                                                                                                                                                                                                                                                                                                                                                                                     | at once by the confirming caller (`runFollowUpNow`), otherwise by `order-follow-up`                                                                               |
| Claim and settle | one predicated UPDATE (PENDING, due, no live lease; READ COMMITTED, so it passes over rows another delivery holds) leases rows to a per-round token and counts an attempt; DONE, retry and DEAD are each one UPDATE fenced on that token and PENDING                                                                                                                                                                                                                                                                                                        | the order's follow-up lease                                                                                                                                       |
| Failure          | retried after a doubling back-off with equal jitter, from `OUTBOX_RETRY_BASE_SECONDS` (15 s) up to `OUTBOX_RETRY_MAX_SECONDS` (30 min); DEAD after `OUTBOX_MAX_ATTEMPTS` (8): logged at error and listed under `outbox` on the payment attention queue                                                                                                                                                                                                                                                                                                      | due again after 1, 4, 16 … minutes (at most 6 h); the order on the attention queue (FOLLOW_UP_FAILING)                                                            |
| Exactly once     | topics are idempotent: a search document or cache drop may run twice; a counter is keyed on its source row and applied inside the acknowledgement's transaction, so it commits if and only if the row becomes DONE; `wishlistCount` is an absolute recount; an order message is keyed (§11) and its delivery calls `dispatch`, which never throws, so a failed send is a FAILED log row, not a retry; a document render is idempotent by its fenced completion; a release that does not know a topic never claims it                                        | each step keyed on the order's state and re-runnable                                                                                                              |

A write decides when it enqueues whether its row is **worker-only**: a catalogue-wide topic
(`pricing.changed.all`, `category.changed.all`, `attribute.changed.all`), a category move or parent
change, a subtree above 50 categories, or a write that rebuilds the documents or prices of more than
100 products (`CATEGORY_FAST_PATH_LIMIT`, `PRODUCT_FAST_PATH_LIMIT` in `events/catalogOutbox.ts`).
The API's fast path never claims those, so a request never leaves its process re-indexing for
minutes (S7); the drain takes them within its interval (5 s + 0–2 s). With no worker running they
wait (in development: `npm run dev:worker` or `JOBS_IN_PROCESS=true`). Rows a job writes in the
worker are delivered right after each commit. The in-process bus is gone: `catalogEvents.settled()`
only waits for this process's deliveries in flight (tests use it), and nothing depends on an event
that is not a row. There is never a third mechanism.

### Payment sequences (Phase 3)

Every step below is a predicated write on an allowed predecessor (M2), so any of them may run twice,
in any order, from any of its callers; the step that loses a race is a no-op its caller sees.
Razorpay stays off (`RAZORPAY_ENABLED=false`) until the owner goes live; the code below runs today
against the mock driver and the fake server built from the same recorded fixtures (A1, M7).

**Online payment: place → pay → verify or webhook → confirm → follow-ups.**

1. **Place** (`POST /checkout/{sessionId}/place`). ONE transaction writes the order, its stock holds,
   the coupon hold and the split allocations (A-027; the split is computed before it opens), with the
   holds kept for the settings' `holdMinutes`. After commit, one bounded call creates the Razorpay
   order (receipt = the order number; the capture mode and window as its `payment.capture` options).
   A refusal or a timeout fails the order and gives its holds back (L5): no payment can exist
   against a Razorpay order whose id the shopper never received.
2. **Pay.** The shopper pays in Razorpay's widget. Every attempt is its own `Payment` row, found by
   its Razorpay payment id (A-014); a failed attempt never fails an order Razorpay still lets them pay.
3. **Verify** (`POST /checkout/verify`, the browser's optimistic path, L3). The signature, then one
   bounded read of the payment (A-031): `captured` confirms; `authorized` is recorded AUTHORIZED and
   the order keeps its holds (A-015) until Razorpay captures it (AUTOMATIC) or the worker does
   (MANUAL); `failed` fails only that attempt; a read that fails answers `PAYMENT_PENDING`, never a
   5xx hiding a payment. The answer's `outcome` (CONFIRMED, PAYMENT_PENDING, PAYMENT_FAILED,
   REFUND_REQUESTED) is what the shopper is told.
4. **Webhook** (`POST /webhooks/razorpay`). The signature over the raw body, the event stored
   RECEIVED under `x-razorpay-event-id` (else the body's sha256, A-012), then 2xx; the route never
   calls Razorpay (A-033). `webhook-processing` takes it on its own lease and routes it by family
   (A-013): `payment.captured` and `order.paid` confirm; `payment.authorized` records the
   authorisation; `payment.failed` fails that attempt; `refund.*` moves the refund forward;
   `transfer.*` the Route leg; `settlement.processed` records the settlement. A status only moves
   forward (A-032): a late `authorized` never undoes a capture.
5. **Confirm** (`checkoutService.confirmPayment`, from 3, 4 or reconciliation, whichever is first).
   ONE transaction: the payment's compare-and-set to CAPTURED and the order's (`paymentStatus`,
   `paidPaise`, CONFIRMED, `confirmedPaymentId`, `followUpAt`) (A-029). A caller whose payment
   compare-and-set lost still confirms an order not yet CONFIRMED. Money that reaches an order closed
   first is recorded and its refund asked for (A-016; the shopper is told REFUND_REQUESTED); that
   refund waits on the attention queue (CAPTURE_ON_CLOSED_ORDER) until staff approve and execute it.
6. **Follow-ups** (`order-follow-up`; the worker's own callers run them at once). Keyed on the
   order's state, each re-runnable: the holds become the sale and the coupon is spent (A-010); the
   Route transfers of the confirming payment, written as PENDING intents first, each leg sent once,
   read back by `notes.allocationId` when an answer was lost and never sending a share a refund has
   taken back (A-018); the confirmation email, once. A failure makes them due again after 1, 4, 16 …
   minutes (at most 6 h) and puts the order on the queue (FOLLOW_UP_FAILING).

**Cash on delivery.** Place confirms at once (CONFIRMED with `followUpAt` set, in one transaction):
the holds become the sale, no transfer and no email (A-183). Guests are capped per phone, email,
device and connection, and may be asked to confirm their phone first (A-026, D2). "COD collected"
records the cash once, in its own transaction: the COD payment PENDING → CAPTURED and
`order.paidPaise` from 0, no status, stock, transfer or refund path (A-038, D3); a delivered order
whose cash nobody recorded is put on the queue after `codCollectionAlertDays` (COD_UNCOLLECTED).
Owner decision O1 (2026-12-09): the shop will not offer cash on delivery. This path stays as built
(the local stack and both clients' `e2e:real` use it until Phase 9) and nothing new is built for it;
it is switched off before opening (`payment.cod.enabled`; `COD_ENABLED=false` on a fresh install).

**Refund → reversal.**

1. **Request** (staff: `POST /admin/orders/{orderNumber}/refunds`; a cancel asks for its own, keyed
   `<orderNumber>/CANCEL/REFUND`). The calculator prices it from its lines, delivery and rounding
   with CGST, SGST and IGST per head (A-036, A-075, A-076); units no parcel carries yet come off the
   shipping while it is live (A-078). REQUESTED → APPROVED is a predicated approval.
2. **Execute** (`POST /admin/refunds/{id}/execute`). Claimed APPROVED or FAILED → PROCESSING with an
   execution lock (H1); the reversal plan is made and recorded and the capacity reserved
   (`paid ≥ refunded + reserved + amount`, H7) before Razorpay is touched; a refund Razorpay already
   holds under the same reference is adopted, never sent again (H3); else one `createRefund` with
   `X-Refund-Idempotency` keyed on the refund and its attempt (A-011).
3. **Outcome.** `processed`: booked once (`settleProcessed`: capacity confirmed in the order
   increment's transaction, A-034; the order's and lines' counters; `paymentStatus`
   PARTIALLY_REFUNDED or REFUNDED, A-078; restock if asked). `pending`: stays PROCESSING with its
   capacity held until the `refund.processed` webhook or `refund-verification` settles it. No answer
   (timeout, reset, 5xx, lost response): PENDING_VERIFICATION, capacity held, 502
   `REFUND_PENDING_VERIFICATION`; only verification, which lists the payment's refunds at Razorpay,
   may settle it (H4). Refused: FAILED, capacity released, the planned reversals void, the withdrawn
   units back to the shipping, REFUND_FAILED on the queue. A `refund.failed` after a refund was booked
   reverses the counters with a predicated update and raises REFUND_FAILED (A-013).
4. **Reversals** (Route). Exactly one side reverses (H5). Legs Razorpay reports processed are
   reversed now; a PENDING or unknown leg keeps a durable reversal obligation, executed when the leg
   settles; a leg not yet sent is reduced or cancelled (A-018, A-163). Every terminal reversal
   outcome releases or confirms its capacity reservation; an unanswered one is settled by
   `refund-verification` (REVERSAL_UNVERIFIED, REVERSAL_FAILED on the queue).
5. **Cash on delivery.** Staff pay outside the system and execute with
   `payout { method, reference }` (the UTR): claimed and booked like a processed provider refund,
   no provider called, no bank detail stored (A-038).

**Reconciliation** (`payment-reconciliation`, every 5 minutes; "Run reconciliation" in the admin
takes the same lease, 409 `RECONCILIATION_RUNNING`). Each step is isolated (A-040: a failed one is
named in `stepsFailed` and the rest still run) and each order within it:

| Step                 | What it settles                                                                                                                                                                                                                                                        |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| open orders          | unpaid orders past their hold: Razorpay's payments for the order (`paid` and `attempted`) decide (A-015): captured → confirm; authorised → wait (MANUAL: capture, then confirm); expire only `created` with no payment, or every attempt failed and the window is over |
| closed orders        | orders closed unpaid inside the capture window: a capture Razorpay made after the close is recorded and its refund asked for (A-016, A-040)                                                                                                                            |
| cancellation refunds | a cancelled, paid order of the last 7 days whose refund the cancel never asked for (the Phase 3 sweep)                                                                                                                                                                 |
| transfers            | a captured payment whose split owes Route legs it does not have: its follow-up made due when this server can make them (Route on, a driver that splits); a payment with nothing to transfer is never listed (A-205 class); allocation totals against legs              |
| orphan reservations  | holds and coupon slots a closed order still keeps, given back (`RECONCILED_ORPHAN`; the coupon slots since the Part B sweep, L5); what is left is counted for a person                                                                                                 |
| stale drafts         | a placement that died before it finished: expired, holds given back (A-027)                                                                                                                                                                                            |
| reserved stock       | variants whose `reservedQty` is not the sum of their RESERVED holds (reported)                                                                                                                                                                                         |
| holds                | a confirmed order's hold that never became the sale (A-010)                                                                                                                                                                                                            |
| refunds              | PENDING_VERIFICATION and long-pending refunds, read back from Razorpay (H4)                                                                                                                                                                                            |
| transfer legs        | legs not settled, read back by `notes.allocationId` (A-018)                                                                                                                                                                                                            |
| reversals            | reversals with no answer, read back per transfer                                                                                                                                                                                                                       |

Whatever a step cannot settle is an entry on `GET /admin/payments/attention` (BC-40), with the
order it belongs to (BC-41) and staff words for what to do.

---

## 4. Rate-limit model

Two layers, each keyed on something the client cannot choose freely.

| Layer                                | Key                                                                                                                                                                                                    | Limit (default)                                                                                                                                                                                                                                                                                                    | Where                                                                                  |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| **Edge** (nginx `limit_req`)         | `$binary_remote_addr`                                                                                                                                                                                  | `api` 20 r/s burst 40; `auth` (`/api/v1/auth/`, `/admin/auth/`) 30 r/m burst 10                                                                                                                                                                                                                                    | **TARGET P7** (`infra/nginx/`), storefront 14                                          |
| **Global API** (`apiRateLimiter`)    | client IP (`req.ip` behind `TRUST_PROXY=loopback`; IPv6 masked to /64)                                                                                                                                 | `RATE_LIMIT_MAX` 120 / `RATE_LIMIT_WINDOW_MS` 60 s                                                                                                                                                                                                                                                                 | every `/api` request                                                                   |
| **Trusted SSR**                      | skips the global limiter only when `INTERNAL_SSR_TOKEN` is set, `x-cw-internal` equals it (`timingSafeEqual`) **and** the socket peer is loopback                                                      | —                                                                                                                                                                                                                                                                                                                  | BC-5, Phase 2; never skips a named limiter                                             |
| **Credential limiters** (named)      | IP(/64) + the **canonical identifier** read after validation (trimmed, lower-cased email; normalised phone), hashed; OTP verify also has an identifier-only bucket (password sign-in no longer: A-020) | `AUTH_RATE_LIMIT_MAX` 10 / `AUTH_RATE_LIMIT_WINDOW_MS` 60 s                                                                                                                                                                                                                                                        | register, login, OTP, refresh, forgot, reset, verify, change-password (A-019, Phase 2) |
| **Shopping limiters** (named)        | the **principal**: customer id, else the verified `cw_cart` session id, else the IP                                                                                                                    | as above                                                                                                                                                                                                                                                                                                           | `cart-write`, `product-view` (BC-5)                                                    |
| **Public forms and lookups** (named) | IP(/64)                                                                                                                                                                                                | as above                                                                                                                                                                                                                                                                                                           | enquiry, coupon checks, pincode lookup, order and AWB tracking (BC-32)                 |
| **Business caps** (MySQL)            | destination / account                                                                                                                                                                                  | OTP: 1 code per 45 s per destination; 5 an hour per destination from one client, 30 per client, 20 per destination from everyone, claimed under `OtpSendGuard` row locks (S3); 10 guesses an hour. Sign-in: per account and client, a cooldown of 1, 2, 4 … 15 min after each 5 failures, never a lock (A-020, D5) | `otp.service`, auth services (A-020, lead decision D5)                                 |

All counters live in Redis in production (`{prefix}rl:{limiter}:{key}`, atomic INCR + PEXPIRE, TTL =
the window), so the four workers share one budget; if Redis fails they count per process and log it
(§42). Key cardinality is bounded by the global limit × the window, and every key expires with its
window. The production values and their reasoning are in `docs/handoff/STOREFRONT.md` and §5.

---

## 5. Capacity budget — 16 GB RAM, 200 GB disk, 4 vCPU (LEAD INPUT)

### Memory: ≈ 14.0 GB planned, ≈ 2 GB free for spikes

| Process               | Instances | Budget              | Basis                                                                                                                                                                                             |
| --------------------- | --------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OS, nginx, page cache | —         | 2.5 GB              | the page cache serves hot `/media` files                                                                                                                                                          |
| MySQL 8               | 1         | 5.0 GB              | `innodb_buffer_pool_size=4G` (TARGET) + ≈ 1 GB for 120 connections' buffers; the seeded demo database serialises to 2.6 MB of SQL (measured: the test template), so years of data fit in the pool |
| Redis 7               | 1         | 1.0 GB              | `maxmemory 768mb` + ≈ 25 % allocator overhead; busiest-hour working set derived below ≈ 200 MB                                                                                                    |
| API                   | 4         | 4 × 512 MB = 2.0 GB | `max_memory_restart: 512M`; measured 353 – 409 MB RSS per worker with the heap flag (PROJECT_CONTEXT §46)                                                                                         |
| clearwood-worker      | 1         | 0.5 GB              | TARGET P3, same flags as an API worker                                                                                                                                                            |
| Storefront            | 1         | 1.5 GB              | configured cap 768 MB today; the budget leaves room for its in-memory caches (D64)                                                                                                                |
| Deploy headroom       | —         | 1.5 GB              | `pm2 reload` overlaps one new worker with the old ones; a `next build` on the box takes 1 – 2 GB, so build outside busy hours or in CI                                                            |

**Redis working set (derived, busiest hour):** per-customer PDP answers 10/s × 120 s × ≈ 40 KB ≈
48 MB; view de-duplication keys 100/s × 1,800 s × ≈ 150 B ≈ 27 MB; grids, landings, CMS and
configuration (a few hundred keys per audience) ≤ 50 MB; rate-limit counters (1,000 active
clients × 3 limiters × ≈ 100 B) < 1 MB. Total well under 200 MB: 768 MB is ≥ 3× headroom. Local
measurement: the local stack's Redis peaked at 3.8 MB across the storefront e2e runs.

**A deploy starts a fresh set of entries (A-180).** Every cache key ends with the release that wrote
it (`@<version>+<commit>`), so the new release never reads the previous one's answers; those are no
longer read and expire by their TTL - with the default TTLs within 5 minutes (the longest,
`CATALOG_CACHE_TTL_SECONDS` and `CMS_CACHE_TTL_SECONDS`, are 300 s), or as long as a TTL raised
toward the 24 h cap. While they run out the cache can hold two working sets, ≤ 400 MB: still inside
`maxmemory 768mb`. Invalidations, the epoch, the rate-limit counters and the view windows carry no
release.

**Eviction policy: `noeviction`.** Every key the API writes has a TTL of at most 24 h (cache:
`effectiveTtl`, PROJECT_CONTEXT §42; counters: the window), so memory is reclaimed by expiry, not
eviction. Why not an LRU policy: under `allkeys-lru` (what `infra/README.md` configured before this
phase) or `volatile-lru` (every key has a TTL, so it is the same thing here) Redis evicts rate-limit
counters under memory pressure and the limit **silently** resets; under `noeviction` a full Redis
refuses writes, the cache serves from MySQL and the limiters count per process, and both log it.
`npm run preflight` refuses another policy, and `tests/redis-integration.test.ts` proves every key
family carries a TTL (A-176, Phase 2).

### Database connections (≤ `max_connections=120`, TARGET; MySQL's default is 151)

```
API          4 workers × connection_limit 8   = 32
worker       1 × connection_limit 4            =  4   (TARGET P3)
humans       1 tunnel + 1 migrate + 1 seed     =  3
                                                ----
                                                 39  of 120 — keep workers × connection_limit ≤ 40
```

A placement holds ONE connection for its one transaction (A-083: the split is computed before it
opens): sixteen placements at once against `connection_limit=8` all succeed, queueing for the pool
(up to 10 s) and for the shared variant's row lock (`tests/placement-concurrency.test.ts`).

### CPU: planned for 4 vCPU

At this size CPU, not memory, is the ceiling: 4 API workers, 1 storefront, 1 worker, MySQL and Redis
share the cores. Throughput measured on a 16-core development machine was ≈ 230 rps per API process
at p95 125 ms (PROJECT_CONTEXT §46), not yet on the VPS (Phase 6 measures there).

| vCPU  | API workers × connection_limit       | Storefront                     | Notes                                                       |
| ----- | ------------------------------------ | ------------------------------ | ----------------------------------------------------------- |
| 2     | 2 × 12 (= 24)                        | 1                              | 31 connections in total; expect roughly half the throughput |
| **4** | **4 × 8 (= 32)**                     | **1**                          | the plan                                                    |
| 8     | 4 × 8 (the database saturates first) | 2 once its caches are in Redis | spare cores go to MySQL and the storefront                  |

### Disk: 200 GB — media is the only thing that grows fast

**Measured** (one photo through the real pipeline, `imageProcessor.prepareOriginal` +
`buildRenditions`, quality 82): a detailed 3840 × 2400 JPEG of 5.8 MB is stored as the re-encoded
original **plus 16 renditions** (8 labels × the source format + WebP, `RENDITION_PRESETS` in
`shared/src/constants.ts`): 2.32 MB in total at `MAX_IMAGE_DIMENSION=4000` (original 0.80 MB,
renditions 1.52 MB), **1.95 MB at 2560** (original 0.44 MB). Two smoother 3840 × 2400 photos: 0.89 –
1.01 MB at 4000, 0.77 – 0.87 MB at 2560. The renditions dominate; the largest one shown is DESKTOP,
1920 px, so **production should set `MAX_IMAGE_DIMENSION=2560`** (−16 % per detailed photo, −45 % on
the original; 2560 still covers a 1920 px rendition with zoom headroom). Duplicate source-format
renditions are recorded as A-177 (Phase 6).

| Use                                    | Estimate (derived)                                                                            | Plan                                                                                                                 |
| -------------------------------------- | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| OS, Node, two releases, `node_modules` | ≈ 15 GB (backend `node_modules` measured 466 MB; the storefront build and its modules ≈ 1 GB) | keep the last two releases                                                                                           |
| MySQL data + binary logs               | < 5 GB at launch                                                                              | `binlog_expire_logs_seconds=259200` (3 days)                                                                         |
| Product media (local driver)           | ≈ 8 photos × 1.95 MB ≈ 15.6 MB per product at 2560: 1,000 products ≈ 16 GB, 5,000 ≈ 78 GB     | **move to S3-compatible storage + CDN before media passes 100 GB** (`STORAGE_DRIVER=s3`; its timeouts are A-133, P7) |
| Private documents                      | 2.9 KB per document (measured, local stack) → 100,000 ≈ 0.3 GB                                | backed up with MySQL; never public                                                                                   |
| Backups kept on the box                | 7 daily + 4 weekly compressed dumps + private documents: < 10 GB at launch                    | also copied off the server (TARGET P7)                                                                               |
| Logs                                   | `pm2-logrotate` 10 MB × 10 per app (6 processes) ≈ 0.6 GB + nginx ≈ 1 GB                      | ≤ 2 GB                                                                                                               |
| Alert                                  | disk > 80 %                                                                                   | TARGET P7                                                                                                            |

---

## 6. Service levels

| Route class                                 | p95 server time                               | Measured today (local, MySQL 8 in WSL; not the VPS)                    |
| ------------------------------------------- | --------------------------------------------- | ---------------------------------------------------------------------- |
| Cached public GET (home, listing, PDP, CMS) | ≤ 50 ms                                       | 10 ms warm grid at 50,000 products (PROJECT_CONTEXT §45)               |
| Uncached listing, PDP, search               | ≤ 150 ms                                      | grid p1 118 ms at 3,600 products, 533 ms at 50,000 (§45): inside at 5× |
| Cart and quote                              | ≤ 200 ms                                      | query budgets: cart 27, quote 13 statements (`perf/queryBudgets.ts`)   |
| Checkout place                              | ≤ 800 ms                                      | not yet measured                                                       |
| Admin list                                  | ≤ 300 ms                                      | not yet measured; unindexed sort keys are A-109 (P6)                   |
| Errors                                      | < 0.5 % of requests (validation 4xx excluded) | —                                                                      |

Error budget: 0.5 % of requests per 30 days. **Phase 6** measures each class on the VPS with the
production limits (load test at 1,000 products and at 5×, EXPLAIN of every hot statement) and may
adjust a target only with a measurement. **Phase 7** exports the request histogram per route class
(A-126), alerts on p95 and on the error budget burn, and wires `/ready` to mean ready (A-127).

---

## 7. Failure modes

| Failure                     | Behaviour today                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Target                                                                                                                                                                                                     |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Redis down or slow          | reads from MySQL; limits per process; `/ready` 200 `degraded`; 500 ms command timeout (§42)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | a circuit breaker for a slow Redis (A-130, P6)                                                                                                                                                             |
| Redis full                  | (with `noeviction`) writes refused and logged; same as down for writes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | alert at 80 % `used_memory` (P7)                                                                                                                                                                           |
| MySQL down / pool exhausted | `/ready` 503; requests answer 503 `SERVICE_UNAVAILABLE` with `Retry-After`, logged at error: P1001, P1002, P1008, P1017, P2024 (pool wait), P2028 (transaction timeout), a client that cannot start, an engine panic, and MySQL's connection errors in raw queries (A-053, Phases 4–5); a raw-query deadlock is 409 `WRITE_CONFLICT`; a missing table or column is 500                                                                                                                                                                                                                                                                                | `/ready` with a deadline (A-127, P7)                                                                                                                                                                       |
| Provider timeout            | Razorpay 15 s per attempt and at most `PAYMENT_PROVIDER_BUDGET_MS` (20 s) per call, attempts and back-off included, within the request's deadline (A-132); a POST is retried only when it never connected, anything else is read back (A-011); the webhook route never calls Razorpay, the worker does (A-033); Shiprocket 20 s × 2 within the request's deadline; revalidation 3 s, fire and forget (the batched send outside any deadline)                                                                                                                                                                                                          | Shiprocket's calls idempotent and bounded the same way (Phase 10); slow work in the worker: done for the reindex, an import's commit and evaluate-all (A-132), cart clean-up (E3) and popularity (F7) next |
| A request past its deadline | every request runs under `REQUEST_DEADLINE_MS` (25 s; `requestDeadline` after `requestId`); its signal aborts at the deadline or when the client goes away. Outbound calls take it from the request's scope (`currentDeadline()`): Razorpay and the mock, Shiprocket, an awaited revalidation. A call cut short is the driver's timeout (UNKNOWN if a write was sent, read back, A-011; RETRYABLE if nothing was sent): 502 `PAYMENT_PROVIDER_UNAVAILABLE`, never 500 or 400. The deadline never answers the request and never cuts database work; it logs `request passed its deadline`. Long admin work is an admin job (A-132, D12)                | S3 calls on the deadline (A-190); the admin's reconcile as a job (A-191)                                                                                                                                   |
| Webhook not processed       | stored first, answered after; not stored is a 503 so Razorpay delivers again; FAILED retried after 1, 4, 16, 64 … min up to `WEBHOOK_MAX_ATTEMPTS`, then kept FAILED and put on the attention queue (WEBHOOK_FAILED); a dead processor's event taken over after its 5-minute lease (A-033)                                                                                                                                                                                                                                                                                                                                                            | an alert when the queue is not empty (P7)                                                                                                                                                                  |
| Worker crash                | every job's lease expires (its lease column in the job table) and the restarted worker takes it; a run cut short is safe (every step predicated); an admin job is queued again after its 60 s lease, FAILED `JOB_WORKER_LOST` after 3 attempts (A-132); an outbox row a dead deliverer held is claimable again once its lease (`OUTBOX_LEASE_SECONDS`, 120 s) expires (A-129); an import, reindex, upload or notification a crash left in progress for `REAPER_STALE_MINUTES` (30) is settled FAILED with words saying what to do, and a stale job lease is freed, by `stuck-job-reaper` (A-114), which leaves alone work a live job-form lease holds | an alert when a job has not run for three of its intervals (P7)                                                                                                                                            |
| Worker down, API up         | the shop keeps selling: the API answers, confirms the payments it verifies, runs a confirmed order's follow-up at once (`runFollowUpNow`) and delivers its own outbox rows after each response. What only the worker does waits in MySQL until it returns, and nothing is lost: worker-only outbox rows (catalogue-wide re-pricing, category moves, large re-indexes) and every retry, stored webhooks, reconciliation, refund verification, checkout-session expiry, admin jobs                                                                                                                                                                      | an alert when a job has not run for three of its intervals (P7)                                                                                                                                            |
| A background update fails   | an outbox row is retried after a doubling back-off with equal jitter, from 15 s up to 30 min; after `OUTBOX_MAX_ATTEMPTS` (8) it is DEAD: logged at error and listed under `outbox` on `GET /api/v1/admin/payments/attention` (`OUTBOX_DEAD`). Until the record is written again, its search document, cache, storefront page or count may be stale; there is no retry route (A-129)                                                                                                                                                                                                                                                                  | an alert on a DEAD row (P7)                                                                                                                                                                                |
| Deploy / restart            | `pm2 reload`; HTTP drained, but events, revalidation tags and the lease are not (A-124)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | full drain; `kill_timeout` > the app's own 10 s deadline (A-124, P7)                                                                                                                                       |
| Disk full                   | uploads fail; MySQL stops writing (→ 400/503)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | alert at 80 %; log rotation; media to S3 (P7)                                                                                                                                                              |
| Backup / restore            | none on the box                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | nightly `mysqldump --single-transaction` + the private-documents folder, copied off the box, one restore drill before go-live (P7)                                                                         |

---

## 8. Security boundaries

- **A new password ends the other sessions in its own write (A-223).** A change, a reset, an
  invitation's first password and an admin's set password revoke the account's other sessions in
  the password write's transaction: both commit, or neither.
- **Sign-in throttling (A-020, lead decision D5).** A failure never ends or refuses a session; only a staff block, a password change or logout-all do. Password and code checks are throttled per account and client (IPv4 address or IPv6 /64), the decision and the count one predicated UPDATE; no account-wide lock (failures from more than `LOGIN_ALARM_CLIENTS` clients in an hour raise an audit row, an error log and an attention entry instead); a cooldown from level 3 up is audited. A SUPER_ADMIN clears an account's throttles in the admin, an operator with `npm run auth:clear-lock` on the server. Identifiers are normalised once, so no spelling tells whether an account exists.
- **Two realms.** Storefront and admin have separate cookies (`cw_cus_*` / admin cookies),
  JWT secrets and audiences, CSRF tokens (double submit, constant-time compare) and rate-limit
  buckets. CORS is an allowlist per realm (never `*`, A-021): the admin routes answer only the
  admin's origins and refuse the storefront's with 403, preflights included; the admin's CSRF
  cookie is host-only; boot refuses a contradiction (an origin in both realms, a `CORS_ORIGINS`
  entry no realm lists) and `check:production` refuses local, `http:` and `*` origins.
- **Edge.** Only nginx is public; the API, MySQL, Redis and the storefront bind loopback. nginx
  strips `X-CW-Internal`; the API skips its global limiter only for that header **and** a loopback
  socket (BC-5); `TRUST_PROXY=loopback` makes `req.ip` the client nginx saw.
- **Secrets** live in `backend/.env` only (`chmod 600`), are never logged, and production refuses
  to boot on a placeholder (`npm run check:production`, PROJECT_CONTEXT §41); the optional
  `INTERNAL_SSR_TOKEN` is checked the same way when set.
- **Audit.** Every admin write records an `AuditLog` row with actor, IP and request id; 22 do not
  yet (A-128, P7). Customer account closure and blocking are audited (Phase 2). An admin money
  action that calls Razorpay (refund execution, transfer and reversal retries) records its row
  whatever the outcome, a failure with its status and code (A-188, Phase 3).
- **Private documents** (invoices, credit notes) are written to a private root and served only
  through authenticated, owner-checked routes (A-009, Phase 1).
- **Development-only surfaces** (`/api/v1/dev/outbox`) mount only when `NODE_ENV` is not
  production **and** `DEV_OUTBOX_ENABLED=true`; `check:production` fails if it is on (BC-28). The
  same holds for the echoed one-time code (`OTP_DEV_CODE_ENABLED`) and the jobs in the API
  (`JOBS_IN_PROCESS`). `NODE_ENV` itself has no default (A-022): a process started without it
  refuses to boot, `check:production` refuses anything but `production`, and every process logs
  its environment at boot, as a warning when it is not production. Production also refuses CSRF
  switched off (`CSRF_ENABLED` other than `true`) and the demo seed (`SEED_DEMO=true`), at boot and
  in `check:production` (A-068 part, Phases 4–5).

---

## 9. Data lifecycle

Every table has an entry in the retention register (`backend/src/db/retentionRegister.ts`): its
class, its retention and what enforces it; `tests/retention-register.test.ts` fails on a model
without one (A-114, Phases 4–5). The leased `retention-purge` job (hourly) deletes what is past its
retention, table by table in bounded batches, and `stuck-job-reaper` (every 5 minutes) settles work
a crash left in progress (the job table, §1). Every window below is an env value with this default
(`RETENTION_*`, `REAPER_STALE_MINUTES`; `backend/.env.example`).

| Table(s)                                                                                           | Class         | Retention                                                                                                                                                                                                                                 | Enforced by                                |
| -------------------------------------------------------------------------------------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| `IdempotencyKey`                                                                                   | operational   | `IDEMPOTENCY_TTL_HOURS` (24 h) after creation                                                                                                                                                                                             | `retention-purge`                          |
| `RefreshToken`                                                                                     | operational   | `RETENTION_TOKEN_DAYS` (30) after expiry; a live session keeps its sign-in row                                                                                                                                                            | `retention-purge`                          |
| `OtpChallenge`, `VerificationToken`                                                                | operational   | `RETENTION_TOKEN_DAYS` (30) after expiry                                                                                                                                                                                                  | `retention-purge`                          |
| `LoginAttempt`                                                                                     | operational   | `RETENTION_LOGIN_ATTEMPT_DAYS` (90)                                                                                                                                                                                                       | `retention-purge`                          |
| `SignInThrottle`                                                                                   | operational   | deleted once idle `LOGIN_THROTTLE_DECAY_HOURS` (24; or `LOGIN_ALARM_WINDOW_MINUTES` if longer) with no cooldown running; a success, a new password or a clear deletes at once                                                             | `retention-purge`                          |
| `OtpSendGuard`                                                                                     | operational   | a day after a send last locked it (`OTP_SEND_GUARD_KEEP_MS`)                                                                                                                                                                              | `retention-purge`                          |
| `SearchQueryLog`, `ContentView`, `CartEvent`                                                       | operational   | `RETENTION_ANALYTICS_DAYS` (180); `ContentView` after its IST day (aggregates kept in `ProductStat`)                                                                                                                                      | `retention-purge`                          |
| `WebhookEvent`, `ProviderOperation`                                                                | operational   | `RETENTION_PROVIDER_LOG_DAYS` (365, at least 30: provider disputes)                                                                                                                                                                       | `retention-purge`                          |
| `NotificationLog`                                                                                  | operational   | `RETENTION_NOTIFICATION_LOG_DAYS` (365); one a crash left QUEUED is set FAILED, outcome unknown, after `REAPER_STALE_MINUTES` (30)                                                                                                        | `retention-purge`, `stuck-job-reaper`      |
| `CheckoutSession`                                                                                  | operational   | `RETENTION_CHECKOUT_SESSION_DAYS` (30) after expiry                                                                                                                                                                                       | `retention-purge`                          |
| `CodGuard`                                                                                         | operational   | `RETENTION_COD_GUARD_DAYS` (30) after the one-day cap window since its last use                                                                                                                                                           | `retention-purge`                          |
| `ImportJob`, `SearchIndexJob`                                                                      | operational   | `RETENTION_FINISHED_JOB_DAYS` (90) after they finish; one a crash left running is failed after 30 minutes                                                                                                                                 | `retention-purge`, `stuck-job-reaper`      |
| `AdminJob`                                                                                         | operational   | `RETENTION_FINISHED_JOB_DAYS` (90) after `finishedAt`, never while QUEUED or RUNNING (A-132)                                                                                                                                              | `retention-purge`, `admin-jobs`            |
| `OutboxEvent`                                                                                      | operational   | DONE `RETENTION_OUTBOX_DONE_DAYS` (7) after delivery; DEAD `RETENTION_OUTBOX_DEAD_DAYS` (90) after it died, on the attention queue until then; PENDING never (A-129)                                                                      | `retention-purge`, `outbox-drain`          |
| Kept import files (private `imports/<id>.csv`)                                                     | stored file   | `RETENTION_IMPORT_FILE_DAYS` (7) after the dry run that kept it; at once when its import is COMPLETED or FAILED; never while a commit job holds it (A-132)                                                                                | `retention-purge`                          |
| `Wishlist`, `WishlistItem`                                                                         | customer      | a customer's: until they delete it, and at account closure; a guest's (deleted, shared or neither): `CART_GUEST_TTL_DAYS` (30) and a day after its guest session last stored anything; reading a shared list by its link does not keep it | account closure (BC-29), `retention-purge` |
| `RecentlyViewed`                                                                                   | customer      | the newest `RECENTLY_VIEWED_MAX` (24) per shopper; a customer's at account closure; a guest's on the same guest window                                                                                                                    | account closure, `retention-purge`         |
| `Cart`, `CartItem`                                                                                 | customer      | guest 30 days (`CART_GUEST_TTL_DAYS`), customer 180 days after last use (TARGET: cart clean-up as a leased job, A-051, A-116, Part E)                                                                                                     | the cart clean-up (E3)                     |
| `Customer`, `Address`                                                                              | customer      | until account closure: anonymised (BC-29, below)                                                                                                                                                                                          | account closure                            |
| `Enquiry`                                                                                          | customer      | TARGET (A-179, lead decision D8): anonymised 24 months after its last change once closed, and at account closure                                                                                                                          | (D6)                                       |
| `Media`                                                                                            | configuration | kept; an upload a crash left PROCESSING is failed after `REAPER_STALE_MINUTES` (30)                                                                                                                                                       | `stuck-job-reaper`                         |
| `MaintenanceTask`                                                                                  | configuration | kept (one row per job); a lease a dead runner left is freed by the reaper                                                                                                                                                                 | `stuck-job-reaper`                         |
| `SearchDocument`, `ProductStat`, `ProductListingIndex`, `ProductListingAttribute`                  | derived       | rebuilt from their sources                                                                                                                                                                                                                | the indexers and reconcilers               |
| `AuditLog`                                                                                         | statutory     | 8 years (it records changes to money and statutory records); never purged by the job                                                                                                                                                      | —                                          |
| `Order*`, `Payment`, `Refund*`, `Shipment*`, `Return*`, `OrderDocument`, the ledgers and sequences | statutory     | at least 72 months after the due date of the annual GST return for the year (CGST Act s.36), so in practice 8 years; never hard-deleted                                                                                                   | —                                          |
| everything else (catalogue, content, settings, roles)                                              | configuration | kept until an admin deletes it                                                                                                                                                                                                            | —                                          |

**Customer erasure versus statutory records (BC-29, lead decision 2026-12-06).** A customer who
closes their account is **anonymised, never deleted**: their personal data (name, email, phone,
password, addresses, wishlists, carts, recently viewed, sessions) is erased or replaced in one
transaction, the email and phone become free for a new account, and an audit row records it. Orders,
order addresses and tax documents are statutory records and stay as they are: the DPDP Act 2023
lets a data fiduciary keep personal data where retention is required by law (s.8(7)), and the GST
law requires those records.

---

## 10. Design rules, the findings that enforce them, and when

| Design rule                                                                                                                                                                            | AUDIT / BC ids                                                 | Phase   |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | ------- |
| Personalised answers are never shared-cached                                                                                                                                           | A-102, BC-7                                                    | 2       |
| Only real pages in the sitemap; no cache entry for a page that does not exist                                                                                                          | A-103, BC-6                                                    | 2       |
| Counts precomputed, never per request                                                                                                                                                  | A-104, BC-12                                                   | 2       |
| SSR is trusted only with the token on a loopback socket                                                                                                                                | A-058, BC-5                                                    | 2       |
| Limiter keys are canonical, hashed, IPv6 /64; every credential path limited                                                                                                            | A-019, BC-32                                                   | 2       |
| Every Redis key expires; counters are never evicted                                                                                                                                    | A-176                                                          | 2       |
| A deploy never serves the previous release's cached answers                                                                                                                            | A-180                                                          | 3       |
| One rule decides cancellability, and a cancel returns its stock                                                                                                                        | BC-9, A-039, AG-2                                              | 2       |
| Contracts additive, written down, one register                                                                                                                                         | A-155, A-157, BC_REGISTER                                      | 2, 8    |
| One writer per invariant, proven by parallel tests                                                                                                                                     | §37, A-092, A-164                                              | 1 – 5   |
| No timers in web workers; every job leased in `clearwood-worker`                                                                                                                       | A-028, A-114, A-124                                            | 3, 5, 7 |
| Provider calls idempotent, bounded, outside transactions                                                                                                                               | A-011 – A-015, A-018, A-045, A-132                             | 3, 4, 5 |
| Money moves forward only, exactly once, and every failure reaches a person                                                                                                             | A-013, A-014, A-016, A-018, A-029 – A-034, A-040, A-163, BC-40 | 3       |
| Tax per head (CGST, SGST, IGST), half-up; every document adds up                                                                                                                       | A-036, A-075, A-076                                            | 3       |
| MySQL down is 503, not 400                                                                                                                                                             | A-053                                                          | 5       |
| A date a person reads is IST, from one module and one clock; ranges are half-open                                                                                                      | A-035, A-082 (S4)                                              | 4–5     |
| Production is a choice, never a default; development switches refused there                                                                                                            | A-022 (S6)                                                     | 4–5     |
| A value a request carries fits its column, or is refused naming its field                                                                                                              | A-023, A-053 (S5)                                              | 4–5     |
| Runtime dependencies at or above the release that closed each reachable advisory; the Node floor is theirs                                                                             | A-024                                                          | 4–5, 7  |
| Work after a write is a row in its transaction, delivered at least once and idempotent by key                                                                                          | A-129 (S2, D4)                                                 | 4–5     |
| No request runs unbounded work; outbound calls carry the request's deadline                                                                                                            | A-132 (S7, D12)                                                | 4–5     |
| Realms isolated at the origin layer                                                                                                                                                    | A-021                                                          | 5       |
| Retention per table; erasure anonymises, statutory records stay                                                                                                                        | A-114, BC-29                                                   | 5, 2    |
| Every hot statement indexed and budgeted; 5× catalogue headroom                                                                                                                        | A-107 – A-113, A-117 – A-120, A-122                            | 6       |
| A slow Redis cannot slow the API                                                                                                                                                       | A-130, A-131                                                   | 6       |
| Observable: traceId everywhere, metrics, honest `/ready`, alerts                                                                                                                       | A-125, A-126, A-127                                            | 7       |
| nginx pack: TLS, `limit_req`, header strip, body limits, timeouts                                                                                                                      | A-058, A-068, BC-5                                             | 7       |
| Backups of MySQL and private documents with a restore drill                                                                                                                            | A-009, §7                                                      | 7       |
| OpenAPI complete; handoffs final                                                                                                                                                       | A-154 – A-157                                                  | 8       |
| An admin answer is its shared DTO, mapped in its module's service: no raw row leaves the module; a strict Zod twin in `shared/src/schemas` and a test that parses every route's answer | A-151, BC-65, BC-66                                            | 4–5     |

## 11. The fulfilment model (Phases 4–5, Part B)

An order owns forward parcels (to the customer) and reverse parcels (returns). Each parcel moves through one table. The order's status is derived from its live forward parcels. Once a return is under way, the order is its returns' to move.

**A parcel's life** (`SHIPMENT_TRANSITIONS`)

```
 ours to decide ──────────────────────────────────────┐ the courier holds the goods ─────────────────────────────
 DRAFT ─► READY ─► AWB_ASSIGNED† ─► PICKUP_SCHEDULED† ─► PICKED_UP ─► IN_TRANSIT ─► OUT_FOR_DELIVERY ─► DELIVERED ■
   └────────┴─────────┴──────────────────┴─► CANCELLED ■      │            │  ▲            │   ▲
                                                               │            ▼  │            ▼   │ reattempt
                                                               │       UNDELIVERED (NDR) ◄──┘───┘
                                                               │            │
                                                               │            ▼
                                                               │       RTO_INITIATED ─► RTO_DELIVERED ■
                                                               └─► LOST ■   (from any in-flight status)
 ‡ CANCELLATION_REQUESTED: from AWB_ASSIGNED, PICKUP_SCHEDULED and every in-flight status, OUT_FOR_DELIVERY
   and UNDELIVERED included (A-087); it ends CANCELLED, or the courier goes on (IN_TRANSIT, DELIVERED,
   RTO_INITIATED).
 † set only by its own route (ASSIGN_AWB, SCHEDULE_PICKUP; A-041): the status route answers 422
   STATUS_REQUIRES_ACTION, and `toStatuses` never lists them.
 ■ final. VOID = CANCELLED, RTO_DELIVERED, LOST: the parcel no longer counts against the order (A-043).
```

**The order follows its live forward parcels** (`deriveOrderStatus`, checked top to bottom)

```
 live forward parcels (not void)                        order
 all DELIVERED and nothing left to ship            ─►  DELIVERED
 any OUT_FOR_DELIVERY                              ─►  OUT_FOR_DELIVERY
 any with the courier or delivered, or any LOST    ─►  SHIPPED          (lost goods are never put back on sale)
 any READY / AWB_ASSIGNED / PICKUP_SCHEDULED       ─►  READY_TO_SHIP
 none of these (all void, none lost)               ─►  PROCESSING       (ship again, or staff cancel; A-043)
 no forward parcel yet                             ─►  unchanged
```

Rules for this derivation:

- The derived status is applied only along the order table.
- The backward edges (PARCEL_ONLY_EDGES) are taken only by the parcel sync, never by the status route.
- RETURN_REQUESTED and RETURNED are never moved by parcels (A-084); fulfilment still follows the parcels.

**One move, one transaction** (`shipmentService.move`)

```
 caller: status route │ AWB │ pickup │ cancel │ courier update │ NDR RETURN │ one-dialog booking
   │  assertTransition(from, to), or the same status carrying data (a docket, a pickup day)
   ▼
 ┌─ one transaction ──────────────────────────────────────────────────────────────────────────┐
 │ 1 lock the Order row (FOR UPDATE, always first: A-007)                                     │
 │ 2 the move's guard (e.g. the docket is free: provider row lock + locking read)             │
 │ 3 Shipment compare-and-set: status = from [+ expect]; shippedAt / deliveredAt /            │
 │   cancelledAt = occurredAt ?? now (A-090)                         0 rows ─► nothing written │
 │ 4 its timeline entry                                                                       │
 │ 5 NDR: UNDELIVERED opens one (or counts the attempt); a final status settles them         │
 │ 6 a voided forward parcel: units live refunds paid back → withdrawnQty (A-043)             │
 │ 7 its audit row (Shipment; WARNING for CANCELLATION_REQUESTED, CANCELLED, LOST)           │
 │ 8 COD plan; followParcelsIn: fulfilled quantities, fulfilment status, the derived order    │
 │   status (orderStateMachine.moveIn: compare-and-set + history + audit), the customer's     │
 │   messages as outbox rows                                                                  │
 └────────────────────────────────────────────────────────────────────────────────────────────┘
 lost race: staff get 409 SHIPMENT_CHANGED or AWB_ALREADY_ASSIGNED, or the parcel itself when it
            already holds what the move wanted; a courier update reads the parcel again and moves
            it only while still legal
 after commit: the request's outbox fast path sends the messages (otherwise outbox-drain)
```

**A failed delivery (NDR)**

```
 parcel ─► UNDELIVERED   (one NDR per parcel, OPEN; each failed attempt counted)
 staff: POST /admin/ndr/{id}/action
   NDR already RESOLVED / CLOSED ─────────────────────────────────────► 409 NDR_ALREADY_RESOLVED
   parcel not UNDELIVERED ────────────────────────────────────────────► 422 NDR_NOT_ACTIONABLE
   one transaction: lock Order ─► parcel still UNDELIVERED? ─ no ─────► 422, nothing written
                                  NDR compare-and-set (OPEN|ACTION_REQUESTED|RTO) ─ 0 rows ─► 422
                                  RETURN: parcel ─► RTO_INITIATED (same transaction)
   after commit: ask the courier (a failure is logged; the decision stands)
 the parcel's final move: every waiting NDR ─► RESOLVED (delivered) or CLOSED (back, cancelled, lost),
                          each by compare-and-set with an audit row (settleIn)
 npm run ndr:settle [-- --apply]: the same settleIn, for NDRs left waiting before A-088
```

**The customer's order messages** (`notification.order`, each written in the transaction of its change)

| Message          | When                                                                                                                                       | Dedupe key                                  |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------- |
| ORDER_PLACED     | an online order is placed (a COD order gets ORDER_CONFIRMED_COD, A-183)                                                                    | `notify:ORDER_PLACED:<orderId>`             |
| PAYMENT_FAILED   | an unpaid order closes as failed (the compare-and-set winner)                                                                              | `notify:PAYMENT_FAILED:<orderId>:<version>` |
| ORDER_SHIPPED    | a forward parcel is PICKED_UP while no other live one is dispatched, and the order is SHIPPED (first parcel, or re-sent after RTO or LOST) | `notify:ORDER_SHIPPED:<shipmentEventId>`    |
| OUT_FOR_DELIVERY | a forward parcel goes OUT_FOR_DELIVERY while no other is, and the order is OUT_FOR_DELIVERY (every attempt)                                | `notify:OUT_FOR_DELIVERY:<shipmentEventId>` |
| ORDER_DELIVERED  | the order moves to DELIVERED                                                                                                               | `notify:ORDER_DELIVERED:<orderId>`          |
| ORDER_CANCELLED  | the order is cancelled                                                                                                                     | `notify:ORDER_CANCELLED:<orderId>`          |

A message names the moved parcel, or else the latest live forward parcel with an AWB; never a void one. ORDER_CONFIRMED* stays with the order's follow-up (D4), and INVOICE_ISSUED stays with C4.

**Dockets typed by people (B4, B7).** A docket is stored trimmed and upper-cased since B4 (`awbNumberSchema`). Every lookup of one somebody types (public tracking, the admin queue) looks for the stored spelling and the spelling as typed (`awbSpellings`: a docket stored before B4 kept its case, and the column compares bytes); of several parcels, the newest answers. One courier never carries a docket twice (409 `AWB_TAKEN`, until A-117's key).

**The demo courier never runs in production (A-089, S6).** Production refuses `SHIPPING_DRIVER=mock` at boot and in `npm run check:production`, seeds the MOCK courier switched off, and refuses it wherever a courier is resolved (422 `SHIPPING_PROVIDER_DISABLED`).

**The return window (A-185 with A-090).** `fulfilment.return_window_days`, the admin's setting (`RETURN_WINDOW_DAYS` only seeds it), counted in whole IST days from the day the goods were delivered.

**A return's life** (staff-operated, PROJECT_CONTEXT §22; staff raise it: `POST /admin/orders/{orderNumber}/returns`)

```
 REQUESTED ─► APPROVED ─► [PICKUP_SCHEDULED ─► IN_TRANSIT ─►] RECEIVED ─► INSPECTED ─► COMPLETING ─► COMPLETED ■
 REQUESTED ─► REJECTED ■;   INSPECTED ─► REJECTED ■;   REQUESTED … IN_TRANSIT ─► CANCELLED ■ (staff: CANCEL)
 pickupBy / pickupAt (who collects, when) editable REQUESTED … INSPECTED (UPDATE_PICKUP)
 order (followReturnsIn: derived from all its returns, in the step's transaction)
   any return open                              ─► RETURN_REQUESTED  (from DELIVERED, RETURNED, PARTIALLY_REFUNDED)
   none open, one or more COMPLETED             ─► RETURNED
   none open, none completed                    ─► DELIVERED         (from RETURN_REQUESTED)
 order timeline entry: "{returnNumber} {what the step did}"; shown to the shopper only for
   raised ─► RETURN_REQUESTED and completed ─► RETURNED
 what can come back (returnableUnits): units in DELIVERED forward parcels (or every owed unit of an
   order delivered by hand), less what returns hold, less delivered units another refund paid back
 what a refund by hand may take: what the order still owes back, less what open returns hold
   (returnHoldings: asked, then approved, then arrived; A-219)
```

**A return step.** Under the Order row lock, taken first: the return's compare-and-set, its audit row (CREATE for a raise; WARNING for a late raise, REJECTED and CANCELLED) and the order's derived move with its history and audit rows, in one transaction (S1). Completion: the claim (→ COMPLETING) commits alone; the restock line by line and the refund (reference `{returnNumber}/REFUND`) follow, each idempotent; the final COMPLETING → COMPLETED and the order's move commit together. A refund that cannot be what was approved is re-priced, never refused: its note says why and the completion's audit row is a WARNING (A-186).
