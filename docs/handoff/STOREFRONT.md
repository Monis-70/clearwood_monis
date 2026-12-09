# Handoff to the storefront (`frontend_clearwood`)

A living document (AUDIT A-157): the backend keeps it current with every contract change, and
Phase 8 finalises it. Each ask has one id in [`docs/BC_REGISTER.md`](../BC_REGISTER.md); each
contract change is a row in [`docs/CONTRACT_CHANGES.md`](../CONTRACT_CHANGES.md), and section 3
repeats the storefront's part of every row since the pin, word for word.

<!-- pinned-through: 3a33ffd -->

## 1. Where the storefront is pinned

| Storefront branch                 | Backend commit in `contracts/manifest.json`                                | Holds                                                                       |
| --------------------------------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `origin/main` (pushed, `41332c3`) | `07d3c2e` (Phases 0 to 3 and Phases 4–5 Part A; your 13B)                  | every CONTRACT_CHANGES row up to `3a33ffd`, the newest that `07d3c2e` holds |
| —                                 | backend `main` after `07d3c2e` (Phases 4–5 Parts B – H, as each is pushed) | the rows in section 3 (after `3a33ffd`); the next re-pin (13C) adopts them  |

When the pushed pin moves, set `pinned-through` (above) to the newest CONTRACT_CHANGES commit the
new pin holds and run `npm run docs:handoff` in `backend/`: section 3 then starts after it.

## 2. Re-pin steps

1. Push (or rebase and push) the storefront's local `main` first, so its `dcd74fa` pin and the
   Phase 0 and 1 adoption (D69, D70) are on `origin/main`.
2. Check the backend: `git -C ..\clearwood-backend-repo fetch`, then
   `git -C ..\clearwood-backend-repo status -sb` answers `## main...origin/main` with nothing
   listed, and `git -C ..\clearwood-backend-repo log -1 --format=%H` is the commit to pin. Pin only
   a commit on the backend's `origin/main` (section 8).
3. `npm run contracts:sync -- --backend ../clearwood-backend-repo`: copies `shared/src` into
   `src/contracts/shared`, regenerates `contracts/route-inventory.json` (public routes only) and
   records the commit in `contracts/manifest.json`. Read the diff it prints.
4. `npm run contracts:check` and `npm run contracts:check -- --against-backend` are green, and so
   is `npm run coverage:check`.
5. Adopt the rows of section 3 the storefront has not adopted yet, one commit per AUDIT or BC id,
   with the words given there.
6. `npm run verify`, then `npm run e2e:real` against the local stack running the pinned backend.
   `e2e-real/checkout.spec.ts` changes with `3fab82c`: a cancelled order's stock now comes back
   (A-039), so assert the return instead of printing that it is not returned.

## 3. Contract changes since the pin

Newest first. "What the storefront does" is the storefront's part of the row's client action in
`docs/CONTRACT_CHANGES.md`, word for word; `Owner:` items are for whoever runs the server. The full
change, with its endpoints and status codes, is in that row.

<!-- contract-changes:start -->

