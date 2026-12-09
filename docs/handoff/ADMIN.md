# Handoff to the admin (`admin_clearwood`)

A living document (AUDIT A-157): the backend keeps it current with every contract change, and
Phase 8 finalises it. Each ask has one id in [`docs/BC_REGISTER.md`](../BC_REGISTER.md); each
contract change is a row in [`docs/CONTRACT_CHANGES.md`](../CONTRACT_CHANGES.md), and section 3
repeats the admin's part of every row since the pin, word for word.

<!-- pinned-through: 3a33ffd -->

## 1. Where the admin is pinned

| Admin branch                      | Backend commit in `contracts/manifest.json`                                | Holds                                                                       |
| --------------------------------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `origin/main` (pushed, `e34fbbf`) | `07d3c2e` (pass 5: Phases 0 to 3 and Phases 4–5 Part A)                    | every CONTRACT_CHANGES row up to `3a33ffd`, the newest that `07d3c2e` holds |
| —                                 | backend `main` after `07d3c2e` (Phases 4–5 Parts B – H, as each is pushed) | the rows in section 3 (after `3a33ffd`); pass 6 adopts them                 |

When the pushed pin moves, set `pinned-through` (above) to the newest CONTRACT_CHANGES commit the
new pin holds and run `npm run docs:handoff` in `backend/`: section 3 then starts after it.

## 2. Re-pin steps

1. Push (or rebase and push) the admin's local `main` first, so the `dcd74fa` pin (ADM-01) and the
   commits that adopt Phase 1 are on `origin/main`.
2. Check the backend: `git -C ..\clearwood-backend-repo fetch`, then
   `git -C ..\clearwood-backend-repo status -sb` answers `## main...origin/main` with nothing
   listed, and `git -C ..\clearwood-backend-repo log -1 --format=%H` is the commit to pin. Pin only
   a commit on the backend's `origin/main` (section 10).
3. `npm run contracts:sync -- --backend ../clearwood-backend-repo` (or set
   `CLEARWOOD_BACKEND_DIR`): copies `shared/src` into `src/contracts/shared`, regenerates
   `contracts/route-inventory.json` and records the commit in `contracts/manifest.json`. Read the
   diff it prints.
4. `npm run contracts:check` and `npm run contracts:check -- --against-backend` are green, and so
   are `npm run coverage:check` and `npm run coverage:doc -- --check`.
5. Adopt the rows of section 3 the admin has not adopted yet, one commit per AUDIT or BC id, with
   the words given there.
