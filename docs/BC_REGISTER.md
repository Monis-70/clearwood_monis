# Cross-repo asks — the one register (BC, AG)

Every ask one ClearWood repository makes of another, under one id that means one thing (AUDIT
A-157). `BC-n` is an ask of the backend; `AG-n` is a gap in the admin (raised by the storefront,
which found it). The clients link here instead of keeping their own lists; an ask that has no row
here is not tracked.

**Rules.** Ids are never reused or renumbered. A new ask takes the next free number. A backend
commit that closes an ask sets its row to `DONE` with that commit (`(this commit)` until the next
commit fills the hash in, as in `docs/CONTRACT_CHANGES.md`); the contract change itself is a row in
`docs/CONTRACT_CHANGES.md` and in the client handoffs (`docs/handoff/`).
`tests/contract-registers.test.ts` checks the ids and the columns.

**Statuses.** `DONE` — shipped by the closing commit. `OPEN` — accepted, owned by the phase named.
`DECISION` — waiting for a product decision by the lead; no phase until then.

| Id    | Ask                                                                                                                                   | Owner repo                                                   | Status   | Closing commit | Phase                                                             |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | -------- | -------------- | ----------------------------------------------------------------- |
| BC-1  | Absolute URLs for every CMS media object and source                                                                                   | backend                                                      | DONE     | `68c8f36`      | before Phase 0                                                    |
| BC-2  | `hoverImage` and the `SQUARE` rendition on product cards (BC-2b is the `SQUARE` half)                                                 | backend                                                      | DONE     | `1a4a276`      | before Phase 0                                                    |
| BC-3  | Resolve id-only public media into images (FAQ/help icons and `seo.og_default_media_id` stay id-only: BC-16)                           | backend                                                      | DONE     | `12defef`      | before Phase 0                                                    |
| BC-4  | A navigation category item links to `/{slug}`, where the sitemap lists it                                                             | backend                                                      | DONE     | `24e83fa`      | Phase 2 (A-104)                                                   |
| BC-5  | Trusted server renders (`INTERNAL_SSR_TOKEN` on a loopback socket skip the global limiter) and per-shopper limiter keys               | backend                                                      | DONE     | `bf6e12c`      | Phase 2 (A-058; A-019 in `c3e6775`)                               |
| BC-6  | The sitemap lists live pages only                                                                                                     | backend                                                      | DONE     | `0904305`      | Phase 2 (A-103)                                                   |
| BC-7  | `private` and `Vary` on personalised and device-chosen answers                                                                        | backend                                                      | DONE     | `10c3e77`      | Phase 2 (A-102)                                                   |
| BC-8  | `device=ALL` with `deviceVisibility` on every rendered block (optional)                                                               | backend                                                      | DONE     | `97a75cd`      | Phase 2                                                           |
| BC-9  | `OrderDto.cancellable` and `cancelBlockedReason` (optional)                                                                           | backend                                                      | DONE     | `3fab82c`      | Phase 2                                                           |
| BC-10 | Editable list settings such as `site.usp_lines`                                                                                       | backend                                                      | DONE     | `07dadb5`      | before Phase 0                                                    |
| BC-11 | Category tree and landing tiles carry renditions up to `LARGE` (`treeTile`; `LARGE` in `categoryTile`), as 02B asked                  | backend                                                      | DONE     | `5a78af0`      | Phase 2 (A-104)                                                   |
| BC-12 | `listingCount` on tree nodes and landing children                                                                                     | backend                                                      | DONE     | `f7cb1a9`      | Phase 2 (A-104)                                                   |
| BC-13 | The backend calls the storefront's revalidation after an admin write (residual: stale public settings, A-146)                         | backend                                                      | DONE     | `e591889`      | before Phase 0                                                    |
| BC-14 | Focal-point slot renditions                                                                                                           | backend                                                      | DECISION | —              | —                                                                 |
| BC-15 | A production guard for media and sitemap URLs                                                                                         | backend                                                      | OPEN     | —              | Phase 7 (A-136)                                                   |
| BC-16 | Logo, favicon, and resolved Open Graph, FAQ and help icons                                                                            | backend                                                      | DECISION | —              | —                                                                 |
| BC-17 | A customisation enquiry form key on a live surface                                                                                    | backend                                                      | DECISION | —              | —                                                                 |
| BC-18 | Move gallery photos across roles                                                                                                      | backend                                                      | DECISION | —              | —                                                                 |
| BC-19 | CMS pages resolve through the page resolver                                                                                           | backend                                                      | DONE     | `d75b0f7`      | before Phase 0 (regression test: `cms-resolve-selection.test.ts`) |
| BC-20 | Rendered blocks honour their product and category selections                                                                          | backend                                                      | DONE     | `d75b0f7`      | before Phase 0 (regression test: `cms-resolve-selection.test.ts`) |
| BC-21 | Search suggestions carry the `THUMB` rendition, not the original upload                                                               | backend                                                      | DONE     | `2c9ff81`      | before Phase 0 (regression test: `search.test.ts`)                |
| BC-22 | Backfill the category-attribute links a pre-F14 database lacks                                                                        | backend                                                      | DONE     | `fc67b3e`      | before Phase 0 (regression test: `seed-publish-gate.test.ts`)     |
| BC-23 | Republishing keeps the publication date                                                                                               | backend                                                      | DONE     | `b358026`      | before Phase 0 (regression test: `republish-date.test.ts`)        |
| BC-24 | The cart version moves on every change and `If-Match` guards cart writes                                                              | backend                                                      | DONE     | `bf82c0b`      | before Phase 0 (regression test: `cart-api.test.ts`)              |
| BC-25 | `autoFix` names a coupon it dropped (`droppedCoupon`)                                                                                 | backend                                                      | DONE     | `bf82c0b`      | before Phase 0 (regression test: `cart-api.test.ts`)              |
| BC-26 | The cart-merge report in the sign-in answer (login, register, OTP verify)                                                             | backend                                                      | OPEN     | —              | Phase 2 (C9)                                                      |
| BC-27 | Customer sessions: list them (the current one flagged), end one, end the others                                                       | backend                                                      | OPEN     | —              | Phase 2 (C10)                                                     |
| BC-28 | A development-only outbox of the `log` mail and OTP drivers' messages                                                                 | backend                                                      | OPEN     | —              | Phase 2 (C12)                                                     |
| BC-29 | Close my account, with re-authentication                                                                                              | backend                                                      | OPEN     | —              | Phase 2 (C11)                                                     |
| BC-30 | `orderNumber` on `CheckoutSessionDto`                                                                                                 | backend                                                      | DONE     | `bc5b092`      | Phase 2 (C1)                                                      |
| BC-31 | A guest checkout without an email or a phone is refused: 422 `CONTACT_REQUIRED`                                                       | backend                                                      | DONE     | (this commit)  | Phase 2 (C2, A-026)                                               |
| BC-32 | A named limiter on `GET /track/shipments/{awb}`                                                                                       | backend                                                      | OPEN     | —              | Phase 2 (C3)                                                      |
| BC-33 | `PATCH /checkout/{id}` checks serviceability; init validates the cart against the new address's pincode                               | backend                                                      | OPEN     | —              | Phase 2 (C4)                                                      |
| BC-34 | The customer shipments and documents routes agree with the shared types                                                               | backend                                                      | OPEN     | —              | Phase 2 (C5)                                                      |
| BC-35 | An admin-set assisted-order enquiry form (`checkout.assisted_enquiry_form`) in the public settings                                    | backend                                                      | OPEN     | —              | Phase 2 (C8)                                                      |
| BC-36 | `customerNote` stored from init and `PATCH`, on `CheckoutSessionDto`, copied to the order                                             | backend                                                      | DONE     | `795eb82`      | Phase 2 (C6)                                                      |
| BC-37 | `methods[].unavailableCode` on the checkout session                                                                                   | backend                                                      | DONE     | `7cc19f1`      | Phase 2 (C7)                                                      |
| BC-38 | A typical delivery estimate in the public settings (`shipping.typical_eta_days`)                                                      | backend                                                      | OPEN     | —              | Phase 2 (C8)                                                      |
| BC-39 | Export the CMS, content and settings DTOs from `shared` (storefront D13 called this "BC-11"; BC-11 is the tile renditions)            | backend                                                      | OPEN     | —              | Phase 8 (A-151)                                                   |
| AG-1  | Customers in the admin: find, view, block and unblock (blocking ends the customer's sessions)                                         | backend (API, Phase 2 C13); admin (screen, its final prompt) | OPEN     | —              | Phase 2 (C13, the API)                                            |
| AG-2  | The admin's "Cancel order" dialog says the stock is released; cancelling now returns the order's units, so the words are true (A-039) | backend                                                      | DONE     | `3fab82c`      | Phase 2                                                           |

## Where each ask was raised

All paths are in `frontend_clearwood/docs/`.

- BC-1 to BC-3, BC-10: `prompts/02A-backend-media-contract.md`.
- BC-4 to BC-9, BC-11, BC-12: `prompts/02B-backend-urls-seo-limits.md`.
- BC-13 to BC-16: `PRODUCTION_REVIEW.md`.
- BC-17, BC-18: `DECISIONS.md` D36 and D34.
- BC-19 to BC-25: `DECISIONS.md` D39 to D53.
- BC-26 to BC-29 and AG-1: `DECISIONS.md` D55 to D57 (first written in
  `prompts/10-auth-account.md:117-139`).
- BC-30 to BC-37 and AG-2: `DECISIONS.md` D58 to D63 (listed together under "The gaps Prompt 11
  records").
- BC-38: `DECISIONS.md` D68 (UX_AUDIT_12 finding 25).
- BC-39: `DECISIONS.md` D13, where it was called "BC-11"; it has its own id here (AUDIT A-157).