| Date       | Commit    | Contract                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Kind                                               | What the storefront does                                                                                                                                                                                                                                                                                                                                            |
| ---------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-12-09 | `7909378` | `npm run orders:refund-status --workspace backend -- --apply` (Owner command)                                                                                                                                                                                                                                                                                                                                                                                                                                     | behaviour change (fix)                             | Owner: none (a second run, which used to catch the skipped orders, now finds none). none.                                                                                                                                                                                                                                                                           |
| 2026-12-09 | `78a4b72` | The customer's "delivered" message (ORDER_DELIVERED)                                                                                                                                                                                                                                                                                                                                                                                                                                                              | behaviour change (fix, no shape change)            | None. none.                                                                                                                                                                                                                                                                                                                                                         |
| 2026-12-09 | `5cf3f24` | `npm run ndr:settle --workspace backend` (new Owner command); an NDR's History (`GET /api/v1/admin/audit-logs?entity=NdrRecord&entityId={id}`)                                                                                                                                                                                                                                                                                                                                                                    | additive (new command, new audit rows)             | Owner: after deploying, run `npm run ndr:settle --workspace backend` and read the list, then `npm run ndr:settle --workspace backend -- --apply`; run it again while it prints `more: true`; an exit code of 1 names the parcel that failed in `failures` (run again). none.                                                                                        |
| 2026-12-09 | `fe151d7` | The customer's "order placed" (ORDER_PLACED) and "payment failed" (PAYMENT_FAILED) messages                                                                                                                                                                                                                                                                                                                                                                                                                       | behaviour change (no shape change)                 | None. none.                                                                                                                                                                                                                                                                                                                                                         |
| 2026-12-09 | `ae2153d` | The order's `status` while a return is under way (every order read: `GET /api/v1/me/orders/{orderNumber}`, `GET /api/v1/admin/orders` and `/{id}`)                                                                                                                                                                                                                                                                                                                                                                | behaviour change (fix)                             | None. none.                                                                                                                                                                                                                                                                                                                                                         |
| 2026-12-09 | `7adccd7` | The customer's "shipped" (ORDER_SHIPPED) and "out for delivery" (OUT_FOR_DELIVERY) messages                                                                                                                                                                                                                                                                                                                                                                                                                       | behaviour change (no shape change)                 | None (templates and their variables unchanged). none.                                                                                                                                                                                                                                                                                                               |
| 2026-12-09 | `63c8ac3` | `POST /api/v1/admin/ndr/{id}/action`                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | behaviour change (fix)                             | none.                                                                                                                                                                                                                                                                                                                                                               |
| 2026-12-09 | `76dde62` | What is left to ship (`allowedActions` SHIP on `GET /api/v1/admin/orders/{id}`; `POST /api/v1/admin/orders/{orderNumber}/shipments`); the order's `status` once every forward parcel is void                                                                                                                                                                                                                                                                                                                      | behaviour change (fix)                             | none.                                                                                                                                                                                                                                                                                                                                                               |
| 2026-12-09 | `a3f689c` | `POST /api/v1/admin/shipments/{shipmentNumber}/status`, `/awb` and `/pickup`; `allowedActions` on the admin shipment; `SHIPMENT_ACTIONS` (+ `SCHEDULE_PICKUP`)                                                                                                                                                                                                                                                                                                                                                    | additive (new action); behaviour change (refusals) | re-pin `shared`, nothing else.                                                                                                                                                                                                                                                                                                                                      |
| 2026-12-09 | `e6cc301` | The customer's "shipped", "out for delivery", "delivered" and "cancelled" messages (ORDER_SHIPPED, OUT_FOR_DELIVERY, ORDER_DELIVERED, ORDER_CANCELLED)                                                                                                                                                                                                                                                                                                                                                            | behaviour change (no shape change)                 | None. none.                                                                                                                                                                                                                                                                                                                                                         |
| 2026-12-09 | `8e0b91c` | `POST /api/v1/admin/orders/{orderNumber}/shipments` (`shipmentCreateSchema` + `courierName`, `awbNumber`, `trackingUrl`; `shipmentCreateBodySchema`, `awbNumberSchema`, `trackingUrlSchema` new); `POST /api/v1/admin/shipments/{shipmentNumber}/awb` (`manualAwb`); `trackingUrl` on `ShipmentDto` and on the customer's `ShipmentTrackingDto` (`GET /api/v1/me/orders/{orderNumber}/shipments`)                                                                                                                 | additive                                           | re-pin `shared`; on a parcel whose `trackingUrl` is not null show "Track your parcel on {courierName}'s website" linking to it (a new tab, `rel="noopener noreferrer"`); otherwise keep showing the AWB.                                                                                                                                                            |
| 2026-12-09 | `267959a` | `POST /api/v1/admin/shipments/{shipmentNumber}/status` (`occurredAt`); the parcel's `shippedAt`, `deliveredAt`, `cancelledAt`; the return window (`GET /api/v1/me/orders/{orderNumber}/returnable`, `POST /api/v1/me/orders/{orderNumber}/returns`)                                                                                                                                                                                                                                                               | behaviour change                                   | re-pin `shared`; nothing else (the window comes from the API; it now closes at midnight IST).                                                                                                                                                                                                                                                                       |
| 2026-12-09 | `55d03fc` | `POST /api/v1/admin/ndr/{id}/action`; NDR statuses on `GET /api/v1/admin/ndr`                                                                                                                                                                                                                                                                                                                                                                                                                                     | behaviour change (fix)                             | none.                                                                                                                                                                                                                                                                                                                                                               |
| 2026-12-09 | `8cc3cc2` | `POST /api/v1/admin/shipments/{shipmentNumber}/cancel`; `allowedActions` CANCEL on the admin shipment                                                                                                                                                                                                                                                                                                                                                                                                             | behaviour change (newly accepted)                  | none.                                                                                                                                                                                                                                                                                                                                                               |
| 2026-12-09 | `f0fb469` | The order's `status`, `fulfillmentStatus` and the lines' fulfilled quantities after a parcel moves                                                                                                                                                                                                                                                                                                                                                                                                                | behaviour change (fix, no shape change)            | None.                                                                                                                                                                                                                                                                                                                                                               |
| 2026-12-09 | `19ad013` | The order's `status` after a parcel comes back, is lost or is cancelled; what is left to ship; `POST /api/v1/admin/orders/{id}/status` and its `toStatuses`                                                                                                                                                                                                                                                                                                                                                       | behaviour change                                   | an order's `status` can now go back from SHIPPED or OUT_FOR_DELIVERY to PROCESSING; show the status as answered and do not assume it only moves forward. For PROCESSING when the order's shipments include one RTO_DELIVERED show: "Your parcel came back to us. We will send it again and email you when it is on its way."; otherwise the usual PROCESSING words. |
| 2026-12-09 | `c262e9b` | `POST /api/v1/admin/orders/{orderNumber}/shipments`                                                                                                                                                                                                                                                                                                                                                                                                                                                               | behaviour change (a required header)               | none.                                                                                                                                                                                                                                                                                                                                                               |
| 2026-12-09 | `7368b77` | Every admin parcel move (`POST /api/v1/admin/shipments/{shipmentNumber}/status`, `/awb`, `/pickup`, `/cancel`) and return step (`POST /api/v1/admin/returns/{returnNumber}/approve`, `/reject`, `/receive`, `/inspect`, `/complete`); the parcel's timeline                                                                                                                                                                                                                                                       | behaviour change (new refusals)                    | none (staff-only entries are not on the shopper's timeline).                                                                                                                                                                                                                                                                                                        |
| 2026-12-09 | `cee0d24` | `allowedActions` on `GET /api/v1/admin/orders/{id}` (`AdminOrderDetailDto`), on every admin shipment (`ShipmentDto`: the shipment lists and reads and every shipment write's answer) and every admin return (`ReturnRequestDto`: `GET /api/v1/admin/returns`, `/{returnNumber}` and each step's answer); `ORDER_ACTIONS`, `SHIPMENT_ACTIONS`, `RETURN_ACTIONS`, `OrderAllowedAction`, `ShipmentAllowedAction`, `ReturnAllowedAction` (new); the return steps; `POST /api/v1/admin/shipments/{shipmentNumber}/awb` | additive; behaviour change (two refusals)          | re-pin `shared`, nothing else.                                                                                                                                                                                                                                                                                                                                      |
| 2026-12-09 | `594527c` | The order's History: `GET /api/v1/admin/audit-logs?entity=Order&entityId={id}`                                                                                                                                                                                                                                                                                                                                                                                                                                    | additive (new rows)                                | none.                                                                                                                                                                                                                                                                                                                                                               |