6. `npm run verify`, then `npm run e2e:real` against the local stack running the pinned backend
   (with section 7's fix in place).

## 3. Contract changes since the pin

Newest first. "What the admin does" is the admin's part of the row's client action in
`docs/CONTRACT_CHANGES.md`, word for word; `Owner:` items are for whoever runs the server. The full
change, with its endpoints and status codes, is in that row.

<!-- contract-changes:start -->

| Date       | Commit    | Contract                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Kind                                               | What the admin does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ---------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-12-09 | `7909378` | `npm run orders:refund-status --workspace backend -- --apply` (Owner command)                                                                                                                                                                                                                                                                                                                                                                                                                                     | behaviour change (fix)                             | Owner: none (a second run, which used to catch the skipped orders, now finds none). none.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 2026-12-09 | `78a4b72` | The customer's "delivered" message (ORDER_DELIVERED)                                                                                                                                                                                                                                                                                                                                                                                                                                                              | behaviour change (fix, no shape change)            | None. none.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 2026-12-09 | `5cf3f24` | `npm run ndr:settle --workspace backend` (new Owner command); an NDR's History (`GET /api/v1/admin/audit-logs?entity=NdrRecord&entityId={id}`)                                                                                                                                                                                                                                                                                                                                                                    | additive (new command, new audit rows)             | Owner: after deploying, run `npm run ndr:settle --workspace backend` and read the list, then `npm run ndr:settle --workspace backend -- --apply`; run it again while it prints `more: true`; an exit code of 1 names the parcel that failed in `failures` (run again). none; the NDR list shows those NDRs RESOLVED or CLOSED with nothing to decide.                                                                                                                                                                                                                                                                                                               |
| 2026-12-09 | `fe151d7` | The customer's "order placed" (ORDER_PLACED) and "payment failed" (PAYMENT_FAILED) messages                                                                                                                                                                                                                                                                                                                                                                                                                       | behaviour change (no shape change)                 | None. none; a send that fails is a FAILED row in `GET /api/v1/admin/notifications/logs`, as before.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 2026-12-09 | `ae2153d` | The order's `status` while a return is under way (every order read: `GET /api/v1/me/orders/{orderNumber}`, `GET /api/v1/admin/orders` and `/{id}`)                                                                                                                                                                                                                                                                                                                                                                | behaviour change (fix)                             | None. none (`allowedActions` and `status` say what applies).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 2026-12-09 | `7adccd7` | The customer's "shipped" (ORDER_SHIPPED) and "out for delivery" (OUT_FOR_DELIVERY) messages                                                                                                                                                                                                                                                                                                                                                                                                                       | behaviour change (no shape change)                 | None (templates and their variables unchanged). none.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 2026-12-09 | `63c8ac3` | `POST /api/v1/admin/ndr/{id}/action`                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | behaviour change (fix)                             | on 422 NDR_NOT_ACTIONABLE show "This parcel is {details.shipmentStatus} now, so there is no failed delivery left to decide. Reload the order." and reload.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 2026-12-09 | `76dde62` | What is left to ship (`allowedActions` SHIP on `GET /api/v1/admin/orders/{id}`; `POST /api/v1/admin/orders/{orderNumber}/shipments`); the order's `status` once every forward parcel is void                                                                                                                                                                                                                                                                                                                      | behaviour change (fix)                             | none beyond D10 ("Ship" shows only while `allowedActions` lists SHIP).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 2026-12-09 | `a3f689c` | `POST /api/v1/admin/shipments/{shipmentNumber}/status`, `/awb` and `/pickup`; `allowedActions` on the admin shipment; `SHIPMENT_ACTIONS` (+ `SCHEDULE_PICKUP`)                                                                                                                                                                                                                                                                                                                                                    | additive (new action); behaviour change (refusals) | re-pin `shared`. Offer "Schedule pickup" when `allowedActions` lists SCHEDULE_PICKUP (`POST …/pickup` with `pickupDate`) and "Add tracking number" only when it lists ASSIGN_AWB; take the status dialog's choices from `toStatuses` only. On 422 STATUS_REQUIRES_ACTION show the message ("Book the tracking number with Assign AWB: …" / "Book the pickup with Schedule pickup: …") and open the dialog `details.action` names. On 409 AWB_ALREADY_ASSIGNED show "This parcel already has tracking number {details.awbNumber}." and reload. On 409 PROVIDER_OPERATION_DUPLICATE show "This pickup is already booked for that day. Choose another day to move it." |
| 2026-12-09 | `e6cc301` | The customer's "shipped", "out for delivery", "delivered" and "cancelled" messages (ORDER_SHIPPED, OUT_FOR_DELIVERY, ORDER_DELIVERED, ORDER_CANCELLED)                                                                                                                                                                                                                                                                                                                                                            | behaviour change (no shape change)                 | None. none.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 2026-12-09 | `8e0b91c` | `POST /api/v1/admin/orders/{orderNumber}/shipments` (`shipmentCreateSchema` + `courierName`, `awbNumber`, `trackingUrl`; `shipmentCreateBodySchema`, `awbNumberSchema`, `trackingUrlSchema` new); `POST /api/v1/admin/shipments/{shipmentNumber}/awb` (`manualAwb`); `trackingUrl` on `ShipmentDto` and on the customer's `ShipmentTrackingDto` (`GET /api/v1/me/orders/{orderNumber}/shipments`)                                                                                                                 | additive                                           | re-pin `shared`. A "Ship by hand" dialog: courier name, AWB, an optional tracking link (https), validated with `shipmentCreateBodySchema`, sent with an `Idempotency-Key`. On 409 AWB_TAKEN show on the field `details.field`: "AWB {details.awbNumber} is already on parcel {details.shipmentNumber} of order {details.orderNumber} ({details.courierName}). Check the number on the docket." Show `trackingUrl` as a link on the parcel.                                                                                                                                                                                                                          |
| 2026-12-09 | `267959a` | `POST /api/v1/admin/shipments/{shipmentNumber}/status` (`occurredAt`); the parcel's `shippedAt`, `deliveredAt`, `cancelledAt`; the return window (`GET /api/v1/me/orders/{orderNumber}/returnable`, `POST /api/v1/me/orders/{orderNumber}/returns`)                                                                                                                                                                                                                                                               | behaviour change                                   | re-pin `shared`. In the manual status dialog ask "When did this happen?" (a date and an optional time, sent as `YYYY-MM-DD` or `YYYY-MM-DDTHH:mm`, read as IST); on 422 for `occurredAt` show "That is later than now. Enter when it actually happened."                                                                                                                                                                                                                                                                                                                                                                                                            |
| 2026-12-09 | `55d03fc` | `POST /api/v1/admin/ndr/{id}/action`; NDR statuses on `GET /api/v1/admin/ndr`                                                                                                                                                                                                                                                                                                                                                                                                                                     | behaviour change (fix)                             | in the NDR list show RESOLVED and CLOSED as settled, without "Reattempt" or "Return"; on 422 NDR_NOT_ACTIONABLE show "This parcel is {details.shipmentStatus} now, so there is no failed delivery left to decide."                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 2026-12-09 | `8cc3cc2` | `POST /api/v1/admin/shipments/{shipmentNumber}/cancel`; `allowedActions` CANCEL on the admin shipment                                                                                                                                                                                                                                                                                                                                                                                                             | behaviour change (newly accepted)                  | none beyond D10 ("Cancel parcel" shows when listed); after the answer show "Cancellation requested from the courier. The parcel stays with them until they confirm it."                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 2026-12-09 | `f0fb469` | The order's `status`, `fulfillmentStatus` and the lines' fulfilled quantities after a parcel moves                                                                                                                                                                                                                                                                                                                                                                                                                | behaviour change (fix, no shape change)            | None.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 2026-12-09 | `19ad013` | The order's `status` after a parcel comes back, is lost or is cancelled; what is left to ship; `POST /api/v1/admin/orders/{id}/status` and its `toStatuses`                                                                                                                                                                                                                                                                                                                                                       | behaviour change                                   | none beyond D10.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 2026-12-09 | `c262e9b` | `POST /api/v1/admin/orders/{orderNumber}/shipments`                                                                                                                                                                                                                                                                                                                                                                                                                                                               | behaviour change (a required header)               | none; `features/orders/api.ts` `createShipment` already sends a fresh key per click. Keep reusing that key when the same click is retried.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 2026-12-09 | `7368b77` | Every admin parcel move (`POST /api/v1/admin/shipments/{shipmentNumber}/status`, `/awb`, `/pickup`, `/cancel`) and return step (`POST /api/v1/admin/returns/{returnNumber}/approve`, `/reject`, `/receive`, `/inspect`, `/complete`); the parcel's timeline                                                                                                                                                                                                                                                       | behaviour change (new refusals)                    | on 409 SHIPMENT_CHANGED show "This parcel changed while you were working on it: it is {details.actual} now. Reload and try again." and reload it; on 409 RETURN_CHANGED the same words for "This return".                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 2026-12-09 | `cee0d24` | `allowedActions` on `GET /api/v1/admin/orders/{id}` (`AdminOrderDetailDto`), on every admin shipment (`ShipmentDto`: the shipment lists and reads and every shipment write's answer) and every admin return (`ReturnRequestDto`: `GET /api/v1/admin/returns`, `/{returnNumber}` and each step's answer); `ORDER_ACTIONS`, `SHIPMENT_ACTIONS`, `RETURN_ACTIONS`, `OrderAllowedAction`, `ShipmentAllowedAction`, `ReturnAllowedAction` (new); the return steps; `POST /api/v1/admin/shipments/{shipmentNumber}/awb` | additive; behaviour change (two refusals)          | re-pin `shared`. Show an action's button only while `allowedActions` lists it and offer the CHANGE_STATUS choices from `toStatuses`; remove the copies of the server's rules it replaces (`SHIPPABLE_ORDER_STATUSES`, `FINAL_ORDER_STATUSES`, `FINAL_SHIPMENT_STATUSES` in `features/orders/model.ts`; the status list of the shipment status dialog in `shipment-dialogs.tsx`), and keep handling each route's refusal. On 409 RETURN_TRANSITION_INVALID show "This return has already moved on. Reload it to see where it is." On 409 AWB_ALREADY_ASSIGNED show "This parcel already has tracking number {details.awbNumber}."                                    |
| 2026-12-09 | `594527c` | The order's History: `GET /api/v1/admin/audit-logs?entity=Order&entityId={id}`                                                                                                                                                                                                                                                                                                                                                                                                                                    | additive (new rows)                                | none required; the order's History now lists every status change: show each as "Status changed from {meta.from} to {meta.to}" by the actor's name, or "System".                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

<!-- contract-changes:end -->

## 4. Money in Phase 3: what the admin can build now

Owner decision O1 (2026-12-09): no cash on delivery. The shop takes online payment only and opens for
orders once Razorpay is live (backend Phase 9). The COD screens built on this section (COD collected,
offline refunds, the guest COD caps) stay as built and the backend adds nothing for them; before the
shop opens, staff switch `payment.cod.enabled` off in Payment settings (section 6).

Backend Phase 3 made the money paths production-complete; Razorpay stays off
(`RAZORPAY_ENABLED=false`) until the owner goes live. Section 3 has every change with its words;
this is the map.

**Status changes that need their own action (ADM-08, A-030).** `POST /api/v1/admin/orders/{id}/status`
moves an order along its fulfilment edges only. CANCELLED, EXPIRED or PAYMENT_FAILED answer 422
`STATUS_REQUIRES_ACTION` with `details.action: CANCEL` - "Use Cancel order instead: it puts the stock
back and starts any refund." (open the Cancel order dialog); REFUNDED or PARTIALLY_REFUNDED answer it
with `action: REFUND` - "Refunds are made from the order's refunds, not by changing its status." (link
to the order's refunds). `details.allowed` lists what the dialog may offer.

**Route readiness (ADM-09).** The routes that record or send money take an `Idempotency-Key` (a
fresh one per click, reused only to repeat the same click): COD collected (required), refund
request and execute, retry-transfers, reversal retry and the credit note.

| Live now (cash on delivery)                                                                                                                                                                                                                                                                                                                              | Ready behind `RAZORPAY_ENABLED`                                                                                                                                                                                                                                                                              | Still blocked                                                                                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /admin/orders/{id}/cod-collected` (`payment.cod.collect`; key required): 409 `COD_NOT_COLLECTABLE` before the order is out for delivery, `COD_ALREADY_COLLECTED` once recorded, `NOT_A_COD_ORDER`, `COD_NOTHING_DUE`, `ORDER_CHANGED`; 422 `COD_AMOUNT_MISMATCH` when an `amountPaise` sent is not the amount due                                  | `POST /admin/refunds/{id}/execute` for an online order (`order.refund.approve`): 502 `REFUND_PROVIDER_FAILED` (nothing moved, retry) or `REFUND_PENDING_VERIFICATION` (do not retry: reconciliation settles it), 403 `REFUND_AWAITING_VERIFICATION`, 409 `REFUND_ALREADY_EXECUTING`, `REFUND_NOT_EXECUTABLE` | returns: no admin route raises a return while shopper returns are off (A-047), and a completed return leaves the order RETURN_REQUESTED (A-048) - both Phase 5 |
| `POST /admin/orders/{orderNumber}/refunds` (`order.refund.create`), `/refunds/preview` (`order.refund.read`), `POST /admin/refunds/{id}/approve` and `/execute` with `payout { method, reference }` for a COD order (`order.refund.approve`): 422 `PAYOUT_REFERENCE_REQUIRED`, `PAYOUT_NOT_EXPECTED` on an online order                                  | `POST /admin/orders/{id}/retry-transfers` (`payment.split.update`; a fresh key per click): retries FAILED Route legs only, reading Razorpay back first                                                                                                                                                       |                                                                                                                                                                |
| `GET`/`PUT /admin/payments/settings` (`payment.settings.read`/`update`): 422 `SETTING_NOT_AVAILABLE` (COD always confirms on place; OTP verification while no code can be sent)                                                                                                                                                                          | `POST /admin/reversals/{id}/retry` (`payment.split.update`): reads the transfer's reversals back before sending one                                                                                                                                                                                          |                                                                                                                                                                |
| `GET /admin/payments/attention` (`order.refund.read`) and `POST /admin/orders/reconcile` (`order.order.update`): 409 `RECONCILIATION_RUNNING`                                                                                                                                                                                                            | `GET /admin/orders/{id}/split-preview` (`payment.split.read`)                                                                                                                                                                                                                                                |                                                                                                                                                                |
| `POST /admin/orders/{id}/cancel` (`order.order.cancel`), `POST /admin/refunds/{id}/credit-note` (`order.refund.approve`), `GET /admin/orders/{id}/ledger-check` (`order.order.read`), `GET /admin/webhooks` and `POST /admin/webhooks/{id}/replay` (`order.order.read`/`update`), the split rules and accounts (`payment.split.*`, `payment.settings.*`) |                                                                                                                                                                                                                                                                                                              |                                                                                                                                                                |

**The attention queue (ADM-10, BC-40 – BC-42).** `GET /admin/payments/attention` answers the shared
`PaymentAttentionDto`, grouped by what each entry is about (`refunds`, `reversals`, `stock`,
`transfers`, `webhooks`, `orders`, `cod`) with `total`. Every entry extends
`PaymentAttentionEntryBase`: its `kind` (`PAYMENT_ATTENTION_KINDS`: REFUND_UNVERIFIED, REFUND_STUCK,
REFUND_NOT_BOOKED, REFUND_FAILED, CAPTURE_ON_CLOSED_ORDER, REVERSAL_UNVERIFIED, REVERSAL_FAILED,
TRANSFER_FAILED, TRANSFER_AMBIGUOUS, STOCK_NOT_TAKEN, STOCK_NOT_RECORDED, WEBHOOK_FAILED,
FOLLOW_UP_FAILING, COD_UNCOLLECTED), the order's `orderId` and `orderNumber` (BC-41; null only for a
Razorpay event no order was tied to), `reason` in staff words and `canRetry` (false: a sweep or a
person settles it). "Run reconciliation" posts `/admin/orders/reconcile`
and shows its `ReconciliationReportDto` (`refundsRequested` now also counts a cancelled order's
refund its cancel never asked for; `orphanReservations` counts holds still left after the run gave
back what it could - above zero needs a person). While the worker runs it the click answers 409
`RECONCILIATION_RUNNING`: "Reconciliation is already running. Try again in a minute." Every
money-check row (`GET /admin/orders/{id}/ledger-check`) says its `unit`, `money` or `count` (BC-42).

**Payment settings now in effect (ADM-12, A-037).** Every field of `PaymentSettingsDto` is read:
the COD switch, ceiling and fee, `methodsEnabled`, the capture mode and window, the hold, the
shopper's cancellation window, the split switch, the COD caps and `codGuestVerification`
(A-026), and `codCollectionAlertDays` (A-038). `autoConfirmCod` stays true. A save drops the cached
settings at once.

**COD collected and offline COD refunds (ADM-13, A-038).** "COD collected" records the cash the
crew or courier brought (the amount due, who, when, an optional reference) on an order out for
delivery, delivered or coming back; it changes no status and no stock. A COD order's refund is paid
by staff outside the system (bank transfer or UPI): execute it with `payout { method, reference }`
(the UTR) - the system keeps the reference, never the customer's bank details. Courier remittance
comes with Shiprocket (Phase 10, lead decision D1 (Phases 4–5)).

**Split edits answer 409 (ADM-15, A-164).** Send the `version` the form loaded; of two edits from one
version one lands and the other answers 409 `STALE_RESOURCE` `{ expected, actual }`: the existing
conflict dialog.

**Credit notes (ADM-50, A-036, A-075).** `POST /admin/refunds/{id}/credit-note` for a processed
refund prints its goods, delivery and rounding as their own rows with CGST, SGST and IGST per head,
exactly as booked. 422 `CREDIT_NOTE_NOT_ISSUABLE` with `details.reason: NO_PARTS` is a refund recorded
as an amount only (a payment the order did not take, or a cancellation refund older than refund
parts): show the API's message, which says to prepare that credit note by hand when one is due;
without a `reason` the refund is not processed yet. 409 `CREDIT_NOTE_MISMATCH`: its parts no longer
add up to its amount - check the refund before issuing one.

**Refunds move `paymentStatus`; `status` follows the parcels (A-078).** Filter partial refunds by
`paymentStatus` PARTIALLY_REFUNDED, not by `status`; mirror the backend's
`SHIPPABLE_ORDER_STATUSES`, which now include DELIVERED and PARTIALLY_REFUNDED. A failed refund
gives its units back to the shipping, so `fulfillmentStatus` can move from FULFILLED back to
PARTIALLY_FULFILLED.

## 5. Phases 4–5: what the admin can build now

Backend Phases 4 and 5 (from 2026-12-08, `docs/AUDIT.md` §8 "Phases 4–5") make the shop correct:
manual shipping, staff-operated returns, the catalogue, the CMS and the admin; cash on delivery stays
as Phase 3 built it (owner decision O1, section 4). Razorpay goes live in Phase 9 and Shiprocket in
Phase 10. Section 3 has every contract
change with its words; this section is the map, one entry per ADM item and pass-4 ask, kept current
as each lands.

| Ask                                                           | Backend                                                   | State                                                                                                                                                                                                                    |
| ------------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| ADM-14 (raise a return; status after its refund)              | A-047, A-048 (C1, C2)                                     | pending                                                                                                                                                                                                                  |
| ADM-16 (partial restock)                                      | A-165 (C2)                                                | pending                                                                                                                                                                                                                  |
| ADM-21 (shipment writes and follow-through)                   | A-041 – A-043, A-084, A-085, A-087, A-088, A-090 (B2, B3) | done (Part B; section 3, `7368b77` … `5cf3f24`)                                                                                                                                                                          |
| ADM-22 (pincode ranges)                                       | A-152 (B6)                                                | in progress                                                                                                                                                                                                              |
| ADM-27 (CART-scope and FREE_SHIPPING rules)                   | A-167 (F3, lead decision D6)                              | pending                                                                                                                                                                                                                  |
| ADM-29 (publish gate, duplicate, default variant)             | A-098 – A-100 (F1)                                        | pending                                                                                                                                                                                                                  |
| ADM-31 (seeds keep your choices)                              | A-121 (F2)                                                | pending                                                                                                                                                                                                                  |
| ADM-32 (CMS drafts)                                           | A-052, A-074 (G1, lead decision D3)                       | pending                                                                                                                                                                                                                  |
| ADM-33 (Publish now means now)                                | A-101 (G2)                                                | pending                                                                                                                                                                                                                  |
| ADM-35 (search rebuild as a job)                              | A-054, A-132 (G3, A7)                                     | A-132 part done (below): the rebuild is a job answered 202; A-054 (never clearing the index) pending                                                                                                                     |
| ADM-36 (failed uploads)                                       | A-055 (F6)                                                | pending                                                                                                                                                                                                                  |
| ADM-38 (a customer's records)                                 | BC-45 (D5)                                                | pending                                                                                                                                                                                                                  |
| ADM-39 (cart list, wishlist stats)                            | A-168 (E3)                                                | pending                                                                                                                                                                                                                  |
| ADM-40 (cart clean-up dry run)                                | A-051, A-116, A-172 (E3)                                  | pending                                                                                                                                                                                                                  |
| ADM-41 (the three exports)                                    | A-175 (H3, lead decision D7)                              | pending                                                                                                                                                                                                                  |
| ADM-44 (per-realm origins)                                    | A-021 (D2)                                                | pending                                                                                                                                                                                                                  |
| ADM-45 (sign-in lockout; long User-Agent)                     | A-020 (D1), A-023 (A3)                                    | A-023 done; A-020 pending                                                                                                                                                                                                |
| ADM-48 (IST dates and ranges)                                 | A-035, A-082 (A1)                                         | done (below)                                                                                                                                                                                                             |
| ADM-49 (a failed export)                                      | A-150 (H3)                                                | pending                                                                                                                                                                                                                  |
| ADM-50 (invoice numbering)                                    | A-079 (C4)                                                | pending                                                                                                                                                                                                                  |
| ADM-52 (long work as jobs)                                    | A-132 (A7, lead decision D12)                             | done for the reindex, an import's commit, evaluate-all and the retention purge (below); cart clean-up (E3), popularity (F7) and reconcile (A-191) follow                                                                 |
| ADM-53 (database outage)                                      | A-053 (A2)                                                | done (below)                                                                                                                                                                                                             |
| UX-03 → BC-49 (allowed actions)                               | lead decision D10 (B1)                                    | done `cee0d24`: delete the interim mirrors `SHIPPABLE_ORDER_STATUSES`, `FINAL_ORDER_STATUSES`, `FINAL_SHIPMENT_STATUSES` (`features/orders/model.ts`) and the shipment status dialog's own list (`shipment-dialogs.tsx`) |
| UX-15 → BC-50 (group members' names)                          | D5                                                        | pending                                                                                                                                                                                                                  |
| UX-16 → BC-51 (order numbers in the notification log)         | H4                                                        | done (below)                                                                                                                                                                                                             |
| UX-22 → BC-52 (jobs' queued time)                             | A7 (`4ac4117`)                                            | done (below)                                                                                                                                                                                                             |
| UX-34 → BC-53 (publish answers its state)                     | G2                                                        | pending                                                                                                                                                                                                                  |
| UX-45 → BC-54 (order history)                                 | B1                                                        | done `594527c`                                                                                                                                                                                                           |
| UX-46 → BC-55 (ship in one dialog)                            | B4                                                        | done `8e0b91c`                                                                                                                                                                                                           |
| UX-54 → BC-56 (category counts; order numbers on stock moves) | F5                                                        | pending                                                                                                                                                                                                                  |
| UX-56 → BC-57 (block audit rows)                              | G1                                                        | pending                                                                                                                                                                                                                  |
| UX-58 → BC-58 (`details.field`)                               | A2                                                        | done (below)                                                                                                                                                                                                             |
| UX-62 → BC-59 (GSTIN)                                         | H4                                                        | pending                                                                                                                                                                                                                  |
| UX-63 → BC-60 (block edits mark the page)                     | G1                                                        | pending                                                                                                                                                                                                                  |
| UX-66 → BC-61 (customer search)                               | D5                                                        | pending                                                                                                                                                                                                                  |
| UX-71 → BC-62 (names on price rows; rule filters)             | F5                                                        | pending                                                                                                                                                                                                                  |
| UX-72 (pincode ranges)                                        | A-152 (B6)                                                | in progress                                                                                                                                                                                                              |
| UX-75 → BC-63 (role admin counts)                             | H4                                                        | done (below)                                                                                                                                                                                                             |
| UX-76 → BC-64 (audit rows keep the record's name)             | H1                                                        | pending                                                                                                                                                                                                                  |
| UX-77 (sessions)                                              | A-178 (D4)                                                | done (below)                                                                                                                                                                                                             |
| UX-42 (a delivered COD order reads "Unpaid")                  | the admin's own (pass 5, Phase 3's COD collected, A-038)  | nothing from the backend                                                                                                                                                                                                 |

**Every launcher sets `NODE_ENV` (A-022).** The API, the worker and every `npm run` script refuse to
start without `NODE_ENV` and name it. `stack.ps1` sets `NODE_ENV=development` for every API it starts
(:7181 and :7185), so nothing changes there; any other launcher (a Playwright `webServer`, a CI job)
must set it too. The one-time code is echoed as `devCode` only with `OTP_DEV_CODE_ENABLED=true`,
outside production.

**Jobs run inside the local API until AG-4 (lead decision D11).** The lead's `start-local-api.ps1`
sets `JOBS_IN_PROCESS=true`, so every local API hosts the worker's jobs until `local-stack/stack.ps1`
gets a `worker` command (AG-4). Production refuses `JOBS_IN_PROCESS`.

**ADM-53: a database outage answers 503 (A-053).** Unreachable, slow or exhausted databases answer
503 `SERVICE_UNAVAILABLE` with a `Retry-After` header (seconds), never 400: say "The service is
briefly unavailable. Try again in a moment." and keep the form's input. Show `VALUE_TOO_LONG` ("This
is too long.") and `DUPLICATE_RESOURCE` ("This value is already used by another record.") on the
field `details.field` names, at the top when it is null. A schema fault is 500 `DATABASE_ERROR`.

**UX-58: refusals name their field (BC-58).** 409 `SLUG_TAKEN` from pages, stores and help articles
carries `details.field: "slug"`: show the clash under the URL slug field, "Another page already uses
this slug. Choose another one." (for a store: "Another store …", for an article: "Another article
…"). Every field-level refusal Phases 4–5 add carries `details.field`.

**ADM-48: dates are IST (A-035, A-082).** Invoice and credit-note numbers follow the financial year
of the IST issue date, and every date on a document is the IST day (to show a date the way the
documents print it, use `formatIstDate` or `istDateString` from `shared`). Send the report's days as
date-only `YYYY-MM-DD`, `to` being the last day wanted: it includes that whole day in India time (a
financial year is `from=2026-04-01&to=2027-03-31`); never add a day or send `T23:59:59`. Every admin
list's day filter works the same way (a range built from instants now leaves out a row exactly at
`to`). On 422 for a date show "Pick a date that exists." (for a date and time: "Pick a date and time
that exist."); for the report cap keep "A report may cover at most 366 days." Where these days carry
a label, call them dates in India time.

**Media uploads (A-024 and its siblings).** PDFs, MP4 and WebM upload and are stored as uploaded
(`DOCUMENT`/`VIDEO`, `READY`, `variants: []`): show a file or video icon instead of an image preview
("PDFs and videos now upload. They are stored as they are, without thumbnails or sizes."). On 415
for a `.heic` or `.heif` file say "iPhone photos (HEIC) can't be uploaded yet. Save it as JPEG (on an
iPhone: Settings → Camera → Formats → Most Compatible) and upload it again." Offer only the roles a
file's kind can fill (a PDF: "Dimension sheet"; a video: "Video", "360° view"); on 422
`MEDIA_KIND_NOT_ALLOWED` show "This file can't be used here. A PDF can only be a dimension sheet, and
a video only a video." under the role, and pick images only from IMAGE media in the category,
collection, banner, page and SEO image pickers.

**UX-16: the notification log names its orders (BC-51).** Each row carries `orderNumber` (and
`shipmentId`): link it as "Open order CW/2026-27/000123"; a row with an `orderId` but no
`orderNumber` named an order that does not exist ("Order not found"). The interim lookup of order
numbers by id can go.

**UX-75: roles say who holds them (BC-63).** Every role carries `adminCount`, the number a delete
refusal counts (a deleted admin holds nothing): show "Held by N admins" and offer Delete only at 0.
The 409 for a held role says `details.holders`: "N admins still have this role. Give them another
role first, then delete it."

**UX-77: where you are signed in (A-178).** `GET /admin/auth/sessions` dates each session from its
sign-in (`createdAt`; it was the latest renewal), answers its latest renewal as `lastUsedAt` (null
until it renews) and names its device (`deviceLabel`, from the User-Agent when the admin sends
none). Show "{deviceLabel} · signed in {createdAt} · last used {lastUsedAt}", "not used since it
signed in" for a null `lastUsedAt` and "Unknown device" for a null `deviceLabel`. Logout-all's
`sessionsRevoked` counts sessions: "Signed out of {n} sessions."

**ADM-52, ADM-35: the job form (A-132, lead decision D12).** Long admin work runs in the job runner.
`POST /api/v1/admin/jobs {kind, options}` (CSRF, an optional `Idempotency-Key`) answers 202 with a
`JobStatus` (`shared` `JobStatusDto`: `id, kind, status, options, progress, queuedAt, startedAt,
finishedAt, result, error`); each kind needs the permission of the route it replaces. Kinds today:
`search.reindex` (`{entityType?, full}`; `catalog.product.update`), `catalog.import.commit`
(`{importJobId}`: commits the file the dry run kept, nothing attached; the import's permissions)
and `collections.evaluate-all` (`catalog.collection.update`), and `retention.purge` (`{}`; `system.setting.update`; its
result says what the hourly purge deleted per table, A-114). Poll `GET /admin/jobs/{id}` every 2 s
while QUEUED or RUNNING: QUEUED "Waiting to start"; RUNNING "Running: {processed} of {total}"
("Running" while `total` is null); SUCCEEDED "Done" with the kind's result; FAILED `error.message`
word for word, with "Start it again" (a new POST, a fresh `Idempotency-Key`) for `JOB_TIMED_OUT` and
`JOB_WORKER_LOST`. A 202 naming a job already queued or running is that job: show its progress, not
an error. 409 `IMPORT_FILE_MISSING`: the message, then back to validation; 409
`IMPORT_NOT_VALIDATED` and `JOB_QUEUE_CONFLICT` ("That job is being queued right now. Try again."):
the message word for word. `GET /admin/jobs?kind=&status=` lists the kinds the admin holds, newest
first, each with `queuedAt` (UX-22, BC-52).

- **The reindex answers 202 PENDING at once** (it answered after the whole rebuild): show "Rebuild
  queued", then poll `GET /admin/search/jobs/{id}` (or `/admin/jobs/{id}`, same id): PENDING
  "Waiting to start", RUNNING "Indexing {processed} of {total}", COMPLETED "Search index rebuilt",
  FAILED `error.message` with "Rebuild again". The search screen's toast "Rebuild {status}: N items"
  after the 202 now reports a queued job. Search-index jobs carry `queuedAt` (UX-22).
- **Deprecated, still working until Phase 8:** `POST /admin/catalog/import/jobs/{id}/commit` and
  `POST /admin/collections/evaluate-all` keep their status codes and shapes: move both buttons to
  the job form. The interim "the page waits for it" wording of the rebuild dialog can go.
- **Locally** the form needs the worker or `JOBS_IN_PROCESS=true` (AG-4; lead decision D11).

**The COD confirmation (A-183).** The templates list has a ninth, `ORDER_CONFIRMED_COD`: label it
"Order confirmed (cash on delivery)" and offer the new token `{{amountDue}}` (the amount due on
delivery) beside the others. A COD order's notification log shows it instead of ORDER_PLACED.

**After a catalogue, content or pricing save (A-129).** What follows a save (the search documents,
listing prices, the storefront's cached pages and counts) is committed with the save and delivered
after the response, never lost. The API delivers it at once, except for these, which the worker
delivers within about 10 s:

- a customer-group, price-list or tier change;
- a category move, or a change to a subtree of more than 50 categories;
- a brand, attribute, price or category change reaching more than 100 products.

After such a save say "Saved. The storefront shows the change within a few seconds." Tests that read
the storefront or search right after a save should poll for up to 15 s instead of reading once.
Locally the worker's part needs `JOBS_IN_PROCESS=true` (lead decision D11) or a worker.

A background update that failed on every attempt is listed under `outbox` on
`GET /admin/payments/attention` (kind `OUTBOX_DEAD`). Show `reason` word for word, with the topic,
the record (`aggregateType`, `aggregateId`), `attempts`, `error` and `failedAt`, and link the order
when `orderNumber` is set. There is no retry button (`canRetry: false`).

## 6. Production configuration the admin needs

The API and the admin run on one machine behind nginx (`infra/README.md`); the admin is a static
build on its own origin. Every secret comes from the deployment's secret store and is never
committed.

| Setting                                                      | Where                                   | Value                                              | Why                                                                                                                     |
| ------------------------------------------------------------ | --------------------------------------- | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `NEXT_PUBLIC_API_BASE_URL`                                   | admin                                   | `/api/v1`                                          | same origin: nginx proxies `/api` on the admin's host to the API, so the cookies stay first-party                       |
| `ADMIN_ORIGIN`, `CORS_ORIGINS`                               | API                                     | the admin's exact public origin, no trailing slash | the CORS allowlist (never `*`)                                                                                          |
| `ADMIN_COOKIE_DOMAIN`, `AUTH_COOKIE_SECURE=true`             | API                                     | the admin's host                                   | the `cw_adm_*` cookies; production refuses to start with insecure cookies                                               |
| `TRUST_PROXY`                                                | API                                     | `loopback`                                         | nginx on the same machine is the only proxy, so the sign-in limits count per client, not per nginx                      |
| `AUTH_RATE_LIMIT_MAX` / `AUTH_RATE_LIMIT_WINDOW_MS`          | API                                     | `10` / `60000`                                     | admin sign-in is limited per email from any client, change-password per admin (A-019)                                   |
| `NEXT_PUBLIC_STOREFRONT_URL`                                 | admin                                   | the storefront's public origin                     | "View on storefront" links (empty hides them)                                                                           |
| `STOREFRONT_REVALIDATE_URL` / `STOREFRONT_REVALIDATE_SECRET` | API                                     | as in `docs/handoff/STOREFRONT.md`                 | an admin write shows on the storefront at once (BC-13)                                                                  |
| Redis `maxmemory 768mb`, `maxmemory-policy noeviction`       | API's Redis                             | always (A-176)                                     | an evicted cache epoch would serve stale pages; `npm run preflight` refuses any other policy when `NODE_ENV=production` |
| `payment.cod.enabled` (a payment setting)                    | admin → Payment settings                | off before the shop opens                          | owner decision O1: no cash on delivery                                                                                  |
| `COD_ENABLED`                                                | API (`backend/.env` of a fresh install) | `false`                                            | seeds `payment.cod.enabled` off at the first seed; the code's default stays `true`                                      |

## 7. The fix for `e2e-real/backend-alignment.spec.ts:69`

The test "specifications: only resolved attributes, and a refused save is explained in place" was
written against `e37609f`. Backend `524633b` keeps the specifications a product already holds
editable after their attribute is unlinked from the category, and refuses only a value for an
attribute the product does not hold yet and the primary category does not resolve: 422
`INVALID_CATEGORY_ATTRIBUTES`, message `Link "<attribute>" to "<category>" (or a parent category)
before using them here`, `details: { attributeIds, categoryId }`. The publish gate still reports the
stored ones. So the save at lines 101-102 (`field.fill('Matte oak')` after the unlink) now succeeds,
and the refusal expected at lines 104-110 never comes.

The fix keeps the test's purpose and moves the refusal to a new attribute:

1. Create a second attribute next to the first (for example `E2E Stain ${RUN}`), link both to Sofas,
   and remove both in `afterAll`.
2. After the first attribute is unlinked, editing its stored value saves: read
   `GET /api/v1/admin/catalog/products/{id}` until its value is `Matte oak`, and expect no "Not
   allowed in this category" alert.
3. Unlink the second attribute while the form is open, fill a NEW value for it, and save: expect the
   alert to name the second attribute and `"Sofas"`, and not the first; the "Not used by Sofas" box
   lists both values with exactly one marked "Refused"; the second attribute's field is gone; and
   the product holds no value for it.

The admin's local `befafb0` (ADM-02) makes exactly this change, along with the box's words (a stored
value is kept on save but blocks publishing; a new one is refused). It has not run against a real
stack yet: `npm run e2e:real` proves it.

## 8. Open asks

The register is [`docs/BC_REGISTER.md`](../BC_REGISTER.md). Phase 3 closed BC-40, BC-41 and BC-42
(`2eda63d`: the attention queue's shared type, its order ids and the money-check units; section 4).
BC-45 (a customer's addresses, group membership, wishlists and status history, ADM-38's asks) moved
to Phases 4–5 (D5; lead decision D1).

- **AG-1** (customers in the admin): the API is done (`fc5f5e2`): `GET /admin/customers`,
  `GET /admin/customers/{id}` and `POST /admin/customers/{id}/status`, which ends the customer's
  sessions when it blocks; section 3 has the screen's words. The admin builds the "Customers"
  screen in its final prompt.
- **AG-2** (the "Cancel order" dialog): closed by `3fab82c`. Cancelling returns the order's units,
  so "The order stops, its stock is released" is now true; section 3's `3fab82c` row has the
  admin's words for the `RETURNED` reservation status.
- **AG-3** (the storefront's real-stack proofs): `local-stack/stack.ps1` starts the API with
  `DEV_OUTBOX_ENABLED=true` and the `INTERNAL_SSR_TOKEN` from the storefront's `.env.local`, as it
  already reads `CLEARWOOD_REVALIDATE_SECRET`.
- **AG-4** (the local stack runs the jobs): since Phase 3 the API runs no timers (A-028); the
  scheduled jobs (payment reconciliation, refund verification, checkout-session expiry, the listing
  reconciler) run in `clearwood-worker`. Give `local-stack/stack.ps1` a `worker` command that runs
  `npm run dev:worker --workspace backend` beside the API, or set `JOBS_IN_PROCESS=true` in the
  environment of the API it starts (development only; production refuses it). Without either, price
  windows stop refreshing the listing index locally.

Your risk register (`docs/CURRENT_STATE.md` §5) in the backend's `docs/AUDIT.md`:

| Admin risk                    | Backend id | Where it stands                                                                                                                      |
| ----------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| F9 (no customer directory)    | AG-1       | the API is done (`fc5f5e2`); the screen is the admin's final prompt                                                                  |
| F14-db (old category links)   | BC-22      | done (`fc67b3e`): `npm run catalog:backfill-category-attributes --workspace backend` lists the missing links, `-- --apply` adds them |
| S3 (OpenAPI debt)             | A-155      | the debt is pinned at 139 (`585c22d`), all of it admin routes; the burn-down is Phase 8                                              |
| S2 (permissions, no endpoint) | A-175      | Phases 4–5 (H3, lead decision D7: the three exports are built); `order.customer.block` already guards the AG-1 status route          |
| C4 (unversioned writes)       | A-170      | Phases 4–5 (F4)                                                                                                                      |
| C5 (writes not audited)       | A-128      | Phases 4–5 (H1)                                                                                                                      |
| C7 (pincode ranges)           | A-152      | Phases 4–5 (B6)                                                                                                                      |
| C8 (shipping tax class)       | A-171      | Phases 4–5 (F3)                                                                                                                      |
| C9 (clean-up dry run)         | A-172      | Phases 4–5 (E3, with the detach itself, A-051)                                                                                       |
| C10 (reads that write)        | A-066      | Phase 7                                                                                                                              |
| E1 (enquiry quote, history)   | A-173      | waits for a product decision                                                                                                         |
| admin-created orders          | A-174      | waits for a product decision                                                                                                         |

## 9. The local stack

`local-stack/compose.yaml` starts Redis with `--maxmemory-policy allkeys-lru`. Production runs
`noeviction` (A-176; section 6): switch the local stack to `noeviction` so local runs behave like
production. The backend's `npm run preflight` reports any other policy and refuses it only when
`NODE_ENV=production`.

The scheduled jobs need a runner (AG-4): `npm run dev:worker --workspace backend`, or
`JOBS_IN_PROCESS=true` for the API. `npm run job --workspace backend -- <name> --force` runs one
job once (the names are in the backend's `infra/README.md`).

## 10. Backend branches that are not `main`

`work/phase1-2` and `phase2` (earlier sessions, never pushed) are left for the lead to delete:
`075a02c` (A-030) was carried into Phase 3 - the order screen's status change can no longer end an
order (section 4) - and `db3b51f` is superseded by `3fab82c`. Never pin either.