<!-- contract-changes:end -->

## 4. Online payment and guest COD (Prompt 13)

Owner decision O1 (2026-12-09): no cash on delivery. Everything about COD below stays as built until
your Prompt 15 makes checkout online-only; nothing new comes for it.

What backend Phase 3 built for Prompt 13. Razorpay stays **off** (`RAZORPAY_ENABLED=false`) until
the owner goes live, so build every online screen against the contract below and test it with the
mock: each answer here is proven against recorded Razorpay fixtures. Words are second person, name a
next step, and never offer a method the session does not.

**Methods (`CheckoutSessionDto.methods[]`).** Always two entries, `RAZORPAY` ("Card, UPI, netbanking
or wallet") and `COD`. Offer one only when `isAvailable`; each carries `feePaise` and the
`grandTotalPaise` that applies when paid that way (A-037: the COD fee is part of delivery and taxed
with it). `RAZORPAY` is unavailable while Razorpay is off (`ONLINE_UNAVAILABLE`) or switched off in
the payment settings (`DISABLED`); `place` refuses the same with 422 `ONLINE_PAYMENT_UNAVAILABLE`.

| `unavailableCode` (method)      | Words                                                                                                                                                             |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ONLINE_UNAVAILABLE` (RAZORPAY) | "Online payment isn't available yet."                                                                                                                             |
| `DISABLED`                      | "This payment method isn't offered right now."                                                                                                                    |
| `PINCODE` (COD)                 | "Cash on delivery isn't available at this pincode."                                                                                                               |
| `LIMIT` (COD)                   | "This order is above our cash-on-delivery limit."                                                                                                                 |
| `OPEN_ORDER_LIMIT` (COD)        | "You already have cash-on-delivery orders on their way. You can pay on delivery again once they arrive." (add "or pay online" only while `RAZORPAY` is available) |
| `CONTACT_UNVERIFIED` (COD)      | "Confirm your mobile number with a code to pay on delivery." and a "Send code" button                                                                             |

**Guest COD: caps and a confirmed number (A-026).** The payment settings cap open (undelivered) COD
orders per phone, per email, per device and per connection a day (seeded 2, 2, 3 and 5), and can ask
a guest to confirm their mobile number first (`payment.cod.guest_verification`: OFF, the default,
or OTP - which the API refuses to switch on in production while the OTP driver is `log`, so check
`GET /api/v1/version` → `drivers.otp` before showing a code screen). The flow, only while COD says
`CONTACT_UNVERIFIED`: `POST /api/v1/checkout/{sessionId}/contact/code` sends a code to the session's
`contactPhone`; `POST …/contact/verify` `{ code }` answers the session with
`contactPhoneVerified: true`. A changed number (PATCH) must be confirmed again.

| Answer                                                   | Words                                                    |
| -------------------------------------------------------- | -------------------------------------------------------- |
| 200 (code)                                               | "We sent a code to your mobile number."                  |
| 422 `CONTACT_PHONE_REQUIRED`                             | "Add your mobile number first."                          |
| 429 `OTP_RESEND_TOO_SOON` (`details.resendAfterSeconds`) | "You can ask for a new code in {n} seconds."             |
| 429 `OTP_RATE_LIMITED`                                   | "Too many codes asked for. Try again in a little while." |
| 400 `OTP_INVALID` (`details.attemptsRemaining`)          | "That code isn't right. {n} tries left."                 |
| 429 `OTP_ATTEMPTS_EXCEEDED`                              | "Too many wrong tries. Ask for a new code."              |
| 409 `CONTACT_CODE_NOT_NEEDED`                            | refresh the session: no code is needed                   |
| 404 `CAPABILITY_OFF`                                     | hide the code screen: codes cannot be sent here          |

**Placing an online order.** `POST /api/v1/checkout/{sessionId}/place` `{ paymentProvider:
"RAZORPAY", customerNote? }` with an `Idempotency-Key`. Open Razorpay Checkout from the answer
(`PlaceOrderResultDto`) only while `requiresPayment` is true: `key: keyId`, `order_id:
providerOrderId`, `amount: amountPaise`, `currency`, `prefill`. Never send or compute an amount
(L1). A place replay answers the same order and the same `providerOrderId` while it can still be
paid - reopen the widget for it; a session whose order failed, expired or was cancelled starts over,
and its next place makes a new order (A-080).

**Verify, and every answer.** The widget's success handler posts its three fields
(`razorpay_order_id`, `razorpay_payment_id`, `razorpay_signature`) to `POST /api/v1/checkout/verify`.
It is idempotent and never answers 5xx for a payment it could not read.

| Answer                                      | Words and next step                                                                                                                                              |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `outcome: CONFIRMED`                        | the confirmation page                                                                                                                                            |
| `outcome: PAYMENT_PENDING`                  | "We're confirming your payment - this usually takes a moment." Call verify again every few seconds for a minute, then show the order page: it confirms by itself |
| `outcome: PAYMENT_FAILED`                   | "This payment didn't go through. Try again." - the order stays payable: reopen the widget for the same order                                                     |
| `outcome: REFUND_REQUESTED` (`refundPaise`) | "Your payment arrived after this order had closed, so ₹{refundPaise} is being refunded to the way you paid. You don't need to do anything." (A-016; no date)     |
| 400 `INVALID_PAYMENT_SIGNATURE`             | "We couldn't confirm this payment here. If it went through, your order confirms within a few minutes - check My orders."                                         |

A shopper who pays and closes the tab is confirmed by Razorpay's webhook within about 15 seconds
while the worker runs, and by reconciliation within 5 minutes of the hold ending otherwise.
`POST /api/v1/checkout/{sessionId}/abandon` gives every hold back when the shopper leaves for good;
a payment that arrives later is refunded, never revives the order (A-016).

**Cancelling a paid order.** The cancel rule (BC-9, A-037's window) is unchanged; on a paid order the
cancel also starts a refund of everything still refundable - the goods, the delivery and the rounding
(A-036). `OrderDto.refund` says where the money is (null when nothing was asked back):

| `refund.state` | Words                                                                                                        |
| -------------- | ------------------------------------------------------------------------------------------------------------ |
| `REQUESTED`    | "We've started your refund of ₹{pendingPaise}. It goes back to the way you paid."                            |
| `PROCESSING`   | "Your refund of ₹{pendingPaise} is on its way to your bank. Banks usually take 5-7 working days to show it." |
| `PROCESSED`    | "₹{refundedPaise} was refunded on {lastProcessedAt}."                                                        |
| `ATTENTION`    | "Our team is sorting out your refund of ₹{pendingPaise} and will contact you." - never a date                |

A cancel that answers 409 `ORDER_CHANGED` (a payment or a refund landed meanwhile): "This order
just changed. Reload it and try again."

**What stays frozen.** Shopper return requests stay off: staff raise returns (lead decision D2,
section 5). A cash-on-delivery order now gets its confirmation email (A-183, section 5).

## 5. Manual shipping, returns and the cart (13C)

**13B is done** (pushed `41332c3`, pinned to `07d3c2e`); it was re-scoped without cash on delivery
(owner decision O1, below). 13C starts once Phases 4–5 are pushed.

**Owner decision O1 (2026-12-09): no cash on delivery.** The shop takes online payment only and
opens for orders once backend Phase 9 (Razorpay) and your Prompt 15 are live. The COD checkout and
words you have stay as they are until Prompt 15 replaces them; the backend builds nothing new for
cash on delivery, and its COD routes keep working (your `e2e:real` still places its orders through
them on the local stack until Phase 9).

Backend Phases 4 and 5 (from 2026-12-08, `docs/AUDIT.md` §8 "Phases 4–5") make the shop correct:
manual shipping (staff enter the courier and the AWB), returns run by staff, the catalogue and the
CMS; cash on delivery stays as Phase 3 built it (O1). Section 3 has every contract change with its
words; this is the map for 13C, kept current as each item lands.

| 13C needs                                                                      | Backend                      | State                                                                                                       |
| ------------------------------------------------------------------------------ | ---------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Shipment states under manual shipping, with words; when "Expected" may be said | B1 – B4; BC-47 (B7)          | B1 – B4 done (section 3: `19ad013`'s words for a parcel that came back, `8e0b91c`'s tracking link); B7 next |
| `PublicShipmentTrackingDto` for the public tracking page (your D80)            | BC-47 (B7)                   | in progress                                                                                                 |
| The order's read-only `returns` summary (lead decision D2)                     | C3                           | pending                                                                                                     |
| A COD order's confirmation email                                               | A-183 (C4)                   | done (below)                                                                                                |
| UNAVAILABLE cart lines; CATALOG_ONLY adds                                      | A-049, A-050 (E1)            | pending                                                                                                     |
| Carts kept while idle                                                          | A-051 (E3)                   | pending                                                                                                     |
| The customization limit; the `If-Match` 409; the cart limits                   | A-025, A-092, A-097 (E2)     | pending                                                                                                     |
| Recently viewed through the API                                                | A-169 (E4)                   | pending                                                                                                     |
| Free delivery said by the breakdown (your D76's "BC-41")                       | BC-44 (B6)                   | in progress                                                                                                 |
| The CMS, content and settings DTOs from `shared` (your D13's "BC-11")          | BC-39 (G4)                   | pending                                                                                                     |
| Renditions for full-bleed slots and phones (your D76)                          | BC-46 (F6, lead decision D9) | pending                                                                                                     |
| Settings freshness                                                             | A-146 (F3)                   | pending                                                                                                     |
| CMS drafts: the public site shows only published revisions                     | A-052 (G1, lead decision D3) | pending                                                                                                     |
| 503 with `Retry-After`                                                         | A-053                        | done (below)                                                                                                |
| IST dates on documents                                                         | A-035                        | done (below)                                                                                                |
| Hindi search                                                                   | A-189                        | done (below)                                                                                                |

**503 with `Retry-After` (A-053).** A database that is unreachable, slow or out of connections
answers 503 `SERVICE_UNAVAILABLE` with a `Retry-After` header in seconds, never 400 `DATABASE_ERROR`.
Treat it as a short outage, as your D88 already does: wait `Retry-After` seconds before one automatic
retry, then say "We couldn't reach our store just now. Please try again in a moment." with a Try
again button.

**IST dates on documents (A-035).** An invoice PDF carries the date it was issued in India, and its
number follows the financial year of that day; nothing to show differently. Re-pin `shared` for the
new `shared/src/time.ts` (`formatIstDate`, `istDateString`) if you print a date the way the documents
do.

**Hindi search (A-189).** A search in Hindi is matched word for word (it was matched letter by letter):
nothing to change.

**A COD order's email (A-183).** A cash-on-delivery shopper now gets one email, "Order {number} is
confirmed. You pay ₹{amount} when it is delivered." - and no longer the "We will confirm it as soon as
the payment is settled" email. Nothing to change; the confirmation page may say "We've emailed you the
details." Re-pin `shared` (`ORDER_CONFIRMED_COD` joins `NOTIFICATION_EVENTS`).

**What stays frozen.** Shopper return requests: returns are raised by staff after the customer
contacts the store (lead decision D2; `FEATURE_CUSTOMER_RETURNS` stays false and the shopper's return
routes stay 404), so a return starts with "contact us", never a form. Online payment waits for Phase 9
(Razorpay go-live) and courier tracking for Phase 10 (Shiprocket).

## 6. Production configuration the storefront needs

The API and the storefront run on one machine behind nginx (`infra/README.md`). Every secret comes
from the deployment's secret store and is never committed.

| Setting                                                        | Where                                   | Value                                                                                                    | Why                                                                                                         |
| -------------------------------------------------------------- | --------------------------------------- | -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `CLEARWOOD_API_ORIGIN`                                         | storefront                              | `http://127.0.0.1:7180`                                                                                  | server renders call the API over loopback; the browser calls the same-origin `/api/v1` through nginx        |
| `CLEARWOOD_INTERNAL_TOKEN` / `INTERNAL_SSR_TOKEN`              | storefront (server only) / API          | the same 48 random characters on both (`openssl rand -base64 48`)                                        | BC-5: server renders skip the global per-IP limit, and only on a loopback socket; named limits always apply |
| nginx `proxy_set_header X-CW-Internal "";`                     | every public location                   | always                                                                                                   | no client can present the SSR token                                                                         |
| `CLEARWOOD_REVALIDATE_SECRET` / `STOREFRONT_REVALIDATE_SECRET` | storefront / API                        | the same 32+ random characters on both                                                                   | BC-13: an admin write expires the storefront's cached pages at once                                         |
| `STOREFRONT_REVALIDATE_URL`                                    | API                                     | `http://localhost:7190/_cw/revalidate` (the storefront's own port; nginx keeps `/_cw/` off the internet) | as above; blank means edits show when the storefront's caches expire (1 to 5 minutes)                       |
| `NEXT_PUBLIC_SITE_URL` / `SITEMAP_BASE_URL`                    | storefront / API                        | the same public origin on both                                                                           | canonical URLs, Open Graph and the sitemap agree                                                            |
| `CLEARWOOD_MEDIA_ORIGINS`                                      | storefront                              | the origin of the API's `PUBLIC_MEDIA_BASE_URL` (and of `MEDIA_CDN_BASE_URL` if set)                     | the CSP `img-src`; never used to build a URL                                                                |
| `WEB_ORIGIN`, `CORS_ORIGINS`                                   | API                                     | the storefront's exact public origin, no trailing slash                                                  | the CORS allowlist (never `*`)                                                                              |
| `COOKIE_DOMAIN`, `AUTH_COOKIE_SECURE=true`                     | API                                     | the storefront's host                                                                                    | the `cw_cus_*` and cart cookies; production refuses to start with insecure cookies                          |
| `TRUST_PROXY`                                                  | API                                     | `loopback`                                                                                               | nginx on the same machine is the only proxy, so limits count per shopper, not per nginx                     |
| `RATE_LIMIT_MAX` / `RATE_LIMIT_WINDOW_MS`                      | API                                     | `300` / `60000`                                                                                          | the global budget per client IP, server renders exempt (BC-5)                                               |
| `AUTH_RATE_LIMIT_MAX` / `AUTH_RATE_LIMIT_WINDOW_MS`            | API                                     | `10` / `60000`                                                                                           | every named limit: sign-in and code checks per account from any client, shopping actions per shopper        |
| `payment.cod.enabled` (a payment setting)                      | admin → Payment settings                | off before the shop opens                                                                                | owner decision O1: no cash on delivery; checkout then offers online payment only                            |
| `COD_ENABLED`                                                  | API (`backend/.env` of a fresh install) | `false`                                                                                                  | seeds `payment.cod.enabled` off at the first seed; the code's default stays `true`                          |

## 7. Open asks

The register is [`docs/BC_REGISTER.md`](../BC_REGISTER.md). Phase 2 closed BC-26 to BC-38; Phase 3
closed BC-43 (your D75's "BC-40": `hasPassword` on `CustomerDto`, `66d7056`). Section 3 has each
change and its words; the closing commits are in the register. Open today: BC-14, BC-16, BC-17 and
BC-18 wait for product decisions; BC-15 is Phase 7; BC-39 (D13's "BC-11": export the CMS and
content DTOs) and BC-44 (D76's "BC-41": free delivery said by the breakdown) moved to Phases 4–5
(lead decision D1; section 5), with BC-46 (renditions) and BC-47 (the tracking DTO). AG-3 (the
admin's `stack.ps1` starts the API with the development outbox and the SSR token your real-stack
proofs need) is the admin's next pass.

## 8. Backend branches that are not `main`

`work/phase1-2` and `phase2` (earlier sessions, never pushed) are left for the lead to delete:
`075a02c` (A-030) was carried into Phase 3 and `db3b51f` is superseded by `3fab82c`. Never pin
either.
