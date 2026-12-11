# ClearWood backend — production audit (Phase 0)

> **What this is.** A severity-ranked list of every defect, risk and gap found in the backend before
> the production-grade program starts. It changes no behaviour; it is the work list for Phases 1–8.
>
> **Snapshot.** Branch `main` at **`bf82c0b`** (clean tree), 2026-12-04. Every `file:line` below
> refers to that commit — open a reference with `git show bf82c0b:<path>` once later commits have
> moved the lines. Paths are repository-relative.
>
> **Ownership.** An item is closed only by a commit that carries a test which fails without the fix
> (PROJECT_CONTEXT §23 applies to that test). The closing commit and the test are recorded against
> the id in the phase report.
>
> **Status.** Phase 1 (2026-12-05) closed A-001 – A-010, A-016, A-017 and the gate repairs A-160
> and A-161: §8 lists the commit and the failing-first test for each. Raising the coverage of the
> modules Phase 1 touched surfaced A-162 – A-169 (and additions to A-012, A-040, A-066 and A-097);
> they are open and planned in the phases the index shows.

---

## 1. How the audit was done

| Thread                                                       | Method                                                                                                                                                                                                                                                                                                   | Evidence produced                       |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| Security (OWASP ASVS L2)                                     | read every auth, session, CSRF, CORS, upload, webhook and storage path; read-only probes (`GET`/`HEAD`/`OPTIONS`) against the local API on `:7181`                                                                                                                                                       | 29 findings, 40+ controls verified      |
| Orders, checkout, payments, refunds, documents               | traced each money path end to end; Razorpay behaviour checked against the official docs (URLs in Appendix I); arithmetic re-computed with the same functions                                                                                                                                             | 35 findings, 169 quotes machine-checked |
| Fulfilment, shipping, returns, cart, catalog and CMS publish | traced every state machine and write path; Shiprocket behaviour checked against `apidocs.shiprocket.in`                                                                                                                                                                                                  | 41 findings                             |
| Data layer                                                   | `EXPLAIN` / `EXPLAIN ANALYZE` of the 30 hottest statements against MySQL 8.0.46 with seeded data (SQL captured from Prisma's own query log, read-only guard on every statement); schema ⇄ migration ⇄ `information_schema` diff; AST scans for awaits in loops, unbounded `findMany`, transaction bodies | 25 findings, Appendix B                 |
| Reliability, observability, architecture                     | outbound-call and job inventory; every admin write route traced to an audit call; import-graph cycle detection; dead-export scan                                                                                                                                                                         | 30 findings, Appendices C–E             |
| API quality and client integration                           | the live Express route inventory (438 routes) joined with `/openapi.json`, `docs/openapi-debt.json`, both client endpoint registries (storefront 73 routes, admin 289) and `docs/api/*.http`                                                                                                             | 21 findings, Appendix F                 |
| Gates and dependencies                                       | every quality gate run on the untouched tree; `npm audit` with per-package reachability                                                                                                                                                                                                                  | Section 2, Appendix G                   |

Overlapping reports were merged: one root cause is one id, with every place it shows up listed under
it. Findings that could not be proven are marked **SUSPECTED** and say what is unverified.

### Severity

|        | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **P0** | A security vulnerability (account takeover, authorization bypass, exposure of customer data), data loss, or a **money error**: a wrong amount charged, refunded or discounted, money moved twice, money kept or lost without a record, or a unique made-to-order piece sold twice. Every P0 is fixed before its switch can be turned on: the LIVE ones, A-016 and A-017 in Phase 1; the Razorpay ones (A-011 – A-015, A-018) first in Phase 3. |
| **P1** | A correctness or availability defect without a direct money or security effect (wrong or stuck state, a broken gate, an outage amplifier), or a security weakness that needs a precondition such as XSS elsewhere or a privileged attacker.                                                                                                                                                                                                    |
| **P2** | Performance, maintainability, missing documentation or observability, defence in depth.                                                                                                                                                                                                                                                                                                                                                        |

| Reach      | Meaning                                                                                                                                                                                                                                                                                |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **LIVE**   | Reachable in the configuration production runs today: cash on delivery only, `SHIPPING_DRIVER=manual`, Razorpay and Shiprocket switched off, customer returns frozen.                                                                                                                  |
| **LATENT** | Reachable the moment an on-hold switch is turned on (`RAZORPAY_ENABLED`, `SHIPROCKET_ENABLED` + `SHIPPING_PROVIDER_VERIFIED`, `FEATURE_CUSTOMER_RETURNS`, a scheduled job) or under the precondition stated in the item. A LATENT P0 must be fixed before its switch can be turned on. |

---

## 2. Baseline (before any change)

| Gate              | Command                                                                                                                                    | Result                                                                                                                                                              |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Typecheck         | `npm run typecheck`                                                                                                                        | **FAIL** — `shared` and `backend` pass, then `--workspace frontend/web` does not exist ("No workspaces found") → [A-056](#a-056)                                    |
| Lint              | `npm run lint`                                                                                                                             | PASS, 0 problems                                                                                                                                                    |
| Format            | `npx prettier --check . --end-of-line auto`                                                                                                | **FAIL**, 86 files (41 `backend/src`, 25 `backend/tests`, 6 `backend/prisma/seed`, 4 `shared/src`, 10 others) → [A-145](#a-145)                                     |
| Tests             | `admin_clearwood\local-stack\stack.ps1 backend-test` (MySQL 8 on `127.0.0.1:3317`)                                                         | PASS — 79 files passed, 7 skipped (86); **1,179 tests passed**, 37 skipped (1,216); 266 s. The skipped files are the opt-in Redis, benchmark and measurement suites |
| Coverage          | the gate asks for at least 85 % of lines in every module a phase touches                                                                   | **NOT MEASURABLE** — no coverage provider is installed → [A-159](#a-159)                                                                                            |
| Repository guards | `npm run check:secrets`, `check:stock`, `check:seed-dates`                                                                                 | PASS — nothing secret tracked; `stockQty` written only by `inventory.service`; 53 seed files time-anchored                                                          |
| Production config | `npm run check:production` with a generated production-like environment (`NODE_ENV=production`, random 64-character secrets, nothing real) | PASS — but it inspects placeholder secrets only → [A-136](#a-136). Against the developer `backend/.env` it fails by design (8 placeholders)                         |
| Preflight         | `npm run preflight` with the local-stack environment                                                                                       | **FAIL** — 8 of 9 checks pass; "case-sensitive columns are collated utf8mb4_bin" counts 46 against a hard-coded 45 → [A-057](#a-057)                                |
| Dependencies      | `npm audit`                                                                                                                                | 33 advisories (5 critical, 13 high, 15 moderate), triaged in Appendix G → [A-024](#a-024), [A-143](#a-143), [A-144](#a-144)                                         |
| Contracts         | each client's manifest against `shared/src`, hashed the way the clients hash (CRLF→LF)                                                     | storefront pinned to `bf82c0b`: in sync. Admin pinned to `e37609f`: `types/cart.ts` differs (BC-24/BC-25, additive) → [A-157](#a-157)                               |

---

## 3. Summary

|                                                     | P0     | P1     | P2      | Total   |
| --------------------------------------------------- | ------ | ------ | ------- | ------- |
| Security and authentication                         | 3      | 8      | 29      | 40      |
| Orders, checkout, payments, refunds, documents      | 13     | 15     | 22      | 50      |
| Fulfilment, shipping, returns                       | 1      | 10     | 14      | 25      |
| Cart, catalog, CMS                                  | 0      | 5      | 28      | 33      |
| Data layer                                          | 1      | 0      | 22      | 23      |
| Reliability, observability, operations              | 0      | 5      | 17      | 22      |
| Architecture, API quality, contracts, documentation | 0      | 3      | 36      | 39      |
| **Total**                                           | **18** | **46** | **168** | **232** |

LIVE P0s (reachable today): A-001 to A-010. LATENT P0s (online payments, Route split): A-011 to A-018.
Phase 1 closes the LIVE P0s plus A-016 and A-017. A-011 – A-015 and A-018 moved to the start of Phase 3
(lead decision, 2026-12-05): they live in the Razorpay driver, webhook, reconciliation and Route split
code that Phase 3 rewrites, and Razorpay stays off (`RAZORPAY_ENABLED=false`) until they are fixed.

### Phase plan

| Phase                                                                                            | Closes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0 — Audit                                                                                        | this document; gate repairs that change no runtime behaviour: A-056, A-057, A-142, A-143, A-145, A-159                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 1 — P0 fixes                                                                                     | A-001 – A-010, A-016, A-017; gate repairs A-160 and A-161 (found during Phase 1)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 2 — Storefront gaps (02B) and contract hygiene                                                   | A-019, A-039 (P1, moved from Phase 5: BC-9 advertises the cancel, which until then kept a confirmed order's units off sale), A-058, A-059, A-102, A-103, A-104, A-147, A-153, A-155, A-157 (+ BC-19 – BC-25 regression tests); A-176 (found by the Phase 2 system design); A-026 (part: BC-31)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 3 — Razorpay, production-complete behind the flag                                                | first A-011 – A-015 and A-018 (P0, moved from Phase 1: Razorpay driver and webhook code this phase rewrites), then A-026 (part: guest COD caps and verification), A-027, A-028 (the worker and the payment jobs), A-029, A-030 (P1, moved from Phase 5 on 2026-12-06 by lead decision D5: it is the admin's P0 ADM-08 and its fix exists), A-031 – A-034, A-036, A-037, A-038 (part: COD collected and offline COD refunds), A-040, A-075, A-076, A-078, A-080, A-083; A-163, A-164 (found during Phase 1); A-180 (found after the Phase 2 deploy); A-188 (found while checking this phase's audit rule)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 4 — Manual fulfilment, LIVE (re-planned 2026-12-08, lead decision D1 (Phases 4–5))               | A-041, A-042, A-043, A-084, A-085, A-087, A-088, A-090, A-185; A-089 (part: the MOCK courier is never seeded active, and never usable, in production); A-166 (part: what manual shipping reaches - a hand-entered AWB, an inactive pickup location, `force` on cancel); A-152 (delivery areas, pulled forward from Phase 8); A-200 (found by the Phases 4–5 B7 helper: staff identity on shopper timelines); A-205, A-206 (found by the B1 – B4 helper, closed in Part B); A-218 (found with the admin's pass 5 asks, closed in Part B). Run together with Phase 5 as "Phases 4–5" (`clearwood-next/07`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 5 — P1 correctness and reliability                                                               | every remaining P1 except those moved to Phase 10; A-077, A-079, A-081, A-082, A-092 – A-101, A-105, A-114, A-116, A-121, A-129, A-132, A-146, A-150; A-165, A-167, A-168 (found during Phase 1); A-179 (found during Phase 2); A-028 (part: cart clean-up with A-051, purges with A-114, which also purges A-026's COD guard rows) left by Phase 3; A-182, A-183, A-186, A-187 (found by the Phase 3 bug-class sweep); A-189 (found during Phases 4–5, Part A); A-191 (found by A7's sweep); A-195 (part: the limits, found by the Part A sweep); A-201 (found by A8); A-202 (found by A8, closed in Part A with the guest purge); A-209, A-210 (Part C), A-212 (Part D), A-216 (F4) (found by the Part B sweep); A-219 (closed in Part C), A-220 (Part C) (found by the helper fixing the C1 – C3 review); A-223 (Part D) (found by the helper for A-212 and BC-76); A-228 (Part F), A-232 (Part D) (found by the D5/D6 helper). Pulled forward by lead decision D1 (Phases 4–5), because the clients' UI needs them: A-074, A-128, A-178 (from Phase 7); A-106, A-115, A-151, A-169, A-170, A-171, A-172, A-175 (from Phase 8); BC-39, BC-44, BC-45 |
| 6 — Performance and scalability                                                                  | A-107 – A-113, A-117 – A-120, A-122, A-130, A-131, A-135; A-177 (found by the Phase 2 system design); A-204 (found by the Phases 4–5 D1 helper); A-207, A-208 (found by the review of Phases 4–5 B1 – B4); A-227 (found by the D5/D6 helper)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 7 — Observability, operations, security hardening                                                | A-060 – A-072, A-124 – A-127, A-133, A-134, A-136, A-144, A-162 (found during Phase 1); A-190 (found during Phases 4–5); A-203 (found by the Phases 4–5 D1 helper: decide with the SMS provider, before OTP sign-in goes live); A-214 (found by the Part B sweep); A-226 (found by the D2 helper); A-231 (found by the D5/D6 helper; LEAD INPUT: what an audit row may record); A-026's remaining guest verification (switching `payment.cod.guest_verification` to OTP once A-134 ships an SMS driver) is not needed: owner decision O1. A-074, A-128 and A-178 moved to Phase 5 (lead decision D1, Phases 4–5)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 8 — API completeness, docs, handoff, P2 cleanup                                                  | A-073, A-123, A-137 – A-141, A-148, A-149, A-154, A-156, A-158; A-184 (found by the Phase 3 bug-class sweep); A-193, A-194, A-195 (rest: one `details` shape), A-196 – A-198 (found by the Phases 4–5 Part A sweep); A-199 (found by the B7 helper); A-213, A-215, A-217 (found by the Part B sweep); A-221 (found by the C1 – C3 helpers; LEAD INPUT: what an exchange records); A-224, A-225 (found by the helper for A-212 and BC-76); A-229, A-230 (found by the D5/D6 helper); A-184 gains the template build race (found by the lead, Phases 4–5). A-106, A-115, A-151, A-169 – A-172 and A-175 moved to Phase 5, A-152 to Phase 4 (lead decision D1, Phases 4–5)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 9 — Razorpay go-live (new, lead decision D1 (Phases 4–5))                                        | the owner's account, KYC and keys; Phase 3's test-mode rehearsal; live webhooks; the Route split (`SPLIT_ENABLED`, the secondary linked account, split rules in the admin, transfers and reversals proved in test mode); the storefront's Prompt 15 and the admin's integrations pass; A-192 (found during Phases 4–5); A-211 (found by the Part B sweep)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 10 — Shiprocket, production-complete behind its flags (new, lead decision D1 (Phases 4–5); last) | A-044, A-045, A-046, A-086, A-091, A-181 (each reachable only through the Shiprocket driver, a courier provider call or the courier webhook: checked against its Evidence on 2026-12-08 - the manual path, `manualAwb`, returns before any provider call); A-166 (rest: courier quotes, `courierStrategy`, `courierId`, the operation statuses); A-089 (rest: the courier webhook route and the leased poller); A-028 (part: tracking polls) left by Phase 3. A-222 (found by the Phases 4–5 C4 helper: a document writer that stores neither its PDF nor its data). A-038's courier COD remittance, also left by Phase 3, is not needed: owner decision O1                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

A-173 and A-174 wait for a product decision by the lead (`docs/BC_REGISTER.md` status `DECISION`);
they have no phase until then. A-026's staff-confirmed COD hold is waived by lead decision D2
(Phase 3) and has no phase unless the owner revisits it.

Order from 2026-12-08 (lead decision D1, Phases 4–5): everything except the integrations first - Phases 4 and 5 together, then 6, 7 and 8 - and the integrations last: Phase 9 (Razorpay) and Phase 10 (Shiprocket).

### Lead decisions for Phases 4–5 (2026-12-08)

Cited as "lead decision Dn (Phases 4–5)" wherever they apply; the brief is `clearwood-next/07-BACKEND-PHASES-4-5-PROMPT.txt`.

| Id  | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | The re-plan above: Phase 4 is manual fulfilment (LIVE), Phase 10 is Shiprocket and Phase 9 the Razorpay go-live, both last; A-074, A-106, A-115, A-128, A-151, A-152, A-169 – A-172, A-175, A-178 and BC-39, BC-44, BC-45 are pulled forward because the clients' UI needs them.                                                                                                                                                                                                                                                                                                                                                                                 |
| D2  | Returns stay staff-operated (PROJECT_CONTEXT §22; `FEATURE_CUSTOMER_RETURNS=false`, the shopper's return routes 404). Staff raise a return (A-047) after the customer calls or writes; pickup is arranged outside the system and the return records who collects and when; a COD order is refunded offline (the payout reference recorded), an online one to source once Razorpay is live; no store credit. The shopper's order detail gains a read-only, shopper-safe `returns` summary.                                                                                                                                                                        | done `737f3f7`, `cb04868`, `96e4520`, `f9ef5dd`, `1ab5ca7` (A-021)                                                                              |
| D3  | CMS pages get a draft and a published version (A-052 with A-074): the editable rows are the draft; publish validates it, snapshots it into a PageRevision and points the page at it; schedule freezes the snapshot when scheduled; every public read uses only the live published revision; a draft slug change moves the live URL only on publish (with a redirect) and is reserved meanwhile; `hasUnpublishedChanges`, Discard changes, restore-to-draft through the sanitiser; pruning keeps the live and scheduled revisions; media usage counts the draft and every live or scheduled snapshot; the migration snapshots every PUBLISHED and SCHEDULED page. | done `4d3c12b`, `8798769` (A-182)                                                                                                               |
| D4  | The outbox (A-129): an `OutboxEvent` row written with the business write (`outbox.enqueue(tx, …)`), one delivery path for the API (after the response, time-boxed, never worker-only topics) and the `outbox-drain` job (leased claim, fenced acknowledgement, back-off with jitter, DEAD plus an attention entry after a bounded number of attempts); handlers idempotent by key. The order follow-up (`Order.followUpAt`) stays the order's own outbox; the in-process bus survives only as a "drain now" hint.                                                                                                                                                |
| D5  | Sign-in throttling (A-020): a failure never ends a session; per (account, client) cooldowns of 1, 2, 4 … 15 minutes after each 5 failures, the decision and the counter one atomic statement, the level decaying after 24 h; no account-wide lock (an attention entry when failures come from more than 10 clients in an hour); per-requester OTP budgets; audit rows and error logs from level 3; a SUPER_ADMIN or `npm run auth:clear-lock` clears a throttle; thresholds are env values.                                                                                                                                                                      | done `3db5fae` (BC-61), `d35ff5a` (BC-50), `06a69de`, `6f8a9e7`, `93278cd` (BC-45)                                                              |
| D6  | Discount rules (A-167): CART-scope rules and FREE_SHIPPING are implemented; `appliedRuleIds` lists only rules that matched; no rule that cannot work is stored.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | done `085f28d`, `9dfe63f`, `efe45e1` (A-179); migration `20261211174900_enquiry_erasure`                                                        |
| D7  | A-212 (two proofs of one unproven account); the storefront's first-password ask BC-76                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | done `e4995e1`, `d5dbce0`, `2c170f5` (A-212 and its class), `c8ad8c9`, `4fc2566` (BC-76), `509f080`, `40bb912` (BC-76's class); A-223 `af99eaf` |
| D7  | Exports (A-175): customers, enquiries and the audit log as streamed, filtered, capped (422 `EXPORT_TOO_LARGE`), audited and rate-limited CSV with only what the list screens show.                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| D8  | Enquiries and erasure (A-179): closed enquiries are anonymised 24 months after their last change by a leased job, and at account closure; `SearchQueryLog` gets a `customerId` index and closure removes or anonymises the customer's rows.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| D9  | Renditions (storefront D76): new WebP-only labels for full-bleed slots (at least 1920 px, 2560 when the source allows) and a larger mobile one (about 1080 px), generated on upload and by a leased backfill job; a hero slide's optional portrait `mobileMediaId`.                                                                                                                                                                                                                                                                                                                                                                                              |
| D10 | Allowed actions (UX-03): every order, shipment and return DTO in the admin carries `allowedActions`, computed from the transition tables the services enforce.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| D11 | Local jobs: `start-local-api.ps1` sets `JOBS_IN_PROCESS=true`, so every local API hosts the jobs until the admin's AG-4; production still refuses it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| D12 | Long work and compatibility: existing routes keep their status codes and shapes; the job form (`POST`/`GET /api/v1/admin/jobs`, `GET /api/v1/admin/jobs/{id}`, one `JobStatus` shape) is additive; older synchronous routes stay, deprecated until the admin's final pass (Phase 8).                                                                                                                                                                                                                                                                                                                                                                             |

### Owner decision O1 (2026-12-09): no cash on delivery

The shop will not offer cash on delivery. It takes online payment only (Razorpay, Phase 9), so it
opens for orders once Phase 9 and the storefront's Prompt 15 are live
(`clearwood-next/07A-BACKEND-NO-COD-MESSAGE.txt`). Cited as "owner decision O1".

- Nothing new is built for cash on delivery: no feature, setting, word, email, job, report,
  attention row or test.
- What exists for it stays exactly as it is: Phase 3's and Phases 4–5's COD code and tests are not
  deleted, refactored or renamed. COD stays switched on on the local stack, where both clients'
  `e2e:real` place their orders through it until Phase 9 moves them to the Razorpay mock. A helper
  commit written before O1 whose only purpose is COD is not landed (`f0aa060`, recorded under A-090
  in §8); a commit that also serves online orders lands as written.
- Open items reachable only through cash on delivery are "not needed: owner decision O1": A-026's
  remaining guest verification (was Phase 7), A-038's courier COD remittance (was Phase 10), and the
  admin's ask that the seeded ORDER_MANAGER role hold `payment.cod.collect` (admin pass 5, 07C).
  Every other open item was checked against its Evidence on 2026-12-09 and also reaches online
  orders, so it keeps its phase.
- A return's refund (lead decision D2) goes back to source once Razorpay is live; refunds of COD
  orders keep what Phase 3 built.
- Go-live has no cash-on-delivery stage: `payment.cod.enabled` is switched off before opening (admin
  → Payment settings); a fresh install sets `COD_ENABLED=false` in `backend/.env`, which seeds that
  setting (`backend/src/config/env.ts:391`, `backend/prisma/seed/30-payment-settings.ts:39`). The
  code's defaults stay as they are.

---

## 4. Index

| Id              | Sev | Reach  | Title                                                                                                                                                              | Phase |
| --------------- | --- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----- |
| [A-001](#a-001) | P0  | LIVE   | Unverified identifiers own customer accounts; OTP sign-in hands the real owner an account the attacker still controls                                              | 1     |
| [A-002](#a-002) | P0  | LIVE   | The OTP attempt cap is a read-modify-write: concurrent guesses brute-force a code                                                                                  | 1     |
| [A-003](#a-003) | P0  | LIVE   | A double-submitted checkout creates two orders; the `Idempotency-Key` claim race falls through to the handler                                                      | 1     |
| [A-004](#a-004) | P0  | LIVE   | Checkout prices a coupon that is no longer eligible (minimum spend, window, active flag)                                                                           | 1     |
| [A-005](#a-005) | P0  | LIVE   | Coupon limits are not enforced where money is committed (double release, confirm-after-release, per-customer, guests, first order)                                 | 1     |
| [A-006](#a-006) | P0  | LIVE   | Cart add with a `variantId` accepts arbitrary option-value ids, which are priced and copied onto the order                                                         | 1     |
| [A-007](#a-007) | P0  | LIVE   | The COD amount is pinned to the first parcel when it is drafted: ₹0 or twice the amount is collected                                                               | 1     |
| [A-008](#a-008) | P0  | LIVE   | A structural re-seed rewrites admin-owned money and logistics configuration                                                                                        | 1     |
| [A-009](#a-009) | P0  | LIVE   | Tax invoices and credit notes are downloadable without authentication from `/media`                                                                                | 1     |
| [A-010](#a-010) | P0  | LIVE   | Confirmation frees the reservation before it decrements stock (oversell window), and a failed decrement is swallowed                                               | 1     |
| [A-011](#a-011) | P0  | LATENT | The Razorpay driver re-sends refund, transfer and reversal POSTs after timeouts with a header Razorpay does not honour                                             | 3     |
| [A-012](#a-012) | P0  | LATENT | Webhook de-duplication ignores `x-razorpay-event-id`; distinct events in the same second are dropped as duplicates                                                 | 3     |
| [A-013](#a-013) | P0  | LATENT | Refund webhooks are read against the payment entity; refund status regresses; a failed refund is never compensated                                                 | 3     |
| [A-014](#a-014) | P0  | LATENT | A failed first payment attempt fails the order; the customer's successful retry is captured and dropped                                                            | 3     |
| [A-015](#a-015) | P0  | LATENT | Reconciliation expires orders that Razorpay reports as `paid`                                                                                                      | 3     |
| [A-016](#a-016) | P0  | LATENT | Money captured for a closed or released order is kept with no refund; a late capture revives an order without its holds                                            | 1     |
| [A-017](#a-017) | P0  | LATENT | The same units can be refunded twice; completing a return twice restocks and refunds twice                                                                         | 1     |
| [A-018](#a-018) | P0  | LATENT | Route split: ambiguous transfers are recorded FAILED and never reconciled, retries can pay a partner twice, failed reversals block later refunds                   | 3     |
| [A-019](#a-019) | P1  | LIVE   | Credential rate-limit keys reset per request (decoy field, whitespace, IPv6); change-password is unthrottled                                                       | 2     |
| [A-020](#a-020) | P1  | LIVE   | Progressive lockout is a permanent, session-killing denial-of-service lever                                                                                        | 5     |
| [A-021](#a-021) | P1  | LIVE   | Realm isolation is not enforced at the origin layer: the storefront origin gets credentialed CORS on `/api/v1/admin`                                               | 5     |
| [A-022](#a-022) | P1  | LIVE   | Production safety hinges on `NODE_ENV`, which defaults to `development` (fail-open)                                                                                | 5     |
| [A-023](#a-023) | P1  | LIVE   | A User-Agent longer than its column breaks login and checkout and drops audit and login-attempt rows                                                               | 5     |
| [A-024](#a-024) | P1  | LIVE   | Runtime dependencies with advisories reachable from requests: body-parser, sharp, sanitize-html                                                                    | 5     |
| [A-025](#a-025) | P1  | LIVE   | Anonymous cart writes persist unbounded `customization` JSON                                                                                                       | 5     |
| [A-026](#a-026) | P1  | LIVE   | Guest COD orders confirm instantly and consume stock with no verification or caps                                                                                  | 3, O1 |
| [A-027](#a-027) | P1  | LIVE   | Order placement is not atomic: a failure after the holds strands stock on a DRAFT order that nothing sweeps                                                        | 3     |
| [A-028](#a-028) | P1  | LIVE   | Expiry, reconciliation, refund verification, cart cleanup and tracking polls are never scheduled                                                                   | 3 – 5 |
| [A-029](#a-029) | P1  | LATENT | Payment confirmation cannot be resumed once the payment compare-and-set has won                                                                                    | 3     |
| [A-030](#a-030) | P1  | LIVE   | The admin status endpoint can set REFUNDED, CANCELLED or EXPIRED without moving money or releasing holds                                                           | 3     |
| [A-031](#a-031) | P1  | LATENT | Checkout `verify` treats a valid signature as a captured payment                                                                                                   | 3     |
| [A-032](#a-032) | P1  | LATENT | `payment.authorized` can overwrite a CAPTURED payment back to AUTHORIZED                                                                                           | 3     |
| [A-033](#a-033) | P1  | LATENT | The webhook pipeline has no stale-lock recovery or re-drive, is not 2xx-fast, and replay breaks a live lock                                                        | 3     |
| [A-034](#a-034) | P1  | LATENT | Refund verification is not safe under concurrent runs                                                                                                              | 3     |
| [A-035](#a-035) | P1  | LIVE   | The financial year and tax-document dates are not computed in IST                                                                                                  | 5     |
| [A-036](#a-036) | P1  | LATENT | Credit notes misstate GST                                                                                                                                          | 3     |
| [A-037](#a-037) | P1  | LIVE   | Admin payment settings (COD switch and cap, hold time, capture mode, split, cancellation window) are saved but never read                                          | 3     |
| [A-038](#a-038) | P1  | LIVE   | COD money is never recorded, so delivered COD orders show nothing paid and cannot be refunded                                                                      | 3, O1 |
| [A-039](#a-039) | P1  | LIVE   | Cancelling a confirmed order never returns its stock                                                                                                               | 2     |
| [A-040](#a-040) | P1  | LIVE   | The ledger verifier and reconciliation cannot see most of the money failures above                                                                                 | 3     |
| [A-041](#a-041) | P1  | LIVE   | Shipment and return status writes are read-then-write; the compare-and-set helpers are never called                                                                | 4     |
| [A-042](#a-042) | P1  | LIVE   | Two concurrent shipment creates ship the same units twice                                                                                                          | 4     |
| [A-043](#a-043) | P1  | LIVE   | An RTO_DELIVERED or LOST parcel dead-ends the order                                                                                                                | 4     |
| [A-044](#a-044) | P1  | LATENT | Late or out-of-order courier updates move a shipment backwards                                                                                                     | 10    |
| [A-045](#a-045) | P1  | LATENT | Provider calls are retried blindly: the gateway's VALIDATION hole and the Shiprocket driver's POST retries                                                         | 10    |
| [A-046](#a-046) | P1  | LATENT | The Shiprocket driver contradicts the published API (status codes, cancellation, order payload)                                                                    | 10    |
| [A-047](#a-047) | P1  | LIVE   | No admin route can raise a return while customer returns are off, so the §22 process cannot run                                                                    | 5     |
| [A-048](#a-048) | P1  | LATENT | After a return's refund executes, the order stays RETURN_REQUESTED and `paymentStatus` never moves                                                                 | 5     |
| [A-049](#a-049) | P1  | LIVE   | A trashed product or deleted variant in a cart makes the whole cart, every cart write and checkout answer 404                                                      | 5     |
| [A-050](#a-050) | P1  | LIVE   | CATALOG_ONLY products can never be added to a cart or a wishlist                                                                                                   | 5     |
| [A-051](#a-051) | P1  | LIVE   | Cart cleanup detaches every cart idle for more than 6 h from its owner                                                                                             | 5     |
| [A-052](#a-052) | P1  | LIVE   | Edits to a published CMS page go live immediately, bypassing the publish gate                                                                                      | 5     |
| [A-053](#a-053) | P1  | LIVE   | Database outages, pool exhaustion and transaction timeouts are answered 400 and logged as warnings                                                                 | 5     |
| [A-054](#a-054) | P1  | LIVE   | A full search reindex clears the index first, runs inside the request with no lease, and an interruption leaves search empty                                       | 5     |
| [A-055](#a-055) | P1  | LIVE   | A failed upload poisons media de-duplication: the ghost row is returned as a successful upload forever                                                             | 5     |
| [A-056](#a-056) | P1  | LIVE   | Root npm scripts target the removed frontend workspaces: `typecheck`, `build` and `dev` fail                                                                       | 0     |
| [A-057](#a-057) | P1  | LIVE   | `npm run preflight` hard-codes 45 binary-collated columns; a correct database has 46                                                                               | 0     |
| [A-058](#a-058) | P1  | LIVE   | BC-5: the storefront's SSR token is ignored, so every server render shares one per-IP limit                                                                        | 2     |
| [A-059](#a-059) | P1  | LIVE   | Manual-collection edits in the admin destroy the curated order (no ordered membership read; PUT renumbers)                                                         | 2     |
| [A-060](#a-060) | P2  | LIVE   | Account enumeration through the lockout code, register, OTP request and reset timing                                                                               | 7     |
| [A-061](#a-061) | P2  | LIVE   | Logout-all and password changes leave access tokens alive; refresh sessions have no absolute lifetime                                                              | 7     |
| [A-062](#a-062) | P2  | LIVE   | Email, phone and first-password changes need no re-authentication                                                                                                  | 7     |
| [A-063](#a-063) | P2  | LIVE   | The email-verification token is not bound to the address and forces `status: ACTIVE`                                                                               | 7     |
| [A-064](#a-064) | P2  | LIVE   | The SVG sanitiser is regex-based and bypassable; S3 presigned uploads skip validation and never register a row                                                     | 7     |
| [A-065](#a-065) | P2  | LIVE   | Upload limits: no decoded-pixel cap, 300 MB buffered per request, import buffered before the permission check                                                      | 7     |
| [A-066](#a-066) | P2  | LIVE   | Anonymous write amplification: beacons, votes and `GET /wishlists` write rows; the quote endpoint is a coupon oracle                                               | 7     |
| [A-067](#a-067) | P2  | LIVE   | The idempotency ledger is shared by all guests, ignores path parameters and ignores the principal in its unique key                                                | 7     |
| [A-068](#a-068) | P2  | LIVE   | Production surface: public `/docs` and `/openapi.json`, switchable CSRF, an unused form parser, broad CORP, driver disclosure                                      | 7     |
| [A-069](#a-069) | P2  | LIVE   | Body-parser errors become 500 with an internal hint; P2002 details leak constraint names                                                                           | 7     |
| [A-070](#a-070) | P2  | LIVE   | Logging hygiene: debug by default, unmasked OTP destinations, capability tokens in logged URLs and rate-limit keys                                                 | 7     |
| [A-071](#a-071) | P2  | LIVE   | The safe-link check is bypassed with a backslash (`/\evil.example`)                                                                                                | 7     |
| [A-072](#a-072) | P2  | LIVE   | The password blocklist has 20 entries                                                                                                                              | 7     |
| [A-073](#a-073) | P2  | LIVE   | R2 gaps: seven routes without a params schema, unvalidated queries, a 7-digit pincode, a coerced boolean                                                           | 8     |
| [A-074](#a-074) | P2  | LIVE   | CMS revision restore skips the current sanitiser, writes the redirect before the rename, and blocks are unversioned                                                | 5     |
| [A-075](#a-075) | P2  | LATENT | Tax on successive partial refunds drifts above the line's tax                                                                                                      | 3     |
| [A-076](#a-076) | P2  | LIVE   | CGST and SGST are not computed independently                                                                                                                       | 3     |
| [A-077](#a-077) | P2  | LIVE   | `transition()` lets `context.data` override the target status; history is written outside the compare-and-set                                                      | 5     |
| [A-078](#a-078) | P2  | LATENT | PARTIALLY_REFUNDED is a dead end for fulfilment                                                                                                                    | 3     |
| [A-079](#a-079) | P2  | LIVE   | GST document numbering gaps on failure, and two invoices for one order under concurrency                                                                           | 5     |
| [A-080](#a-080) | P2  | LIVE   | A place replay returns a misleading result; a failed order pins the checkout session                                                                               | 3     |
| [A-081](#a-081) | P2  | LATENT | Return quotes round per unit; return eligibility, concurrency and window gaps                                                                                      | 5     |
| [A-082](#a-082) | P2  | LIVE   | Report date ranges are UTC instants with an inclusive end                                                                                                          | 5     |
| [A-083](#a-083) | P2  | LIVE   | Split persistence reads through the global client inside an interactive transaction (SUSPECTED pool pressure)                                                      | 3     |
| [A-084](#a-084) | P2  | LIVE   | A failed order-status sync after a shipment write is never repaired                                                                                                | 4     |
| [A-085](#a-085) | P2  | LIVE   | Duplicate shipped and delivered emails when two workers derive the same transition                                                                                 | 4     |
| [A-086](#a-086) | P2  | LATENT | No provider-operation reconciliation; non-repeatable failures permanently block a shipment                                                                         | 10    |
| [A-087](#a-087) | P2  | LIVE   | `cancel()` promises CANCELLATION_REQUESTED for OUT_FOR_DELIVERY and UNDELIVERED, but the machine refuses it                                                        | 4     |
| [A-088](#a-088) | P2  | LIVE   | NDRs are never resolved; acting on a stale one asks the courier to return a delivered parcel                                                                       | 4     |
| [A-089](#a-089) | P2  | LATENT | The courier webhook is not mounted, the poller is never scheduled, and the MOCK courier is seeded active in production                                             | 4, 10 |
| [A-090](#a-090) | P2  | LIVE   | Shipment timestamps are processing time; courier dates are parsed in the server's zone                                                                             | 4     |
| [A-091](#a-091) | P2  | LATENT | Shiprocket NDR, AWB, manifest and serviceability mismatches; token memo, `Retry-After`, webhook URL keyword, scan dedupe keys                                      | 10    |
| [A-092](#a-092) | P2  | LIVE   | The cart `If-Match` check is check-then-write                                                                                                                      | 5     |
| [A-093](#a-093) | P2  | LIVE   | Guest-to-customer cart merge is not atomic                                                                                                                         | 5     |
| [A-094](#a-094) | P2  | LIVE   | `hashCustomization` drops nested keys                                                                                                                              | 5     |
| [A-095](#a-095) | P2  | LIVE   | `GET /cart` persists price snapshots, so a price-change warning shows once                                                                                         | 5     |
| [A-096](#a-096) | P2  | LIVE   | The first two simultaneous identical adds give one shopper a 409 (MySQL emulated upsert)                                                                           | 5     |
| [A-097](#a-097) | P2  | LIVE   | Cart line and quantity limits are bypassable                                                                                                                       | 5     |
| [A-098](#a-098) | P2  | LIVE   | The product publish gate is check-then-write, and `publish` accepts a trashed product                                                                              | 5     |
| [A-099](#a-099) | P2  | LIVE   | Product duplicate ignores slug-redirect reservations and is not transactional                                                                                      | 5     |
| [A-100](#a-100) | P2  | LIVE   | Deleting or deactivating the default variant leaves no usable default                                                                                              | 5     |
| [A-101](#a-101) | P2  | LIVE   | CMS "Publish now" keeps a future date; the home page ignores schedule windows; the sitemap omits live scheduled pages                                              | 5     |
| [A-102](#a-102) | P2  | LATENT | BC-7: personalised responses are sent `Cache-Control: public` with no `Vary`                                                                                       | 2     |
| [A-103](#a-103) | P2  | LIVE   | BC-6: the sitemap lists hidden, scheduled and unreachable pages; arbitrary page numbers fill the cache                                                             | 2     |
| [A-104](#a-104) | P2  | LIVE   | BC-4, BC-11 and BC-12 (and optional BC-8, BC-9) are still open                                                                                                     | 2     |
| [A-105](#a-105) | P2  | LIVE   | Trashed PRIMARY images still render on product cards                                                                                                               | 5     |
| [A-106](#a-106) | P2  | LIVE   | Sixteen lists accept `sort`/`order` and ignore them                                                                                                                | 5     |
| [A-107](#a-107) | P2  | LIVE   | The ordering helper's `id ASC` tie-break defeats indexes; `page` has no upper bound                                                                                | 6     |
| [A-108](#a-108) | P2  | LIVE   | Missing indexes on request-path lookups (`Payment.providerOrderId`, `SlugRedirect.fromSlug`, `CouponRedemption`)                                                   | 6     |
| [A-109](#a-109) | P2  | LIVE   | Admin list and report sort keys are unindexed; `Order.orderNumber` is indexed twice                                                                                | 6     |
| [A-110](#a-110) | P2  | LIVE   | N+1 on the public `POST /catalog/products/batch`: 11 statements per slug                                                                                           | 6     |
| [A-111](#a-111) | P2  | LIVE   | N+1 in the admin order list and in `GET /wishlists`                                                                                                                | 6     |
| [A-112](#a-112) | P2  | LIVE   | Per-row statements in admin bulk paths and jobs, including a database lookup in a controller                                                                       | 6     |
| [A-113](#a-113) | P2  | LIVE   | Unbounded reads on growing tables                                                                                                                                  | 6     |
| [A-114](#a-114) | P2  | LIVE   | No retention for operational tables; the purge helpers are never called; stuck jobs are never recovered                                                            | 5     |
| [A-115](#a-115) | P2  | LIVE   | R5 gaps: lists without paging, silent caps, ignored paging parameters, two `totalPages` rules                                                                      | 5     |
| [A-116](#a-116) | P2  | LIVE   | Cart cleanup can starve behind empty or long-TTL carts                                                                                                             | 5     |
| [A-117](#a-117) | P2  | LIVE   | Unique keys that never fire because of NULL columns; AWB numbers are not unique                                                                                    | 6     |
| [A-118](#a-118) | P2  | LATENT | `ON DELETE CASCADE` would erase payments, refunds, transfers and the stock ledger                                                                                  | 6     |
| [A-119](#a-119) | P2  | LIVE   | Migration online-safety and rollback gaps                                                                                                                          | 6     |
| [A-120](#a-120) | P2  | LIVE   | Large loops run inside interactive transactions with the 5 s default timeout (SUSPECTED)                                                                           | 6     |
| [A-121](#a-121) | P2  | LIVE   | Seeds reset admin presentation choices (positions, labels)                                                                                                         | 5     |
| [A-122](#a-122) | P2  | LIVE   | The listing reconciler full-scans catalog tables on every pass (documented scale item)                                                                             | 6     |
| [A-123](#a-123) | P2  | LIVE   | `DATABASE_PROVIDER` still defaults to `sqlite`                                                                                                                     | 8     |
| [A-124](#a-124) | P2  | LIVE   | Graceful shutdown drains only HTTP, races PM2's kill and can strand the reconciler lease                                                                           | 7     |
| [A-125](#a-125) | P2  | LIVE   | The traceId is missing from service logs and is not propagated to outbound calls, events or jobs                                                                   | 7     |
| [A-126](#a-126) | P2  | LIVE   | There are no metrics                                                                                                                                               | 7     |
| [A-127](#a-127) | P2  | LIVE   | `/ready` checks no migrations, has no deadline and does not flip during shutdown                                                                                   | 7     |
| [A-128](#a-128) | P2  | LIVE   | The audit trail is thin: 22 admin writes unaudited, few diffs, rows dropped on error                                                                               | 5     |
| [A-129](#a-129) | P2  | LIVE   | The in-process event bus has no outbox, retry or dead letter                                                                                                       | 5     |
| [A-130](#a-130) | P2  | LIVE   | A slow Redis has no circuit breaker                                                                                                                                | 6     |
| [A-131](#a-131) | P2  | LIVE   | Workers can serve staler data than §42 states                                                                                                                      | 6     |
| [A-132](#a-132) | P2  | LATENT | Worst-case outbound latency of 74–81 s, and long admin jobs run inside HTTP requests                                                                               | 5     |
| [A-133](#a-133) | P2  | LATENT | The S3 driver has no HTTP timeouts and lists one page                                                                                                              | 7     |
| [A-134](#a-134) | P2  | LIVE   | Unimplemented drivers can be selected by configuration                                                                                                             | 7     |
| [A-135](#a-135) | P2  | LIVE   | Prisma query events are emitted in production although nothing listens                                                                                             | 6     |
| [A-136](#a-136) | P2  | LIVE   | `check:production` inspects secrets only; production can boot with localhost media and sitemap URLs (BC-15)                                                        | 7     |
| [A-137](#a-137) | P2  | LIVE   | Layering: Prisma in 37 services, data access and business logic in controllers                                                                                     | 8     |
| [A-138](#a-138) | P2  | LIVE   | God services                                                                                                                                                       | 8     |
| [A-139](#a-139) | P2  | LIVE   | Dead code and duplicated rules                                                                                                                                     | 8     |
| [A-140](#a-140) | P2  | LIVE   | A 63-file runtime import cycle through `container.ts`                                                                                                              | 8     |
| [A-141](#a-141) | P2  | LIVE   | `process.env` is read outside `config/env.ts`                                                                                                                      | 8     |
| [A-142](#a-142) | P2  | LIVE   | TODOs without an AUDIT id                                                                                                                                          | 0     |
| [A-143](#a-143) | P2  | LIVE   | The lockfile still installs the removed frontend workspaces' dependencies                                                                                          | 0     |
| [A-144](#a-144) | P2  | LIVE   | Remaining dependency advisories (zod, markdown-it, csv-parse, qs, development tooling)                                                                             | 7     |
| [A-145](#a-145) | P2  | LIVE   | 86 files fail the format gate                                                                                                                                      | 0     |
| [A-146](#a-146) | P2  | LIVE   | Public settings stay stale after pricing or payment settings change                                                                                                | 5     |
| [A-147](#a-147) | P2  | LIVE   | Public settings contract: an integer served as a string, two conflicting free-shipping keys                                                                        | 2     |
| [A-148](#a-148) | P2  | LIVE   | Business-rule refusals are sent as 403 `FORBIDDEN`                                                                                                                 | 8     |
| [A-149](#a-149) | P2  | LIVE   | Error codes and statuses are inconsistent for the same condition                                                                                                   | 8     |
| [A-150](#a-150) | P2  | LIVE   | A failing CSV export returns 200 with a header-only file                                                                                                           | 5     |
| [A-151](#a-151) | P2  | LIVE   | Raw Prisma rows in responses; the CMS and content DTOs are not in `shared/`                                                                                        | 5     |
| [A-152](#a-152) | P2  | LIVE   | Shipping pincode ranges are write-only, and overlapping ranges resolve nondeterministically                                                                        | 4     |
| [A-153](#a-153) | P2  | LIVE   | The resolver answers 422 to a malformed path, which the storefront treats as an outage                                                                             | 2     |
| [A-154](#a-154) | P2  | LIVE   | The OpenAPI document is invalid for auth and thin on errors and paging                                                                                             | 8     |
| [A-155](#a-155) | P2  | LIVE   | OpenAPI debt is 172 routes (39 %) and the ratchet has four routes of slack                                                                                         | 2, 8  |
| [A-156](#a-156) | P2  | LIVE   | `docs/api/*.http` covers 221 of 438 routes; whole modules have no file                                                                                             | 8     |
| [A-157](#a-157) | P2  | LIVE   | Contract pins and the BC register drift; one BC number names two things                                                                                            | 2, 8  |
| [A-158](#a-158) | P2  | LIVE   | Stale documentation: README, DB_MIGRATION_PLAN, parts of PROJECT_CONTEXT, code comments                                                                            | 8     |
| [A-159](#a-159) | P2  | LIVE   | No coverage provider is installed: the 85 % line-coverage gate cannot be measured                                                                                  | 0     |
| [A-160](#a-160) | P2  | LIVE   | The recorded pricing fixture hashed an env-echoed label: it passed only where the local `.env` still said `PRICING_ENGINE_VERSION=1`                               | 1     |
| [A-161](#a-161) | P2  | LIVE   | Five catalog-clock tests raced 1.2–3 s windows against the whole suite: they failed under coverage load                                                            | 1     |
| [A-162](#a-162) | P2  | LIVE   | An `Idempotency-Key` of 192–200 characters passes validation but cannot be stored: that write runs with no replay protection                                       | 7     |
| [A-163](#a-163) | P1  | LATENT | Route transfers are recorded PROCESSED unless Razorpay said `failed`, and transfer webhooks overwrite a leg's status in any order                                  | 3     |
| [A-164](#a-164) | P2  | LIVE   | Split account and split rule edits check `version` on a read: two concurrent edits both land                                                                       | 3     |
| [A-165](#a-165) | P2  | LIVE   | A refund's failed restock is only logged, and the refund is marked restocked all the same                                                                          | 5     |
| [A-166](#a-166) | P2  | LATENT | Courier quotes and bookings ignore the admin's strategy, `force` and `courierId`; a failed quote is a 500; journal statuses outside the union                      | 4, 10 |
| [A-167](#a-167) | P1  | LIVE   | CART-scope discount rules and FREE_SHIPPING rule actions are accepted and never applied; every loaded rule is reported as applied                                  | 5     |
| [A-168](#a-168) | P2  | LIVE   | Cart, checkout and wishlist loose ends: a billing-only edit drops the saved shipping address, stats count deleted lists, a hard-coded 6 h                          | 5     |
| [A-169](#a-169) | P2  | LIVE   | Recently viewed is never recorded through the API: its `record` handler has no route                                                                               | 5     |
| [A-170](#a-170) | P2  | LIVE   | Navigation, product-relation and tier-price admin writes carry no version: the last save silently wins                                                             | 5     |
| [A-171](#a-171) | P2  | LIVE   | `GET /admin/pricing/settings` does not return `shippingTaxClassCode`, which the PUT accepts                                                                        | 5     |
| [A-172](#a-172) | P2  | LIVE   | Cart clean-up has no dry run: it changes carts at once, with thresholds as low as an hour                                                                          | 5     |
| [A-173](#a-173) | P2  | LIVE   | Business enquiries have no quote, no history and no link to the order they become (product decision)                                                               | —     |
| [A-174](#a-174) | P2  | LIVE   | Staff cannot create an order: every order starts at the storefront checkout (product decision)                                                                     | —     |
| [A-175](#a-175) | P2  | LIVE   | Three permission codes guard nothing: customer, enquiry and audit exports have no endpoint                                                                         | 5     |
| [A-176](#a-176) | P2  | LIVE   | The cache's invalidation epoch never expires, and production Redis was set to evict rate-limit counters                                                            | 2     |
| [A-177](#a-177) | P2  | LIVE   | Every rendition is stored twice, in the source format and as WebP; only WebP is shown                                                                              | 6     |
| [A-178](#a-178) | P2  | LIVE   | The admin session list shows the latest renewal as the sign-in and never a last use; logout-all counts tokens                                                      | 5     |
| [A-179](#a-179) | P2  | LIVE   | Closing an account leaves the person's details in enquiries (no retention rule) and in logs nothing purges yet                                                     | 5     |
| [A-180](#a-180) | P2  | LIVE   | A deploy serves the previous release's cached DTO shapes until their TTL runs out                                                                                  | 3     |
| [A-181](#a-181) | P1  | LATENT | Courier webhook events repeat the flaws Phase 3 removed from Razorpay's: colliding duplicate ids, swallowed inserts, a replay that clears a live lock, no re-drive | 10    |
| [A-182](#a-182) | P1  | LIVE   | Generated customer codes can collide or be guessed: coupon codes from `Math.random()` with a check-then-create, referral codes of 32 bits with no retry            | 5     |
| [A-183](#a-183) | P2  | LIVE   | A cash-on-delivery order gets no confirmation email, and the only template says the payment was received                                                           | 5     |
| [A-184](#a-184) | P2  | LIVE   | The test database template is fingerprinted without the code its seed runs, so a stale template can seed tests with old code                                       | 8     |
| [A-185](#a-185) | P2  | LIVE   | Settings nothing reads: four seeded `fulfilment.*` keys, three `site.*` keys the CMS keys shadow, and a dead shared `shippingSettingsSchema`                       | 4     |
| [A-186](#a-186) | P2  | LATENT | A return's amounts and tax are re-derived from a rounded per-unit share, so they can differ by paise from the refund the calculator books                          | 5     |
| [A-187](#a-187) | P2  | LIVE   | Popularity scores are recomputed only when staff click: the popularity sort goes stale                                                                             | 5     |
| [A-188](#a-188) | P2  | LIVE   | An admin refund execution, transfer retry or reversal retry that fails after reaching Razorpay writes no audit row naming who made it                              | 3     |
| [A-189](#a-189) | P2  | LIVE   | Search normalisation turns Devanagari vowel signs into spaces, so Hindi queries and product text match as single letters                                           | 5     |
| [A-190](#a-190) | P2  | LATENT | S3 storage calls have no timeout and never take the request's deadline                                                                                             | 7     |
| [A-191](#a-191) | P2  | LIVE   | The admin's reconcile runs the whole reconciliation inside the request, past the request deadline                                                                  | 5     |
| [A-192](#a-192) | P2  | LATENT | A payment-provider outage answers 502 with no `Retry-After`                                                                                                        | 9     |
| [A-193](#a-193) | P2  | LIVE   | The countdown block's `endsAt` refuses a datetime-local value every other admin date reads as IST                                                                  | 8     |
| [A-194](#a-194) | P2  | LIVE   | A conflict names the field but not the record in the way                                                                                                           | 8     |
| [A-195](#a-195) | P2  | LIVE   | `VALIDATION_ERROR` has two `details` shapes, and its issues did not say the limit a value broke                                                                    | 5, 8  |
| [A-196](#a-196) | P2  | LIVE   | Materialized paths built from slugs can outgrow their 255-character columns                                                                                        | 8     |
| [A-197](#a-197) | P2  | LIVE   | Generated variant names and SKUs are never measured against their columns                                                                                          | 8     |
| [A-198](#a-198) | P2  | LIVE   | Upload `tags` sent as one string skip the tag rules and the 25-tag cap                                                                                             | 8     |
| [A-199](#a-199) | P2  | LIVE   | Staff have no in-system way to send a customer a message about an order: `OrderNote` has no route                                                                  | 8     |
| [A-200](#a-200) | P2  | LIVE   | Shopper-facing order timelines answer the staff member's email as `actorName`, and a staff cancel's reason reaches the shopper by default                          | 4     |
| [A-201](#a-201) | P2  | LIVE   | A cookieless `GET /wishlists` stores a new guest list on every call                                                                                                | 5     |
| [A-202](#a-202) | P2  | LIVE   | A refused shopper request still refreshes the guest cookie, so the guest-row purge can miss a live session                                                         | 5     |
| [A-203](#a-203) | P2  | LATENT | One stranger's wrong guesses or code requests can hold back a destination's one-time codes for everyone                                                            | 7     |
| [A-204](#a-204) | P2  | LATENT | A transaction that locks a range and then inserts into the same index can deadlock with its twin under REPEATABLE READ                                             | 6     |
| [A-205](#a-205) | P2  | LIVE   | A legacy PARTIALLY_REFUNDED order is told "delivered" again when it is re-derived                                                                                  | 4     |
| [A-206](#a-206) | P2  | LIVE   | `orders:refund-status -- --apply` skips orders when a correction takes one out of its pages                                                                        | 4     |
| [A-207](#a-207) | P2  | LIVE   | Two staff moving one pickup day at the same time: the last write wins silently                                                                                     | 6     |
| [A-208](#a-208) | P2  | LIVE   | A refund's units are matched to a mixed line's parcels in a fixed order; a return's refund counts as live before the return records it                             | 6     |
| [A-209](#a-209) | P2  | LIVE   | A refund's booking or failure re-derives the order after its commit                                                                                                | 5     |
| [A-210](#a-210) | P2  | LIVE   | Refunds and delivery problems do not say what staff can do now                                                                                                     | 5     |
| [A-211](#a-211) | P2  | LATENT | A new payment attempt's number is counted, then written                                                                                                            | 9     |
| [A-212](#a-212) | P2  | LIVE   | Two proofs of one unproven account at once both claim it                                                                                                           | 5     |
| [A-213](#a-213) | P2  | LIVE   | An import can be committed twice at once                                                                                                                           | 8     |
| [A-214](#a-214) | P2  | LIVE   | An Idempotency-Key whose request died stays "in progress" for a day                                                                                                | 7     |
| [A-215](#a-215) | P2  | LIVE   | Search analytics' first IST day is partial                                                                                                                         | 8     |
| [A-216](#a-216) | P2  | LIVE   | A notification template is saved without a version                                                                                                                 | 5     |
| [A-217](#a-217) | P2  | LIVE   | Placing an order on a checkout that ended answers "still being placed"                                                                                             | 8     |
| [A-218](#a-218) | P1  | LIVE   | A new shipping zone saved with the default priority takes over every uncovered pincode                                                                             | 4     |
| [A-219](#a-219) | P2  | LIVE   | A refund by hand could take a unit an open return holds                                                                                                            | 5     |
| [A-220](#a-220) | P2  | LATENT | The shopper's return route accepts store credit, which nothing gives                                                                                               | 5     |
| [A-221](#a-221) | P2  | LIVE   | An exchange records no replacement, and its units stay refundable by hand                                                                                          | 8     |
| [A-222](#a-222) | P2  | LATENT | A document stored with neither its PDF nor its frozen data stays "being prepared" forever                                                                          | 10    |
| [A-223](#a-223) | P2  | LIVE   | A password change or reset ends the other sessions only after its write commits                                                                                    | 5     |
| [A-224](#a-224) | P2  | LIVE   | Asking for a reset link twice at once can leave two live links                                                                                                     | 8     |
| [A-225](#a-225) | P2  | LIVE   | A sign-in by a proven identifier activates the account from a stale reading                                                                                        | 8     |
| [A-226](#a-226) | P2  | LIVE   | A storefront cookie domain that covers the admin's host sends the shopper's session there                                                                          | 7     |
| [A-227](#a-227) | P2  | LIVE   | The admin's customer name search reads the whole Customer table, twice                                                                                             | 6     |
| [A-228](#a-228) | P2  | LIVE   | A customer in two active groups of equal priority is priced by whichever group MySQL reads first                                                                   | 5     |
| [A-229](#a-229) | P2  | LIVE   | Adding members to a customer group is a read-then-write per id, and takes ids no account has                                                                       | 8     |
| [A-230](#a-230) | P2  | LIVE   | A status the system changes is not in the customer's status history                                                                                                | 8     |
| [A-231](#a-231) | P2  | LIVE   | Personal data written into audit rows survives the account's closure                                                                                               | 7     |
| [A-232](#a-232) | P2  | LIVE   | Closing an account leaves its customer-group memberships and the staff's block reason                                                                              | 5     |

---

## 5. P0 — security, data loss, money

### A-001

**Unverified identifiers own customer accounts; OTP sign-in hands the real owner an account the attacker still controls.**
P0 · authentication · LIVE · CONFIRMED · Phase 1

- **Evidence**
  - `backend/src/modules/auth/customer-auth.service.ts:149` — a phone-only or email+password signup is active with no proof of ownership: `status: input.email && !input.password ? 'PENDING_VERIFICATION' : 'ACTIVE',`
  - `customer-auth.service.ts:155` — a 30-day session is issued at once: `const session = await establishSession(res, customer, contextFromRequest(req));`
  - `customer-auth.service.ts:294-301` — when the real owner later verifies an OTP for that identifier, the existing row is only marked verified; nothing revokes the attacker's refresh families and the attacker-set `passwordHash` stays.
  - `customer-auth.service.ts:440`, `:455` — `PATCH /auth/me` attaches any unclaimed email or phone without verifying it.
  - `backend/src/modules/auth/token.service.ts:153` — each rotation restarts the 30-day clock, so the attacker's family never ages out.
- **Impact.** An anonymous attacker registers a victim's phone (or email with a chosen password) and keeps the `cw_cus_rt` cookie. When the owner signs in by OTP — the storefront's natural flow — they land in that account, which the attacker can still refresh into: addresses, orders, invoices, placing orders, and swapping the email or phone (A-062) to lock the owner out.
- **Fix.** Create no session for an unproven identifier: registration starts OTP or email verification and signs in only after it. In `verifyOtp`, when the verified identifier was unverified on the matched account, treat it as an ownership transfer: revoke every refresh family, clear `passwordHash` and any other unverified identifier, audit CRITICAL. Require OTP proof before `PATCH /auth/me` stores a new email or phone.
- **Test.** Client A registers `{ phone: P }` and keeps its cookies; client B requests and verifies an OTP for P; A's `POST /auth/refresh` must be 401 (today 200). Variant with `{ email: E, password }`: after B verifies E, A's password login must be 401.

### A-002

**The OTP attempt cap is a read-modify-write: concurrent guesses brute-force a code.**
P0 · authentication · LIVE · CONFIRMED · Phase 1

- **Evidence**
  - `backend/src/modules/auth/otp.service.ts:117` — the cap is checked on a snapshot: `if (challenge.attempts >= challenge.maxAttempts) {`
  - `otp.service.ts:122-125` — and written back as snapshot + 1: `const attempts = challenge.attempts + 1;` / `await otpChallengeRepository.update(challenge.id, { attempts,`
  - `backend/src/repositories/otpChallenge.repository.ts:31` — unconditional update: `return prisma.otpChallenge.update({ where: { id }, data });`
  - `otp.service.ts:136` — success is not a compare-and-set either: `await otpChallengeRepository.update(challenge.id, { consumedAt: new Date() });`
- **Impact.** N wrong guesses sent at once all read `attempts = k` and all write `k + 1`, so a burst costs one attempt. Bounded only by per-IP limits, which A-019 reduces to the global 120/min/IP (and IPv6 rotation removes); 5 new challenges per hour per destination multiply it. A hit signs the attacker in as any customer. `OTP_DRIVER=log` delivers no codes in production, yet `/auth/otp/verify` still accepts guesses, so the surface is live while the feature has no legitimate users. PROJECT_CONTEXT §37's predicated-write rule was not applied here.
- **Fix.** Claim the attempt before comparing: `updateMany({ where: { id, consumedAt: null, attempts: { lt: maxAttempts } }, data: { attempts: { increment: 1 } } })`, refuse on count 0; consume with `updateMany({ where: { id, consumedAt: null } })` and require count 1. Add a per-destination failed-verify budget across challenges. Consider answering 404 on `/auth/otp/*` in production while `OTP_DRIVER=log`.
- **Test.** Issue an OTP, fire 25 wrong `POST /auth/otp/verify` with `Promise.all`; assert at most `maxAttempts` answers are `OTP_INVALID` and the challenge ends consumed (today all 25 are `OTP_INVALID` and `attempts` ends at 1–2).

### A-003

**A double-submitted checkout creates two orders; the `Idempotency-Key` claim race falls through to the handler.**
P0 · orders, idempotency · LIVE · CONFIRMED · Phase 1

- **Evidence**
  - `backend/src/middleware/idempotency.ts:66` reads the key, `:109` inserts it; a concurrent twin's P2002 lands in the catch at `:122-125` and the handler runs anyway: `logger.error({ err: error, scope, key }, 'idempotency ledger unavailable');` / `next();`
  - `backend/src/modules/orders/checkout.service.ts:317` — the only placement guard is a plain read: `if (session.orderId) {`
  - `checkout.service.ts:1115` — `orderId` is linked unconditionally after the order, the holds and the split rows exist: `await checkoutSessionRepository.update(session.id, { orderId: order.id, step: 'PAYMENT' });`
  - `backend/prisma/schema.prisma:1695` (`Order.cartId`) and `:2250` (`CheckoutSession.orderId`) — no unique constraint backs "one order per checkout".
  - `backend/tests/admin-catalog.test.ts:805`, `:815` — the existing concurrency test counts any 409 as "in flight", so a duplicate execution that answers 409 (SKU taken) passes it.
- **Impact.** Two simultaneous `POST /checkout/{id}/place` (double click, client retry) both pass the check, allocate two order numbers and hold stock twice; on COD — production's only method — both orders are confirmed and stock is decremented twice. For made-to-order furniture that is two pieces built and two cash collections. The same fall-through lets a racing retry run inventory adjust and bulk adjust, bulk actions, coupon bulk-generate, import commit and refund requests twice.
- **Fix.** Claim the session atomically before creating anything (`updateMany({ where: { id, orderId: null, status: 'ACTIVE' }, data: { status: 'PLACING' } })`, abort on 0) and add a unique `Order.checkoutSessionId`. In the middleware treat P2002 on the claim insert as "twin in progress" (re-read, wait, replay or 409 `IDEMPOTENCY_IN_PROGRESS`); fall through only on connectivity errors.
- **Test.** `Promise.all` of two COD placements for one session, once with the same `Idempotency-Key` and once without: exactly one Order for the session, one 201 and one replay or 409 (today two orders). Five concurrent `inventory-adjust` requests with one key and a stubbed `findUnique` that resolves after all five called it: exactly one `InventoryLedger` row, and the other four answer a replay or `IDEMPOTENCY_IN_PROGRESS` (assert the code, not the status).

### A-004

**Checkout prices a coupon that is no longer eligible (minimum spend, window, active flag).**
P0 · money · LIVE · CONFIRMED · Phase 1

- **Evidence**
  - `backend/src/modules/pricing/pricingContext.loader.ts:491-492` — the quote context loads any non-deleted coupon by code: `const coupon = input.couponCode ? await discountService.findCouponByCode(input.couponCode)`
  - `backend/src/modules/pricing/discount.service.ts:76` — the lookup filters code and soft delete only: `where: { code: code.trim().toUpperCase(), ...notDeleted },`
  - `backend/src/modules/pricing/pricing.engine.ts:560`, `:573` — the engine applies it; `couponDiscountFor` (`:421-436`) caps only by `maxDiscountPaise` and the eligible subtotal.
  - `discount.service.ts:150-206` — `isActive`, `startsAt`/`endsAt` and `minSubtotalPaise` are checked only in `validate()`, i.e. when the code is applied.
  - `backend/src/modules/cart/cartValidation.service.ts:259`, `:285` — a coupon that stopped qualifying is a WARNING, which does not block checkout.
  - `backend/src/modules/orders/checkout.service.ts:326`, `:335` — placement validates with `autoFix: false` and quotes with the cart's coupon attached; `backend/src/modules/pricing/coupon.redemption.service.ts:49-50` reserves on `deletedAt` and `usageLimit` only.
- **Impact.** A shopper fills a cart above a coupon's minimum spend, applies the coupon, removes items until the cart is far below it, and places a COD order: the full discount is frozen into the order. A coupon an admin deactivated, or one that expired, keeps discounting every cart that already holds it. Direct, repeatable revenue loss.
- **Fix.** Enforce eligibility where money is computed: put `context.coupon` into the quote only after `discountService.validate()` passes for the current lines, time and customer; make `COUPON_INVALID` BLOCKING at placement (or drop the coupon and let the `PRICE_CHANGED` quote-hash check surface it); add `isActive` and the window to the `reserve` predicate.
- **Test.** FIXED ₹2,000 coupon with `minSubtotalPaise = 2_000_000`; apply it to a ₹20,000 cart, delete lines down to ₹2,100; `POST /checkout/init` must answer 422 or a breakdown without `appliedCouponCode` (today a COD order is placed with `discountPaise = 200000`).

### A-005

**Coupon limits are not enforced where money is committed.**
P0 · money · LIVE · CONFIRMED · Phase 1

- **Evidence**
  - `backend/src/modules/pricing/coupon.redemption.service.ts:113-121` — release checks the status on a snapshot (`if (redemption.status !== 'RESERVED') return redemption;`), then decrements `usedCount` and updates the row `where: { id: redemptionId }` with no status predicate.
  - `coupon.redemption.service.ts:87`, `:98-99` — confirm is the same read-then-write: `if (redemption.status === 'CONFIRMED') return redemption;` / `return prisma.couponRedemption.update({ where: { id: redemptionId },`
  - `backend/src/modules/pricing/discount.service.ts:182` — `perCustomerLimit` is counted at validation only and only for signed-in customers: `if (coupon.perCustomerLimit !== null && input.customerId) {`; `reserve` does not check it.
  - `backend/src/modules/pricing/pricingContext.loader.ts:679-686` — "first order" means "never confirmed a coupon", and every guest is a first-time buyer: `if (!customerId) return true;` / `prisma.couponRedemption.count({ where: { customerId, status: 'CONFIRMED' } })`. The comment above it ("Orders arrive in Prompt 9") is stale.
- **Impact.** Abandon plus a `payment.failed` event both call `failOrder`, so one redemption is released twice and `usedCount` drops by two: one use beyond `usageLimit` each time. A late capture's confirm racing a release leaves a CONFIRMED redemption whose slot was handed back. A `perCustomerLimit: 1` code is reusable through guest checkout or two parallel placements; `firstOrderOnly` coupons and `isFirstOrder` discount rules apply to repeat buyers who never used a coupon, and to every guest.
- **Fix.** Release and confirm as `updateMany({ where: { id, status: 'RESERVED' } })` inside the transaction that moves the counter, and move the counter only when that matched. Enforce `perCustomerLimit` inside `reserve` with a predicate on a per-(coupon, customer or verified guest contact) count. Define "first order" as "no prior non-cancelled order" for the customer or the guest's verified contact.
- **Test.** Coupon with `usedCount = 5` and one RESERVED redemption: `Promise.all([release(id), release(id)])` leaves `usedCount === 4` (today 3). A customer with one DELIVERED order and no coupon history gets `FIRST_ORDER_ONLY` from `POST /pricing/validate-coupon` (today valid). A guest placing two COD orders with one phone and a `perCustomerLimit: 1` coupon is refused the second time.

### A-006

**Cart add with a `variantId` accepts arbitrary option-value ids, which are priced and copied onto the order.**
P0 · money, order correctness · LIVE · CONFIRMED (the money loss needs a price rule that lowers a price on an attribute value; the admin schema allows one) · Phase 1

- **Evidence**
  - `backend/src/modules/cart/cart.service.ts:338` — the option matrix, the only validator of option ids, is skipped when a variant is named: `if (!variantId && input.optionValueIds.length > 0) {`
  - `cart.service.ts:373-375` — the client's ids are used as given: `const optionValueIds = input.optionValueIds.length > 0 ? input.optionValueIds : (variant?.attributeValues…)`; they are priced at `:379-380` and stored as `selectedOptionsJson` at `:132`.
  - `backend/src/modules/pricing/pricingContext.loader.ts:409` — client ids are merged into the line: `const optionValueIds = [...new Set([...(requested.optionValueIds ?? []), ...variantValues])];`, and `:539-541` match any ATTRIBUTE_VALUE adjustment against them.
  - `backend/src/modules/orders/checkout.service.ts:739`, `:1003` — checkout re-quotes from the stored ids and copies `selectedOptionsJson` onto the order item.
  - `shared/src/schemas/catalogAdmin.ts:626` — `valuePaise: z.number().int().nullish(),` (a negative option adjustment is valid input).
- **Impact.** `POST /cart/items { productId, variantId: <teak>, optionValueIds: [<any value carrying a discount rule>] }` produces a teak line priced with every injected discount, and COD checkout freezes the lower price. Independently of price, the order line's options contradict its variant ("Pine, Velvet" on a teak variant), and for a made-to-order piece that is the build instruction.
- **Fix.** In `resolveLine`, when `variantId` is given require `optionValueIds ⊆ variant.attributeValues` (else 422 `VARIANT_OPTIONS_MISMATCH`) or ignore client ids and use the variant's. Re-check stored options in `cartValidationService` (UNAVAILABLE on mismatch) so existing carts are caught before checkout.
- **Test.** Create an ATTRIBUTE_VALUE adjustment of −₹1,000 on a value the product does not use; `POST /cart/items { productId, variantId, optionValueIds: [thatValue] }` must answer 422 (today 201, unit price ₹1,000 lower).

### A-007

**The COD amount is pinned to the first parcel when it is drafted: ₹0 or twice the amount is collected.**
P0 · money (fulfilment) · LIVE · CONFIRMED · Phase 1

- **Evidence**
  - `backend/src/modules/fulfilment/shipment.service.ts:341-344` — the count of live parcels is read with no lock: `const existingShipmentCount = (await shipmentRepository.listForOrder(order.id)).filter((entry) => entry.status !== 'CANCELLED').length;`
  - `shipment.service.ts:359-360` — `// COD is collected once, on the FIRST parcel — never once per box.` / `codAmountPaise: isCod && existingShipmentCount === 0 ? order.duePaise : 0,`
  - `shipment.service.ts:764-768` — cancel writes the status only; nothing moves `codAmountPaise` to another parcel. The amount is what the crew sees (`:108`) and what a courier is told to collect (`:949`).
- **Impact.** COD order with two lines, ₹80,000 due: draft S1 (line 1, carries ₹80,000) and S2 (line 2, ₹0); S1 is damaged and cancelled; the replacement S3 sees one live parcel and carries ₹0. Both delivered parcels collect nothing. Two admins (or a double submit without `Idempotency-Key`) drafting S1 and S2 at once both read zero live parcels and both carry the full amount: the customer is asked for ₹1,60,000. `order.duePaise` is also frozen at draft time and ignores later refunds.
- **Fix.** Decide the COD to collect when a parcel is dispatched, not drafted: in one transaction holding ``SELECT id FROM `Order` WHERE id = ? FOR UPDATE``, set `codAmountPaise = order.duePaise − Σ codAmountPaise` of live forward parcels; when a COD-bearing parcel becomes CANCELLED, RTO_DELIVERED or LOST, move its amount to the next open forward parcel in the same transaction. Add `cod_allocated_equals_due` to `ledgerIntegrity.verifyOrder`.
- **Test.** COD order with two items: draft S1 and S2, cancel S1, draft S3; Σ `codAmountPaise` of live forward parcels equals `order.duePaise` (today 0). `Promise.all` of two drafts for different lines: same assertion (today twice the due amount).

### A-008

**A structural re-seed rewrites admin-owned money and logistics configuration.**
P0 · data, money · LIVE · CONFIRMED · Phase 1

- **Evidence**
  - `backend/prisma/seed.ts:76`, `:84`, `:86` — shipping, split rules and pickup locations are seeded outside the demo guard, on every seed run; PROJECT_CONTEXT §47 says the seed re-runs on every deploy.
  - `backend/prisma/seed/29-split-rules.ts:70-86` — an existing rule is overwritten: `mode`, `valuePaise`, `valueBp`, `recipientKey`, `priority`, `scope` (only `isActive` is spared). The runtime pays from these rows (`backend/src/modules/payments/split/split.service.ts:76`).
  - `backend/prisma/seed/17-shipping.ts:582-586` — zones are re-activated and un-deleted: `data: { priority: zone.priority, isActive: true, deletedAt: null }`; `:596-606` — seeded pincodes get their seeded zone, COD flag and ETA back; `:649-653` — rates the admin deleted or disabled are live again with their seeded priority, which the engine uses to pick a rate (`backend/src/modules/pricing/pricing.engine.ts:831-847`).
  - `backend/prisma/seed/32-shipping-providers.ts:71-75` — the default pickup location's name, phone and pincode are reset: `update: { name: PICKUP.name, phone: PICKUP.phone, pincode: PICKUP.pincode },`
  - Contract broken: PROJECT_CONTEXT §48 "Every structural seed is CREATE-ONLY, deleted rows included … never rewrite, reorder, re-activate or resurrect what an admin changed". `backend/tests/seed-idempotency.test.ts` never edits these rows.
- **Impact.** After the next deploy every captured online payment's Route split pays the seeded ₹1,000 to PARTNER_A whatever the admin configured — money to the wrong party. Shipping rates and zones the admin removed are charged again, seeded pincodes regain COD, and couriers are booked to the seeded pickup pincode and phone. Silent: no error, no audit row.
- **Fix.** Make all four steps create-only like categories: split rules, zones and rates `if (existing) continue;`; pincodes and the pickup location `upsert({ …, update: {} })`. Any field that genuinely is code-owned is listed explicitly and never includes money, recipients, activity, deletion, priority, zone or COD.
- **Test.** Extend `seed-idempotency.test.ts`: change `partner-fixed-1000` to `valuePaise: 150_000, recipientKey: 'PRIMARY'`, soft-delete a seeded rate and the `REST_OF_INDIA` zone, move pincode `400001` to another zone with COD off, edit the pickup phone and pincode; re-seed; every row is exactly as the admin left it.

### A-009

**Tax invoices and credit notes are downloadable without authentication from `/media`.**
P0 · authorization, personal data · LIVE · CONFIRMED (exploitation needs the order id) · Phase 1

- **Evidence**
  - `backend/src/modules/documents/invoice.service.ts:128-129` (credit notes `:197-198`) — documents are written into the public storage root: ``const storageKey = `documents/${order.id}/${documentNumber.replace(/\//g, '-')}.pdf`;`` / `await storage.put(storageKey, rendered.bytes, …)`
  - `backend/src/app.ts:111-115` — the same directory is served unauthenticated and cacheable for 7 days: `express.static(uploadDir, { index: false, dotfiles: 'deny', maxAge: '7d', etag: true })`
  - `invoice.service.ts:98` — document numbers are sequential (`${prefix}/${fy}/${String(sequence).padStart(6, '0')}`); the intended control is `backend/src/controllers/document.controller.ts:111`.
  - `backend/src/drivers/storage/s3.storage.ts:87` — on S3 every object gets the one bucket-wide `ACL`.
- **Impact.** `GET /media/documents/<orderId>/INV-<FY>-<nnnnnn>.pdf` returns a GST invoice — name, billing and shipping address, phone, GSTIN, items, amounts — to anyone, bypassing the ownership check and `order.order.read`. Order ids are not secrets: they appear in admin URLs, Razorpay order notes (`checkout.service.ts:373`), logs and customer payloads. Contradicts §13 ("private assets are served through `/media-signed`").
- **Fix.** Write documents to a private root or bucket no static handler serves (at minimum deny the `documents/` prefix on `/media`), serve them only through the authorised download routes or short-lived signed URLs, and use per-object private ACLs on S3.
- **Test.** Issue an invoice; an unauthenticated `GET /media/documents/{orderId}/{documentNumber with / → -}.pdf` answers 404 (today 200 `application/pdf`).

### A-010

**Confirmation frees the reservation before it decrements stock, and a failed decrement is swallowed.**
P0 · stock, money · LIVE · CONFIRMED (interleaving not executed) · Phase 1

- **Evidence**
  - `backend/src/modules/orders/checkout.service.ts:589`, `:593`, `:598-601` — `commitHolds` settles the reservation, calls `inventoryService.release(…)` and only then `inventoryService.adjust(…, delta: -reservation.qty)`, in separate transactions.
  - `backend/src/modules/catalog-admin/inventory.service.ts:270` — another shopper's `reserve` sees the freed unit in between: `if (nextReserved > current.stockQty && !current.allowBackorder) {`
  - `inventory.service.ts:196-199` — the later decrement then fails with `STOCK_BELOW_RESERVED` …
  - `checkout.service.ts:614-618` — … and the failure is logged and swallowed: `// The money already moved; a stock write failing is an operations problem, not a rollback.`; `inventoryLedgerIdOnConsume` (`:612`) is written but never checked anywhere.
- **Impact.** Stock 1, reserved 1 (order A). A releases (reserved 0); shopper B reserves the unit (reserved 1); A's decrement fails and is swallowed. A is CONFIRMED with no stock movement and B confirms too: one individually manufactured piece, two orders. This runs on every COD confirmation in production. A swallowed decrement also overstates availability with nothing to detect it.
- **Fix.** One `inventoryService.consume(variantId, qty, ref)` that decrements `stockQty` and `reservedQty` together and writes the ledger row under one `SELECT … FOR UPDATE` transaction, settling the StockReservation in the same transaction. Add an integrity check for `status = 'CONSUMED' AND inventoryLedgerIdOnConsume IS NULL` and surface it in the attention queue.
- **Test.** Variant stock 1, order A reserved; pause A on a barrier after the reservation is freed; run B's reserve for 1; release the barrier. B's reserve fails with `INSUFFICIENT_STOCK` and A has an `ORDER_FULFILLED` ledger row (today B reserves and A's decrement fails silently).

### A-011

**The Razorpay driver re-sends refund, transfer and reversal POSTs after timeouts with a header Razorpay does not honour.**
P0 · payments · LATENT (`RAZORPAY_ENABLED`) · CONFIRMED (code and Razorpay documentation) · Phase 3 (first; moved from Phase 1 on 2026-12-05)

- **Evidence**
  - `backend/src/drivers/payment/razorpay.payment.driver.ts:161` — `if (method === 'POST') headers['X-Razorpay-Idempotency'] = idempotencyKey;`
  - `razorpay.payment.driver.ts:165`, `:178`, `:181-183` — every method is retried up to `PAYMENT_MAX_RETRIES` (3) after aborts, resets and 5xx; only a 4xx stops the loop.
  - `razorpay.payment.driver.ts:446`, `:397`, and `backend/src/modules/payments/refund/refund.service.ts:401-406` — keys such as `refund:…:…`, `reversal:…:…` or the refund number `CW/2026-27/000123/R01`.
  - Razorpay documents refund idempotency as `X-Refund-Idempotency` with a key of at least 10 characters from `[A-Za-z0-9_-]` and a 409 while in progress; `X-Transfer-Idempotency` exists only for Direct Transfers; several reversals per transfer are allowed (Appendix I). No `X-Razorpay-Idempotency` header is documented.
- **Impact.** A refund Razorpay executed but whose response was lost (15 s abort, reset, edge 502) is re-sent up to three more times, each a new refund: a partial refund is paid two to four times and only the last provider id is stored, so neither H3 adoption nor the ledger sees the others. For a full refund the re-send gets a 400, which becomes TERMINAL, so the refund is marked FAILED and its capacity released although the money left: H4 is defeated inside the driver. Reversals debit a partner twice.
- **Fix.** In `call()` retry a POST only on pre-connect errors (`ECONNREFUSED`, `ENOTFOUND`); surface every other failure as an UNKNOWN `ProviderCallError` so H3/H4 reconcile through `fetchRefundsForPayment`, reversals and `fetchTransfers`. Send `X-Refund-Idempotency` with a sanitised key derived from the refund id; treat 409 as "in progress, verify later" and a 4xx that follows an ambiguous attempt as UNKNOWN.
- **Test.** Fake `PaymentHttpClient` whose first `POST …/refund` records the call and throws an `AbortError`, the second returns 200: exactly one POST is sent, it carries `X-Refund-Idempotency` matching `^[A-Za-z0-9_-]{10,}$`, and the refund ends `PENDING_VERIFICATION` with its capacity held.

### A-012

**Webhook de-duplication ignores `x-razorpay-event-id`; distinct events in the same second are dropped as duplicates.**
P0 · webhooks · LATENT · CONFIRMED (payload shape from Razorpay's documentation) · Phase 3 (first; moved from Phase 1 on 2026-12-05)

- **Evidence**
  - `backend/src/controllers/order.controller.ts:157` — the only header read is the signature; `x-razorpay-event-id` appears nowhere in `backend/src`.
  - `backend/src/drivers/payment/razorpay.payment.driver.ts:520-521` — `// Razorpay sends the event id in a header; the body id is the fallback.` / ``providerEventId: String(payload.id ?? `${payload.event}:${payload.created_at}`),``
  - `backend/src/modules/orders/webhook.service.ts:97`, `:112` — a known id is stored DUPLICATE and answered 200.
  - `backend/src/drivers/payment/mock.payment.driver.ts:554` — the mock puts an `id` in the body; Razorpay's event body has none, which is why every test passes.
  - `backend/src/modules/orders/webhook.service.ts:102`, `:110` — a redelivery is recorded as `${providerEventId}:dup:${Date.now()}` and a failed insert is swallowed, so two redeliveries in the same millisecond leave one DUPLICATE row (found during the Phase 1 coverage work).
- **Impact.** With the live driver every event id is `"<event>:<seconds>"`. Two customers' `payment.captured`, both legs' `transfer.processed`, or two refunds in the same second share an id; the second is DUPLICATE with a 200, so Razorpay never redelivers it. A dropped capture leaves confirmation to the browser; if the tab closed, the paid order expires (A-015, A-016).
- **Fix.** Pass `req.get('x-razorpay-event-id')` to `webhookService.receive()` as the event id, falling back to `sha256(rawBody)`, never to `event:created_at`. Make the mock send the header and omit the body `id`.
- **Test.** Two bodies with no top-level `id`, `event: "payment.captured"`, the same `created_at` and different payment ids get different event ids (today both `payment.captured:<t>`); delivered with distinct `x-razorpay-event-id` headers, both orders confirm.

### A-013

**Refund webhooks are read against the payment entity; refund status regresses; a failed refund is never compensated.**
P0 · webhooks, refunds · LATENT · CONFIRMED · Phase 3 (first; moved from Phase 1 on 2026-12-05)

- **Evidence**
  - `backend/src/drivers/payment/razorpay.payment.driver.ts:515-517` — the first non-empty entity in the order payment, refund, transfer, settlement, order is taken; a `refund.*` event carries both `refund` and `payment`, so the payment wins (same order in replay, `webhook.service.ts:146`, and in the mock).
  - `backend/src/modules/orders/webhook.service.ts:351`, `:361`, `:368` — the payment id is looked up as a refund id, nothing matches, the event is IGNORED.
  - `webhook.service.ts:372-375` — the handler writes any status it is given, so a late `refund.created` moves PROCESSED back to PROCESSING.
  - `backend/src/modules/payments/refund/refund.service.ts:424`, `:438` — a refund Razorpay answered `pending` is applied to the order at once; `applyProviderStatus` (`:897`) has no caller.
- **Impact.** `refund.failed` — documented for bank-side failures of instant refunds — is never recorded: the order shows REFUNDED or PARTIALLY_REFUNDED and `refundedPaise` counts money the customer never received, and the consumed capacity blocks a re-issue. `pending` refunds stay PROCESSING forever with no lock, so reconciliation never selects them, credit notes are refused, and the ledger check `processed_refunds_equal_order_refunded` fails permanently.
- **Fix.** Choose the entity by event family (`refund.*` → `payload.refund.entity`, `transfer.*`, `settlement.*`, `payment.*`/`order.paid`) in the driver, the mock and replay. Apply refund status forward only. Confirm capacity only when PROCESSED; on FAILED after it was applied, reverse the order and line counters with a predicated update and raise needs-attention. Adopt only non-failed provider refunds.
- **Test.** Execute a refund with the provider answering `pending`; deliver a Razorpay-shaped `refund.processed` (both entities): the refund is PROCESSED and the event PROCESSED (today IGNORED, refund PROCESSING). Deliver `refund.failed` for an applied refund: `order.refundedPaise` is restored. `refund.processed` then `refund.created`: the status stays PROCESSED.

### A-014

**A failed first payment attempt fails the order; the customer's successful retry is captured and dropped.**
P0 · payments · LATENT · CONFIRMED · Phase 3 (first; moved from Phase 1 on 2026-12-05)

- **Evidence**
  - `backend/src/modules/orders/webhook.service.ts:338-346` — `payment.failed` marks the order's Payment row FAILED and calls `checkoutService.failOrder(order, 'PAYMENT_FAILED_WEBHOOK')`, which releases the holds.
  - `webhook.service.ts:247-249` — `payment.captured` finds the row by provider payment id, else by provider order id: the FAILED row.
  - `backend/src/repositories/payment.repository.ts:70` — `markCaptured` only matches `status: { in: ['PENDING', 'AUTHORIZED'] }`, so `checkout.service.ts:497-503` returns as a "no-op" and the event is marked PROCESSED (`webhook.service.ts:290`).
  - Razorpay: "a Razorpay Order ID can be mapped to any number of payment attempts … they can retry against the same order_id" (Appendix I).
- **Impact.** Attempt 1 (UPI declined) fails the order and releases its stock and coupon; attempt 2 (card) is captured by Razorpay. Our side: no CAPTURED row, `paidPaise` 0, order PAYMENT_FAILED, event PROCESSED, ledger green, no queue entry. The customer is charged for an order that does not exist.
- **Fix.** One Payment row per provider payment id. `payment.failed` marks only that attempt and never fails the order while the Razorpay order is still payable (holds stay until expiry or abandonment). Look up and compare-and-set by provider payment id. A capture on an order whose holds were released goes through "re-acquire holds or refund" (A-016).
- **Test.** Place an order; deliver `payment.failed` for `pay_1`, then `payment.captured` for `pay_2` on the same provider order: the order is CONFIRMED with exactly one CAPTURED payment (today PAYMENT_FAILED, zero captured).

### A-015

**Reconciliation expires orders that Razorpay reports as `paid`.**
P0 · reconciliation · LATENT · CONFIRMED · Phase 3 (first; moved from Phase 1 on 2026-12-05)

- **Evidence**
  - `backend/src/modules/orders/reconciliation.service.ts:57-60` — a `paid` provider order is confirmed only if our row already knows the payment id: `if (providerOrder.status === 'paid') { … if (providerPaymentId) {`
  - `reconciliation.service.ts:81-86` — otherwise it falls through: holds released, `paymentStatus: 'EXPIRED'`, transition to EXPIRED with the note "the provider has no payment for this order".
- **Impact.** `providerPaymentId` is written only by `verify` or a processed `payment.authorized`. The very case reconciliation exists for — the browser died before verify and the webhook was late (or dropped, A-012) — has it NULL, so a paid order is expired and its stock and coupon resold. Orders in `attempted` (authorised, capture pending for up to 3 days) are expired too.
- **Fix.** For `paid`/`attempted`, list `GET /v1/orders/:id/payments`, pick the captured (or authorised) payment and confirm with its id. Expire only when the provider order is `created` with no payments, or `attempted` with every attempt failed and the capture window over.
- **Test.** Place an order, simulate a successful checkout at the mock provider (order `paid`), deliver no webhook and call no verify, move `expiresAt` into the past, run reconciliation: the order is CONFIRMED (today EXPIRED with reservations released).

### A-016

**Money captured for a closed or released order is kept with no refund; a late capture revives an order without its holds.**
P0 · payments, stock · LATENT · CONFIRMED · Phase 1

- **Evidence**
  - `backend/src/modules/orders/checkout.service.ts:508-514` — `confirmPayment` writes `paymentStatus: 'CAPTURED'` and `paidPaise` before the transition; `:520` — the transition to CONFIRMED then throws for EXPIRED, CANCELLED or REFUNDED, which are terminal (`orderStateMachine.ts:35-37`).
  - `backend/src/modules/orders/webhook.service.ts:266-271` — a replay sees `paymentStatus === 'CAPTURED'` and answers "already captured — no change", marking the event PROCESSED.
  - `backend/src/modules/orders/order.service.ts:333` — the cancel path decides on a refund at cancel time, when `paidPaise` is still 0.
  - `checkout.service.ts:685-690` and `order.service.ts:324-326` — abandon, `payment.failed` and cancel release the holds before the status change is won; PAYMENT_FAILED → CONFIRMED is a legal edge (`orderStateMachine.ts:24`).
  - Razorpay: late authorisation is retried for up to 3 days and auto-capture captures anything authorised in that time (Appendix I).
- **Impact.** An order is cancelled or expired; the customer's UPI collect is approved later and captured: the order carries `paidPaise` with no Refund row, no flag, and a green ledger (`paid_equals_captured` holds). An abandoned order whose holds were released is confirmed by a late capture with no stock movement and its coupon slot handed back — an oversell of a unique piece.
- **Fix.** In `confirmPayment`, compare-and-set the order (`status IN (PENDING_PAYMENT, PAYMENT_FAILED) AND paymentStatus = 'PENDING'`) in the same transaction as the payment. If the order is closed or its reservations are no longer RESERVED, re-reserve under the row lock or record `CAPTURED_ON_CLOSED_ORDER`, create a full Refund and list it on `/admin/payments/attention`. Win the status transition before releasing holds. Add the ledger check `closed_order_holds_no_money`.
- **Test.** Place, cancel, then deliver `payment.captured`: a Refund for the full amount exists (or the order is listed for attention) and `verifyOrder(id).ok === false` until it is refunded (today no refund, ledger ok). Place with a coupon, abandon, capture late: either the order is not CONFIRMED, or it has an `ORDER_FULFILLED` ledger row and a CONFIRMED redemption.

### A-017

**The same units can be refunded twice; completing a return twice restocks and refunds twice.**
P0 · refunds, returns · LATENT (refunds need an online payment; returns need A-047) · CONFIRMED · Phase 1

- **Evidence**
  - `backend/src/modules/payments/refund/refundCalculator.ts:102` — remaining quantity ignores requested and approved refunds: `return Math.max(line.qty - line.cancelledQty - line.refundedQty, 0);`; `refundedQty` moves only after execution (`refund.service.ts:812`).
  - `refund.service.ts:821-824` — the per-line guard only logs, after the provider call: `'refund line would exceed the order line — line not updated'`.
  - `backend/src/modules/fulfilment/return.service.ts:473`, `:478`, `:491`, `:510-511` — `complete` checks INSPECTED on a snapshot, restocks, requests a refund, then writes COMPLETED; `:539` guards the restock with the stale in-memory row; the route has no `Idempotency-Key` (`fulfilment.routes.ts:716-720`).
- **Impact.** A return refund plus a manual refund, the cancellation refund plus an item refund, or two clicks on "Complete" all pass the calculator and execute while the order total still covers them: the customer receives the item's value twice. A double "Complete" also adds the resellable units back twice, creating phantom stock that will be sold.
- **Fix.** Reserve line quantity and value at request time with a predicated update (`refundRequestedQty + refundedQty + cancelledQty + ? <= qty`), released when a refund fails or is rejected; move the per-line predicate into the pre-call reservation transaction. Claim the return transition first (INSPECTED → COMPLETING), restock with a per-item predicated `qtyRestocked` update and a unique ledger reference, and create the refund with a deterministic `clientReference` per return.
- **Test.** Paid order with lines A (₹5,000) and B (₹10,000): request, approve and execute two refunds of one unit of A; the second request is 422 or Σ executed refunds for A ≤ ₹5,000 (today ₹10,000). `Promise.all([complete(n), complete(n)])` on an inspected return: one 409, stock +1, exactly one refund.

### A-018

**Route split: ambiguous transfers are recorded FAILED and never reconciled, retries can pay a partner twice, failed reversals block later refunds.**
P0 · payments (Route split) · LATENT · CONFIRMED (that Razorpay rejects a duplicate transfer set is SUSPECTED) · Phase 3 (first; moved from Phase 1 on 2026-12-05)

- **Evidence**
  - `backend/src/modules/payments/split/split.service.ts:229`, `:247-260` — read-then-call; any error, timeouts included, records every leg FAILED with `TRANSFER_REQUEST_FAILED` and no provider id.
  - `split.service.ts:308`, `:325` — `retryTransfers` has no claim, and its route (`order.routes.ts:698`) no `Idempotency-Key`; `razorpay.payment.driver.ts:380` `fetchTransfers` is never called.
  - `backend/src/modules/payments/refund/refund.service.ts:104` — only PROCESSED transfers are reversed.
  - `refund.service.ts:641-650`, `:726` — a clamped or failed reversal is CANCELLED or FAILED without releasing `reversalReservedPaise`; `releaseTransfer` is reached only through `releaseAll` (`refundReservation.ts:194`).
  - `backend/src/modules/orders/reconciliation.service.ts:155`, `:162-164` — reconciliation adopts any matching provider refund, `failed` included, applies it to the order and never executes the planned reversals.
- **Impact.** A transfer request that timed out after Razorpay created the transfers (or that the driver re-sent, A-011) leaves every leg FAILED with no id: refunds then reverse nothing for those legs, so the platform funds the partner's share of every refund, and two admins pressing "retry transfers" pay the partner twice. A reversal Razorpay rejects (the partner's balance is already settled) keeps its reservation, and every later refund on that order fails with 409 `REVERSAL_EXCEEDS_TRANSFER`. The ledger checks reservations only per order, so all of this stays green.
- **Fix.** Write PENDING transfer intents before the call; on UNKNOWN reconcile with `fetchTransfers(providerPaymentId)`, matching `notes.allocationId`, before any retry; claim legs for retry with a predicated FAILED → RETRYING update. Release or confirm the transfer reservation on every terminal reversal outcome; run `executeReversals` on the adopt path; treat a `failed` provider refund as not created; add an admin reversal retry that first fetches the transfer's reversals; add a ledger check that a transfer reservation belongs to a pending reversal.
- **Test.** `createTransfers` that creates at the mock and then throws UNKNOWN: after reconciliation the local transfers are PROCESSED with provider ids (today FAILED). Two concurrent `retry-transfers` on a FAILED leg make one provider call. A reversal rejected as TERMINAL leaves `reversalReservedPaise === 0` and a second refund on the order executes (today 409).

---

## 6. P1 — correctness and availability

### A-019

**Credential rate-limit keys reset per request (decoy field, whitespace, IPv6); change-password is unthrottled.**
P1 · rate limits · LIVE · CONFIRMED · Phase 2 (with BC-5)

- **Evidence.** `backend/src/middleware/authRateLimit.ts:21-23` keys on the raw body with a fixed precedence (`body.email ?? body.identifier ?? body.phone ?? body.destination ?? body.token`), lower-cased only; the limiter runs before validation (`backend/src/routes/customerAuth.routes.ts:185-186`) and the schemas strip unknown keys, so a decoy `email` picks the bucket and is then discarded. `shared/src/schemas/auth.ts:41` trims emails, so padded variants are new keys for one account. `backend/src/modules/orders/order.service.ts:256-259` matches order tracking by email or phone, so `{ email: random, phone: victim }` passes with a fresh key. The default key is the full IPv6 address. `POST …/auth/change-password` (both realms) has no limiter and no failure counter.
- **Impact.** The 10/min credential limiters collapse to the global 120/min/IP on OTP verify (feeding A-002), login, OTP request, reset, order tracking (enumerating a phone's sequential `CW/{FY}/{n}` orders), checkout place, cart write and coupon; IPv6 clients rotate inside their /64. A hijacked session can brute-force the current password.
- **Fix.** Derive keys after validation from the canonical identifier the route uses (trimmed, lower-cased, normalised phone); make credential schemas `.strict()`; add identifier-only buckets for OTP verify and login; mask IPv6 to /56–/64; add a limiter and failure counting to change-password.
- **Test.** `rateLimitKey('customer-otp-verify', …)` with the same destination and different decoy emails yields equal keys; 11 OTP verifies for one destination, each with a different decoy, make the 11th a 429.

### A-020

**Progressive lockout is a permanent, session-killing denial-of-service lever.**
P1 · authentication (availability) · LIVE · CONFIRMED · Phase 5

- **Evidence.** `backend/src/modules/auth/admin-auth.service.ts:145-147` refuses the correct password while locked; `:159`, `:164` and `backend/src/repositories/adminUser.repository.ts:88` only ever increment the counter (reset on success or reset only), so after the first lock each single failure re-locks; `backend/src/middleware/authenticate.ts:35` (admin) and `:66` (customer) refuse open sessions while locked. Customers: `customer-auth.service.ts:201`, `:206`, `:245`, `:294`; OTP sends are capped per destination for everyone (`otp.service.ts:69-70`).
- **Impact.** Anyone who knows an admin's email (A-060) sends five bad passwords, then one per `LOGIN_LOCK_MINUTES`, and keeps the account locked indefinitely — the last SUPER_ADMIN included — while every request of that admin's open sessions answers 401. Self-service recovery is impossible while mail is `log`. Customers lose password and OTP sign-in.
- **Fix.** Never refuse existing sessions because of a sign-in lock; throttle per (account, client) with exponential back-off instead of a global hard lock; reset the counter when a lock expires; make the lock decision atomic; per-requester OTP budgets; alert on locks.
- **Test.** Admin signs in; an attacker sends five wrong passwords; the earlier cookie's `GET /admin/auth/me` answers 200 (today 401 `ACCOUNT_LOCKED`). After `LOGIN_LOCK_MINUTES`, one wrong then the right password answers 200.

### A-021

**Realm isolation is not enforced at the origin layer: the storefront origin gets credentialed CORS on `/api/v1/admin`.**
P1 · CORS · LIVE · CONFIRMED (exploitation needs script execution on the storefront origin) · Phase 5

- **Evidence.** `backend/src/app.ts:37`, `:41`, `:89` — one allowlist (storefront and admin) with `credentials: true` for every route. `backend/src/modules/auth/realm.config.ts:62`, `:82` declare per-realm `allowedOrigins` that nothing reads; `:56-57` put the readable admin CSRF cookie at `/` on `ADMIN_COOKIE_DOMAIN`.
- **Impact.** Storefront and API are same-site, so SameSite=Lax admin cookies ride along on a credentialed `fetch` from the storefront, and the API answers with `Access-Control-Allow-Origin: <storefront>`. Any XSS or compromised third-party script on the storefront can read admin responses (orders with customer data, exports, users) for an admin who browses the shop in the same browser, and mutate once the CSRF cookie sits on the parent domain. Undermines §12's "two INDEPENDENT realms".
- **Fix.** Enforce `realmConfig(realm).allowedOrigins`: refuse `/api/v1/admin` requests whose `Origin` is present and not `ADMIN_ORIGIN`, and vice versa; keep the admin CSRF cookie host-only.
- **Test.** `GET /api/v1/admin/auth/me` with a valid admin cookie and `Origin: <WEB_ORIGIN>` answers 403 without `Access-Control-Allow-Origin` (today 200 with ACAO and credentials).

### A-022

**Production safety hinges on `NODE_ENV`, which defaults to `development` (fail-open).**
P1 · configuration · LIVE (needs a deployment that forgets `NODE_ENV`) · CONFIRMED · Phase 5

- **Evidence.** `backend/src/config/env.ts:86` — `NODE_ENV: z.enum([…]).default('development'),`; `env.ts:628` — `export const otpDevCodeEnabled = env.NODE_ENV !== 'production';`; the production block (`env.ts:493`) and `productionSecrets.ts` are the only refusals of placeholder secrets and insecure cookies, and only `infra/ecosystem.config.cjs` sets the variable.
- **Impact.** Starting `node dist/server.js` (or a new process manager) without `NODE_ENV` silently echoes OTP codes in `/auth/otp/request` responses (takeover of any customer), accepts the public development JWT, cart and media secrets and the mock's public payment secrets, and disables every production guard.
- **Fix.** Make `NODE_ENV` required with no default outside tests; gate the OTP dev code on an explicit flag that production refuses; log the environment loudly at boot.
- **Test.** Env-schema unit test: an environment without `NODE_ENV` fails to parse; with `NODE_ENV=production` the OTP dev-code flag is refused.

### A-023

**A User-Agent longer than its column breaks login and checkout and drops audit and login-attempt rows.**
P1 · audit, availability · LIVE · CONFIRMED (relies on MySQL's default strict mode) · Phase 5

- **Evidence.** `backend/src/modules/auth/audit.service.ts:121` stores `req.get('user-agent')` untruncated into `AuditLog.userAgent VARCHAR(512)` (`backend/prisma/schema.prisma:52`), and `:101-104` swallow the failure. `LoginAttempt` (`schema.prisma:1308`) and `RefreshToken` (`:1252`) have the same column; `admin-auth.service.ts:116-124` writes the attempt before the audit row. `backend/src/controllers/order.controller.ts:65-66` passes User-Agent and Referer into `Order` (`schema.prisma:1743-1744`). Only `backend/src/modules/leads/enquiry.service.ts:107` truncates.
- **Impact.** An admin sending a User-Agent over 512 characters leaves no audit row for anything they do, and their failed logins leave no LoginAttempt or LOGIN_FAILED row. Legitimate clients with long User-Agents cannot sign in (refresh-token insert) or place orders; both answer 400 `DATABASE_ERROR` (A-053).
- **Fix.** One `requestContext(req)` that truncates User-Agent and Referer to the column sizes and validates the IP, used by auth, audit, checkout and enquiries; truncate every string field before the audit insert; alert on `audit write failed`.
- **Test.** `PATCH /admin/catalog/brands/:id` with a 600-character User-Agent writes an AuditLog row with that request id; `POST /admin/auth/login` with it and the right password answers 200.

### A-024

**Runtime dependencies with advisories reachable from requests: body-parser, sharp, sanitize-html.**
P1 · dependencies · LIVE · CONFIRMED (reachability traced; exploitability per the advisories) · Phase 5

- **Evidence.** `npm audit` (Appendix G): `body-parser@1.20.8` under `express` — GHSA-27r3-jxmh-p828, denial of service through trailing bytes after a compressed body; `express.json()` inflates request bodies by default (`backend/src/app.ts:104`) on every route, unauthenticated. `sharp@0.33.5` — GHSA-f88m-g3jw-g9cj (libvips; the advisory's workaround blocks the GIF, TIFF and VIPS loaders), GHSA-rgj7-g3m4-5g8c (libheif), GHSA-wq5f-xc86-pv6w (librsvg); uploads accept GIF, SVG and AVIF (`backend/src/modules/media/upload.validator.ts:20-26`) and `sharp(buffer).metadata()` runs on every upload (`image.processor.ts:132`). `sanitize-html@2.17.7` — GHSA-x3q4-9hxx-gx8m, GHSA-374f-7chj-9948, GHSA-cv27-6wvh-8x7j (sanitiser bypasses) on admin-authored CMS HTML (`backend/src/modules/cms/htmlSanitizer.ts:68`).
- **Impact.** An anonymous request can tie up or crash a worker; a crafted image from any source an admin uploads exercises known libvips/libheif/librsvg defects (integrity and availability rated high); a CMS editor's HTML can carry a script past the sanitiser to every shopper (the storefront re-sanitises, which is the only remaining layer).
- **Fix.** Upgrade `express`/`body-parser`, `sharp` (0.35.x) and `sanitize-html` within their supported ranges, run the media, CMS and upload suites, and add `sharp.block()` for loaders the product never needs (TIFF, VIPS). Record the triage in `npm audit` output for each phase.
- **Test.** A dependency test asserts the minimum safe versions; a request with `Content-Encoding: gzip` and trailing bytes answers 400 promptly; a TIFF upload is refused.

### A-025

**Anonymous cart writes persist unbounded `customization` JSON.**
P1 · input, availability · LIVE · CONFIRMED · Phase 5

- **Evidence.** `shared/src/schemas/cart.ts:45` — `customization: z.record(z.unknown()).nullish(),`; `backend/src/modules/cart/cart.service.ts:133` stores it as `customizationJson` (`LongText`, `backend/prisma/schema.prisma:1538`); the JSON body limit is 2 MB (`backend/src/app.ts:104`); only IN_CART lines count toward the line cap (`cart.service.ts:105`). Nothing consumes the field before Prompt 11.
- **Impact.** An anonymous client stores about 2 MB of arbitrary JSON per add, each distinct blob a new line, with unlimited saved-for-later lines and a fresh cart per cookie-less request: tens to hundreds of MB per minute per IP of LongText, copied again into `OrderItem` at checkout. Disk, backup and MySQL exhaustion.
- **Fix.** Refuse `customization` until Prompt 11 defines it (or a strict schema with a serialised-size cap such as 2 KB); count every line toward `CART_MAX_LINES`; a 64 KB JSON limit on public routes.
- **Test.** `POST /cart/items` with a 1 MB `customization` answers 413 or 422 (today 201).

### A-026

**Guest COD orders confirm instantly and consume stock with no verification or caps.**
P1 · checkout (abuse) · LIVE · CONFIRMED · Phase 3

- **Evidence.** `backend/src/modules/orders/checkout.service.ts:842`, `:845` — the COD gates are the env switch and the env cap; `:551`, `:556`, `:601` — COD confirmation commits the holds immediately (`unpaidConfirmation: true`, `delta: -reservation.qty`); `:1044` — the guest contact is unverified; `backend/src/routes/order.routes.ts:586` — `authRateLimit('checkout-place')` is keyed per IP and identifier (bypassable, A-019).
- **Impact.** A script (fresh cookie, add item, init with an inline address, place COD) creates CONFIRMED orders of up to ₹50,000, taking ready stock off sale until staff cancel each one, at tens of orders per minute per IP; once SMTP exists it also mails ORDER_CONFIRMED to arbitrary addresses.
- **Fix.** OTP-verify the contact phone before COD (at least for guests), cap open COD orders per phone, email, IP and device, hold stock as a timed reservation until staff confirm dispatch, add bot friction on place; read the COD switch and cap from settings (A-037).
- **Test.** With limiters enabled, guest COD placements beyond the configured cap from one phone are refused (today 20 placements are 20 CONFIRMED orders and 20 stock decrements).
- **Phase 2.** BC-31 closes the first part: a guest init without an email or a phone is 422 `CONTACT_REQUIRED` (Part C). Verifying a guest's contact and the guest COD caps stay in Phase 3.
- **Owner decision O1 (2026-12-09).** Phase 3 built the guest COD caps. The remaining guest verification (switching `payment.cod.guest_verification` to OTP once an SMS driver exists; was Phase 7) is not needed: the shop will not offer cash on delivery.

### A-027

**Order placement is not atomic: a failure after the holds strands stock on a DRAFT order that nothing sweeps.**
P1 · checkout · LIVE · CONFIRMED · Phase 3

- **Evidence.** `backend/src/modules/orders/checkout.service.ts:304-305` promises one transaction, but the number is allocated outside (`:985`), the transaction at `:1037` creates only the DRAFT order, `takeHolds` runs outside it (`:1108`), the split is a second transaction (`:1111-1112`) and the session is linked afterwards (`:1115`). `backend/src/modules/catalog-admin/inventory.service.ts:264-295` commits `reservedQty` alone (`:289` `void ref;`) before `stockReservationRepository.createMany` (`checkout.service.ts:1143-1158`). The sweep, the orphan count and the ledger ignore DRAFT (`backend/src/repositories/order.repository.ts:164`, `:302`; `backend/src/modules/orders/ledgerIntegrity.service.ts:149`). `backend/src/modules/payments/split/split.engine.ts:261` throws when no REMAINDER rule or active primary account exists.
- **Impact.** Any failure after the holds — the split engine throwing because an admin deactivated the primary account, a deadlock, the default 5 s transaction timeout, a crash — leaves a DRAFT order with RESERVED stock and a coupon slot that nothing releases, and the retry creates another order; while misconfigured, every checkout leaks holds.
- **Fix.** One transaction for order, reservations (inventory writes taking `tx`), coupon and allocations, or a compensating catch that releases holds and expires the DRAFT; include stale DRAFT orders in the sweep and the orphan check; add a reconciler check `reservedQty = Σ RESERVED reservations`; correct the comment.
- **Test.** Make `splitService.persistForOrder` reject once and place: no RESERVED StockReservation remains and `reservedQty` is back at its baseline.

### A-028

**Expiry, reconciliation, refund verification, cart cleanup and tracking polls are never scheduled.**
P1 · jobs · LIVE (holds from online payments are LATENT) · CONFIRMED · Phase 3 (reconciliation), Phase 5 (job runner)

- **Evidence.** `backend/src/server.ts:41-49` — the listing reconciler is the only timer. `backend/src/modules/orders/checkout.service.ts:716` `expireStaleOrders` is called only by `backend/tests/orders-api.test.ts:507`; `backend/src/modules/orders/reconciliation.service.ts:30` "Runs on demand from `/admin/orders/reconcile` today; Prompt 17 schedules it." (reachable only through `order.controller.ts:253`); `backend/src/modules/cart/cartExpiry.service.ts:13` (admin route only, `cart.controller.ts:384-385`); `backend/src/modules/fulfilment/tracking.service.ts:373` `syncStale` has no caller. `README.md:587` and PROJECT_CONTEXT §18 L5 promise "the sweep". Local database: a PENDING_PAYMENT order's reservation was still RESERVED 69 days after its expiry.
- **Impact.** Abandoned online checkouts keep stock and coupon holds until somebody presses "reconcile" (`CHECKOUT_HOLD_MINUTES` is enforced by nothing); PENDING_VERIFICATION refunds and stale refund locks — which §20 says only reconciliation may resolve — stay forever; carts are never ABANDONED or EXPIRED; in-flight shipments are never refreshed. `expireStaleOrders` is also the wrong job to schedule: it expires without asking the provider (A-139).
- **Fix.** A leased job runner on the existing MaintenanceTask model (one row per job) scheduling reconciliation (which expires holds after asking the provider), refund verification, checkout-session expiry, cart cleanup, tracking polls and housekeeping (A-114), with per-item failure isolation and a per-job metric; document the cron alternative in `infra/README.md`.
- **Test.** With fake timers and two runner instances, an order whose `expiresAt` passed becomes EXPIRED with its reservation and coupon released after one interval, without the admin route, and exactly one instance held the lease.

### A-029

**Payment confirmation cannot be resumed once the payment compare-and-set has won.**
P1 · payments · LATENT · CONFIRMED · Phase 3

- **Evidence.** `backend/src/modules/orders/checkout.service.ts:486` wins the payment compare-and-set, then three independent writes follow (`:508` order update, `:518` `commitHolds`, `:520` transition); `:497-503` return early when `won` is false. `backend/src/modules/orders/reconciliation.service.ts:60`, `:67` count a no-op confirmation as "confirmed".
- **Impact.** Any exception or worker death after the payment row is CAPTURED (a PM2 memory recycle or deploy kill while transfers run inline, a deadlock in `commitHolds`, ORDER_CHANGED) leaves the order PENDING_PAYMENT with a captured payment. Replay, `verify` and reconciliation all short-circuit, and a later expiry turns it into A-016.
- **Fix.** Make confirmation idempotent on the order: one transaction for the payment compare-and-set and the order's `paymentStatus`/`paidPaise`/status compare-and-set; drive holds, transfers and notifications from re-runnable steps keyed on order state; when `won` is false, continue if the order is not yet CONFIRMED.
- **Test.** Make `orderStateMachine.transition` reject once during a capture webhook (event FAILED), replay it: the order is CONFIRMED (today PENDING_PAYMENT with a CAPTURED payment, replay reports PROCESSED).

### A-030

**The admin status endpoint can set REFUNDED, CANCELLED or EXPIRED without moving money or releasing holds.**
P1 · order state machine · LIVE · CONFIRMED · Phase 3 (moved from Phase 5 on 2026-12-06, lead decision D5: it is the admin's P0 ADM-08, and its fix existed on `work/phase1-2`)

- **Evidence.** `shared/src/schemas/order.ts:182` — `status: z.enum(ORDER_STATUSES),`; `backend/src/controllers/order.controller.ts:182-185` calls `orderStateMachine.transition` directly; `backend/src/modules/orders/orderStateMachine.ts:96-97` — REFUNDED only requires `paidPaise > 0`.
- **Impact.** Anyone with `order.order.update` (no refund permission) can mark a paid order CANCELLED (no refund row; the money is simply kept), mark it REFUNDED (customer-visible, terminal, `refundedPaise` 0, so a real refund can no longer move the status), or cancel or expire a PENDING_PAYMENT order without releasing its holds.
- **Fix.** Restrict the endpoint to fulfilment edges; route cancellation through `orderService` and refund states only through the refund service; guard REFUNDED with `refundedPaise >= paidPaise`.
- **Test.** `POST /admin/orders/:id/status { status: 'REFUNDED' }` on a paid CONFIRMED order answers 409 (today 200).

### A-031

**Checkout `verify` treats a valid signature as a captured payment.**
P1 · payments · LATENT · SUSPECTED (harmful only with manual capture, which the stored `captureMode` setting contemplates) · Phase 3

- **Evidence.** `backend/src/modules/orders/checkout.service.ts:451`, `:456` — `verify` confirms with `source: 'VERIFY'`, no `capturedPaise` and no provider fetch; `:491` — `capturedPaise: input.capturedPaise ?? order.grandTotalPaise`; `backend/src/drivers/payment/razorpay.payment.driver.ts:321` — `capturePayment` is never called; `backend/src/modules/payments/paymentAdmin.service.ts:288-289` — `captureMode` is stored and never read.
- **Impact.** Under manual capture (or a capture that times out) the order is CONFIRMED and shipped, Route transfers are requested on an uncaptured payment, and Razorpay auto-refunds the payment after the window: goods shipped, money returned.
- **Fix.** On verify, fetch the payment and mark CAPTURED only when it is `captured`; otherwise AUTHORIZED, and with `captureMode = MANUAL` capture explicitly before confirming.
- **Test.** Provider fetch returns `authorized`; a valid-signature `POST /checkout/verify` leaves the order unconfirmed and the payment AUTHORIZED.

### A-032

**`payment.authorized` can overwrite a CAPTURED payment back to AUTHORIZED.**
P1 · webhooks · LATENT · CONFIRMED (interleaving not executed) · Phase 3

- **Evidence.** `backend/src/modules/orders/webhook.service.ts:304` checks CAPTURED on a stale read, then `:308-310` write AUTHORIZED unconditionally through `backend/src/repositories/payment.repository.ts:55`. Razorpay: a payment can already be captured when `payment.authorized` is delivered, and delivery order is not guaranteed.
- **Impact.** Order CONFIRMED with an AUTHORIZED payment: refunds are blocked ("no captured payment"), `retry-transfers` answers NO_CAPTURED_PAYMENT, the ledger stays green.
- **Fix.** `updateMany({ where: { id, status: 'PENDING' }, data: { status: 'AUTHORIZED', … } })`; never downgrade a payment status.
- **Test.** Pause the authorized handler after its read, run the captured webhook to completion, resume: the payment stays CAPTURED.

### A-033

**The webhook pipeline has no stale-lock recovery or re-drive, is not 2xx-fast, and replay breaks a live lock.**
P1 · webhooks · LATENT · CONFIRMED · Phase 3

- **Evidence.** `backend/src/repositories/payment.repository.ts:403` claims only `processingLockedAt: null`; `backend/src/modules/orders/webhook.service.ts:97`, `:112` answer every redelivery of a known id DUPLICATE whatever the stored status; `:151` replay clears any lock; `:173` dispatches inline, including transfer calls (`checkout.service.ts:526-527`); `backend/src/config/env.ts:293` `WEBHOOK_REPLAY_WINDOW_MINUTES` is never read; `webhook.service.ts:192` computes `exhausted` and only changes a message; `:411` stamps processing time as the settlement time.
- **Impact.** A worker killed mid-dispatch leaves the event PROCESSING forever and Razorpay's redeliveries are swallowed; an event stored just before a crash is never claimed; replaying a PROCESSING event runs a second concurrent dispatch (two `failOrder`s, A-005); handlers that call the provider exceed Razorpay's 5 s response budget, causing redeliveries.
- **Fix.** Persist and acknowledge, then process asynchronously through the job runner; lease-based claims (`processingLockedAt IS NULL OR < now − lease`) also used by replay; a scheduled re-driver for RECEIVED, FAILED (below `WEBHOOK_MAX_ATTEMPTS`) and stale PROCESSING; process a redelivery whose stored row is not PROCESSED or IGNORED; enforce the replay window on `created_at`; provider timestamps.
- **Test.** A `WebhookEvent` PROCESSING with a lock an hour old is redelivered: the order is CONFIRMED (today DUPLICATE and unchanged). A capture webhook whose transfer call takes 6 s is answered within 1 s.

### A-034

**Refund verification is not safe under concurrent runs.**
P1 · refunds · LATENT · SUSPECTED (needs two overlapping reconciliation runs) · Phase 3

- **Evidence.** `backend/src/repositories/payment.repository.ts:330-331` — `reclaimStaleLocks` is a plain `findMany` that claims nothing; `backend/src/modules/payments/refund/refund.service.ts:754` checks `capacityConfirmed` on a read; `refundReservation.ts:129` guards only against underflow; `refund.service.ts:829` sets the flag afterwards.
- **Impact.** Two runs (two admins on reconcile, or a future unleased timer) process the same refund: with a second refund reserved on the same order, the second confirm consumes the other refund's reservation and counts the first refund twice; in the "provider has no such refund" branch both runs release another refund's held capacity (breaking H7).
- **Fix.** Claim each refund with a predicated update; set `capacityConfirmed` with `WHERE capacityConfirmed = false` in the same transaction as the order increment and skip the increment when it matched nothing; lease the job.
- **Test.** R1 PENDING_VERIFICATION and R2 reserved on one order, the provider reporting R1 processed: `Promise.all` of two verifications raises `refundedPaise` by exactly R1 and leaves R2's reservation intact.

### A-035

**The financial year and tax-document dates are not computed in IST.**
P1 · time zones (GST) · LIVE · CONFIRMED for the code (the host zone is not pinned) · Phase 5

- **Evidence.** `backend/src/modules/orders/orderNumber.service.ts:20-21` uses host-local `getFullYear()`/`getMonth()`; `backend/src/modules/documents/invoice.service.ts:95` derives the invoice FY from `now`, `:256` prints `order.placedAt`; `backend/src/modules/documents/pdf.renderer.ts:102-104` prints UTC dates; `infra/ecosystem.config.cjs:50-51` sets no `TZ`.
- **Impact.** On a UTC host the first orders and invoices of each financial year continue the previous year's series (`2027-03-31T19:00Z` is 1 April 00:30 IST but FY 2026-27), and invoices issued between 00:00 and 05:30 IST on the 1st of a month print the previous month (wrong GSTR-1 period). On an IST host the number and the printed date disagree at the boundary.
- **Fix.** One `istDateParts(instant)` helper for FY keys and printed dates; the invoice date is the issue instant and its FY derives from that instant; inject the clock.
- **Test.** Under `TZ=UTC`, `financialYearKey(new Date('2027-03-31T19:00:00Z')) === '2027-28'`, and an invoice issued at that instant prints `01/04/2027`.

### A-036

**Credit notes misstate GST.**
P1 · documents (GST) · LATENT · CONFIRMED (split arithmetic re-computed) · Phase 3

- **Evidence.** `backend/src/modules/documents/invoice.service.ts:302-303` splits with `Math.round(entry.taxPaise / 2)` while the invoice uses `shared/src/money.ts:314` `Math.trunc(taxPaise / 2)`; `:298`, `:345`, `:349`, `:350` — lines only, shipping and rounding 0, total = refund amount; `backend/src/modules/orders/order.service.ts:347`, `:351` — the cancellation refund has no items; `backend/src/modules/orders/ledgerIntegrity.service.ts:478` compares the total the service copied from the refund (tautological).
- **Impact.** Every odd tax amount reverses CGST and SGST swapped against the invoice; a refund including shipping or rounding prints lines that do not add up to the total; a cancelled paid order's credit note reverses no tax at all, so its output GST is overpaid.
- **Fix.** Persist CGST, SGST and IGST on `RefundItem` (the calculator already computes them) and print those; add shipping and rounding rows with their tax share; build cancellation refunds through `calculateRefund`; ledger: lines + shipping + rounding = total and per-head tax never exceeds the invoice's.
- **Test.** A full refund of a line with odd tax issues a credit note whose CGST and SGST equal the invoice's; a cancelled invoiced order's credit note carries the order's tax.

### A-037

**Admin payment settings are saved but never read.**
P1 · configuration (R8) · LIVE · CONFIRMED · Phase 3

- **Evidence.** `backend/src/modules/payments/paymentAdmin.service.ts:42-43`, `:46-47`, `:305` store `payment.cod.enabled`, `payment.cod.max_order_paise`, capture mode and hold minutes; checkout reads the env instead (`backend/src/modules/orders/checkout.service.ts:17`, `:842`, `:845`, `:1035`); `backend/src/modules/payments/split/split.service.ts:166` reads the env flag; `backend/src/modules/orders/order.service.ts:314` ignores the cancellation window; `backend/prisma/seed/30-payment-settings.ts:101`, `:111` resync the split flag's value on every seed.
- **Impact.** An admin who switches COD off during a fraud spike, or lowers the COD cap, sees "saved" while checkout keeps accepting COD up to the env default of ₹50,000; the COD fee, hold time, capture mode, split switch and cancellation window do nothing. Violates R8.
- **Fix.** Read the settings (cached, invalidated on update) in `assertProviderAllowed`, `methodsFor`, `createOrder`, the split service and cancellation; delete settings that are meant to stay env-only; stop the seed writing the value.
- **Test.** `PUT /admin/payments/settings { codEnabled: false }`, then a COD placement answers 422 `COD_UNAVAILABLE` (today a CONFIRMED order).

### A-038

**COD money is never recorded, so delivered COD orders show nothing paid and cannot be refunded.**
P1 · COD · LIVE · CONFIRMED · Phase 3

- **Evidence.** `backend/src/modules/orders/checkout.service.ts:542-548` — the only COD payment write is PENDING with `isTransferable: false`; `backend/src/modules/fulfilment/shipment.service.ts:360` delegates collection to the crew or courier and nothing records the outcome; `backend/src/modules/payments/refund/refund.service.ts:147` refuses refunds when `paidPaise <= 0`.
- **Impact.** Delivered COD orders keep `paidPaise 0` and a PENDING payment forever: collected cash never reaches the ledger or the reports, there is no remittance reconciliation, and a returned COD order cannot be refunded through the system (refunds happen off-system, unaudited).
- **Fix.** A "COD collected" action (admin, or courier webhook) that compare-and-sets the COD payment to CAPTURED and sets `paidPaise` through the same predicated path; a COD refund workflow (bank transfer); remittance reconciliation.
- **Test.** COD order, manual shipment delivered and marked collected: `order.paidPaise === grandTotalPaise` and the COD payment is CAPTURED (today 0 and PENDING).
- **Owner decision O1 (2026-12-09).** Phase 3 built "COD collected" and offline COD refunds. The courier COD remittance (was Phase 10) is not needed: the shop will not offer cash on delivery.

### A-039

**Cancelling a confirmed order never returns its stock.**
P1 · order state machine, stock · LIVE · CONFIRMED · Phase 2 (moved from Phase 5 on 2026-12-06: BC-9 advertises the cancel to shoppers, so it must stop draining stock first)

- **Evidence.** `backend/src/modules/orders/order.service.ts:314` allows cancelling CONFIRMED and PROCESSING orders; `:324` releases holds, but the reservations were CONSUMED at confirmation (`checkout.service.ts:589`), so nothing is released; the cancellation refund has no items (`order.service.ts:347`), so the restock loop (`refund.service.ts:862`) iterates nothing although `restockRequested` defaults to true (`schema.prisma:2099`).
- **Impact.** Every pre-dispatch cancellation of a confirmed COD order permanently removes its units from sale.
- **Fix.** When cancelling a committed order, `adjust(+qty, 'ORDER_CANCELLED')` per CONSUMED reservation, made idempotent by a reservation status compare-and-set (CONSUMED → RETURNED).
- **Test.** COD order (stock 10 → 9 at confirmation), then `POST /admin/orders/:id/cancel`: `stockQty === 10` (today 9).

### A-040

**The ledger verifier and reconciliation cannot see most of the money failures above.**
P1 · ledger · LIVE · CONFIRMED · Phase 3

- **Evidence.** `backend/src/modules/orders/ledgerIntegrity.service.ts:85` (`paid_equals_captured` passes for a closed order holding captured money), `:149` (DRAFT excluded), `:315` (reservations checked per order only); `backend/src/modules/orders/reconciliation.service.ts:38` (PENDING_PAYMENT only); `backend/src/repositories/payment.repository.ts:76` (`capturedWithoutTransfers` reported, never repaired); `razorpay.payment.driver.ts:380` (`fetchTransfers` unused). Found during the Phase 1 coverage work: `reconciliation.service.ts:164-167` only logs when `applyToOrder` refuses an adopted provider refund (`REFUND_EXCEEDS_PAID`, say), so the refund stays PROCESSED with `capacityConfirmed = false`, is never retried and never reaches `GET /admin/payments/attention`; only the ledger check `processed_refunds_equal_order_refunded` shows it.
- **Impact.** The L4 control reports `ok` for money on closed orders (A-016), a captured payment on an unconfirmed order (A-029), payment and order status disagreeing (A-032), DRAFT orders holding stock (A-027), leaked transfer reservations (A-018) and refund items against line counters. Reconciliation never inspects PAYMENT_FAILED orders, never lists an order's payments at the provider, never reconciles transfers or reversals, and one exception aborts the run before refund verification.
- **Fix.** A check per condition above; reconcile open orders and recently closed ones (within the 3-day capture window) against the provider's order payments, transfers against payment transfers; per-order failure isolation.
- **Test.** For the end states produced by the A-014, A-016 and A-029 tests, `ledgerIntegrityService.verifyOrder(id).ok === false` (today `true`).

### A-041

**Shipment and return status writes are read-then-write; the compare-and-set helpers are never called.**
P1 · shipment state machine · LIVE · CONFIRMED · Phase 4

- **Evidence.** `backend/src/repositories/shipment.repository.ts:74-80` (`update`, `where: { id }`) is used for every status write while `transitionStatus` (`:87-93`, `where: { id, status: fromStatus }`) has no caller; `backend/src/modules/fulfilment/tracking.service.ts:236`, `:264`, `:275-277`, `:416-421`; `backend/src/modules/fulfilment/shipment.service.ts:510`, `:524-525`, `:764-765`; returns: `backend/src/repositories/return.repository.ts:66-72` unused, `backend/src/modules/fulfilment/return.service.ts:340-343`.
- **Impact.** Two admins (or an admin and a poll) moving one shipment both pass the check against the same snapshot: a DELIVERED shipment goes back to OUT_FOR_DELIVERY after "delivered" was emailed; a cancel that waited on the courier overwrites PICKED_UP with CANCELLED and frees the units for a second parcel; approve and reject of one return land in either order.
- **Fix.** Route every status change through `transitionStatus`; on a miss reload and re-evaluate (courier path) or answer 409 `SHIPMENT_CHANGED`/`RETURN_CHANGED`; add both to the §37 register and `tests/predicated-writes.test.ts`.
- **Test.** Two `setStatus` calls (DELIVERED and OUT_FOR_DELIVERY) on the same IN_TRANSIT snapshot with `Promise.all`: exactly one fails and the final status is the winner's.

### A-042

**Two concurrent shipment creates ship the same units twice.**
P1 · shipments · LIVE · CONFIRMED · Phase 4

- **Evidence.** `backend/src/modules/fulfilment/shipment.service.ts:267` computes the remaining quantity with no lock and only the insert is transactional (`:348-349`); the over-shipping guard is a plain aggregate read (`backend/src/repositories/shipment.repository.ts:108`); `Idempotency-Key` is optional on the route (`fulfilment.routes.ts:597`).
- **Impact.** A one-wardrobe order: two simultaneous creates both read remaining 1 and both draft a parcel; both can get AWBs and be picked up. The same race doubles COD (A-007).
- **Fix.** Open the transaction first, lock the order row (`SELECT … FOR UPDATE`), recompute the remaining quantity inside it, then insert.
- **Test.** 1-unit order, `Promise.all` of two manual creates: one 422 and Σ shipped quantity 1 (today 2).

### A-043

**An RTO_DELIVERED or LOST parcel dead-ends the order.**
P1 · shipments · LIVE · CONFIRMED · Phase 4

- **Evidence.** `backend/src/repositories/shipment.repository.ts:108` counts RTO_DELIVERED and LOST as shipped; `backend/src/modules/fulfilment/shipmentStateMachine.ts:31`, `:33` make them terminal and `:54-61` exclude them from fulfilment; `:202` derives PROCESSING for a lone RTO/LOST parcel, which SHIPPED may not move to (`orderStateMachine.ts:28`); `shipment.service.ts:714` refuses to cancel RTO_DELIVERED.
- **Impact.** The customer refuses the sofa: RTO_INITIATED → RTO_DELIVERED. No replacement parcel can be created (remaining is 0), the parcel cannot be cancelled, and the order stays SHIPPED forever. LOST behaves the same. The only exits are database edits.
- **Fix.** Treat RTO_DELIVERED and LOST as void for the over-ship check and give the order a legal way forward (a SHIPPED → PROCESSING re-dispatch edge, or SHIPPED → CANCELLED/REFUNDED for a full RTO).
- **Test.** A manual shipment driven to RTO_DELIVERED, then a new manual create answers 201 (today 422 `SHIPMENT_EMPTY`).

### A-044

**Late or out-of-order courier updates move a shipment backwards.**
P1 · shipments · LATENT (courier webhooks and polls) · CONFIRMED · Phase 10 (moved from Phase 4: lead decision D1, Phases 4–5; courier updates only)

- **Evidence.** `backend/src/modules/fulfilment/shipmentStateMachine.ts:24`, `:26-28` allow backward edges (OUT_FOR_DELIVERY → IN_TRANSIT, RTO_INITIATED → IN_TRANSIT, …) and `:23` gives IN_TRANSIT no RTO_DELIVERED edge; `backend/src/modules/fulfilment/tracking.service.ts:241` stores our clock as the provider time and `:264` checks only the edge.
- **Impact.** A late "in transit" scan lands after "RTO initiated" and is accepted; the next day "RTO delivered" is an illegal edge and is ignored, so the shipment is stuck IN_TRANSIT and the order SHIPPED forever; OUT_FOR_DELIVERY → IN_TRANSIT regressions are visible to the customer.
- **Fix.** Store the courier's event time and ignore updates older than it; keep backward edges for admin corrections only; add RTO-scoped edges.
- **Test.** Apply RTO_INITIATED (t2), IN_TRANSIT (t1 < t2), RTO_DELIVERED: the shipment ends RTO_DELIVERED (today IN_TRANSIT).

### A-045

**Provider calls are retried blindly: the gateway's VALIDATION hole and the Shiprocket driver's POST retries.**
P1 · shipping provider · LATENT · CONFIRMED · Phase 10 (moved from Phase 4: lead decision D1, Phases 4–5; provider calls only)

- **Evidence.** `backend/src/modules/fulfilment/providerGateway.service.ts:189-195` treats a FAILED/VALIDATION journal row as "safe to repeat" and then runs the call unclaimed (`:206-209`, `:227-228`); `backend/src/drivers/shipping/shiprocket.shipping.driver.UNVERIFIED.ts:323`, `:353`, `:362-363`, `:370` retry every method up to `SHIPPING_MAX_RETRIES` (2) on TIMEOUT and TRANSPORT (`backend/src/drivers/shipping/shipping.driver.ts:48-50`, `backend/src/config/env.ts:320-321`); PROJECT_CONTEXT §19: "A timed-out shipping call is never retried blindly".
- **Impact.** After one validation failure, a later timeout is retried with nothing recorded; within one journaled operation the driver re-sends create-order, AWB, pickup, cancel and NDR POSTs after a timeout — duplicate courier orders, AWBs and pickups ("a duplicate wardrobe on a lorry"), and up to ~61 s per request.
- **Fix.** Re-claim the journal row atomically on the safe-to-repeat path and never call a driver without a claimed row; retry only GETs and failures known to happen before the request left; surface TIMEOUT and 5xx on a POST immediately as UNKNOWN; jitter and `Retry-After`.
- **Test.** Fake client whose first `POST /orders/create/adhoc` throws `AbortError`: `createOrder` rejects with `kind === 'TIMEOUT'` after exactly one POST. Validation failure, then timeout, then success: the third call answers 409 `PROVIDER_OPERATION_DUPLICATE` and the driver ran twice.

### A-046

**The Shiprocket driver contradicts the published API (status codes, cancellation, order payload).**
P1 · Shiprocket · LATENT · CONFIRMED against apidocs.shiprocket.in (Appendix I) · Phase 10 (moved from Phase 4: lead decision D1, Phases 4–5; the Shiprocket driver)

- **Evidence.** Status map: `backend/src/modules/fulfilment/shipmentStateMachine.ts:106`, `:114`, `:117`, `:150` map 15 → UNDELIVERED and 19 → OUT_FOR_DELIVERY (published: 15 Pickup Rescheduled, 19 Out For Pickup) and the webhook reads `current_status_id` (`shiprocket.shipping.driver.UNVERIFIED.ts:786`), a different code space from the published table. Cancellation: `:683` treats any 2xx with a message as cancelled and a documented 204 No Content as refused (`shipment.service.ts:754-757`). Order payload: an empty `billing_email` for registered customers (`shipment.service.ts:930`, driver `:421`), the pickup location id instead of its name (`shipment.service.ts:936`, driver `:738`), 0.5 cm dimensions when none are given (`shipment.service.ts:362`, `shipping.driver.ts:302`; the docs require more than 0.5), `sub_total` ignoring `codAmountPaise` (driver `:446-447`), forward-order fields sent to the return-order endpoint (`:472`), country `IN` instead of `India` (`:420`).
- **Impact.** "Out for pickup" scans tell customers the parcel is out for delivery; successful cancellations are reported as refused and messages are read as success; registered customers' orders are refused; COD parcels collect the wrong amount; return pickups cannot be created.
- **Fix.** Rebuild the code map from the published table and read `shipment_status_id`; treat 200/202/204 as accepted and move AWB cancellations to CANCELLATION_REQUESTED; send the customer's email, the pickup nickname, real dimensions, COD fields from `codAmountPaise`, and a return-specific payload. Rename the driver file only once fixtures prove it (Phase 4).
- **Test.** `mapProviderStatus('OUT FOR PICKUP', '19')` is null; the official webhook sample parses to `providerStatusCode === '18'`; a 204 to `/orders/cancel` is `cancelled: true`; a registered-customer COD order's payload has a non-empty `billing_email` and parcel 2 is `Prepaid`.

### A-047

**No admin route can raise a return while customer returns are off, so the §22 process cannot run.**
P1 · returns · LIVE · CONFIRMED · Phase 5

- **Evidence.** PROJECT_CONTEXT §22: "an admin raises it in the console"; the only HTTP caller of `returnService.create` is the customer controller (`backend/src/controllers/fulfilment.controller.ts:431`), whose route answers 404 while `FEATURE_CUSTOMER_RETURNS` is off (`backend/src/routes/fulfilment.routes.ts:770-772`); the admin return routes are list, detail, approve, reject, receive, inspect and complete (`:667-720`).
- **Impact.** No ReturnRequest can be created in production, so approve → receive → inspect → restock → refund is unreachable; staff fall back to raw refunds with restock flags, bypassing inspection.
- **Fix.** `POST /admin/orders/:orderNumber/returns` (`order.order.update`, CSRF, idempotency, Zod, OpenAPI, `.http`) calling `returnService.create` with an admin actor.
- **Test.** With customer returns off, an admin create for a delivered order answers 201 with status REQUESTED.

### A-048

**After a return's refund executes, the order stays RETURN_REQUESTED and `paymentStatus` never moves.**
P1 · returns · LATENT (behind A-047) · CONFIRMED · Phase 5

- **Evidence.** `backend/src/modules/orders/orderStateMachine.ts:31` — `RETURN_REQUESTED: ['RETURNED', 'DELIVERED'],` and nothing transitions to RETURNED; `backend/src/modules/payments/refund/refund.service.ts:835`, `:837`, `:843` skip the payment status when the order edge is illegal; `backend/src/modules/fulfilment/return.service.ts:510-511` — `complete` never restores the order status (only reject and cancel do, `:374`, `:576`).
- **Impact.** After a completed, refunded return the customer sees "Return requested" forever and `paymentStatus` stays CAPTURED although everything was refunded.
- **Fix.** On completion move RETURN_REQUESTED → RETURNED when no other return is open; set `paymentStatus` independently of the status edge.
- **Test.** Extend `tests/returns.test.ts:380`: after the refund executes the order is RETURNED/REFUNDED and `paymentStatus === 'REFUNDED'`.

### A-049

**A trashed product or deleted variant in a cart makes the whole cart, every cart write and checkout answer 404.**
P1 · cart · LIVE · CONFIRMED · Phase 5

- **Evidence.** `backend/src/modules/pricing/pricingContext.loader.ts:62-63` promises carts keep pricing their own lines, but `:307`, `:325-326`, `:347-348`, `:358-359` filter deleted rows and throw "Product not found"/"Variant not found"; `backend/src/modules/cart/cart.service.ts:430-431` quotes every cart response; soft deletes: `backend/src/repositories/product.repository.ts:355`, `backend/src/modules/catalog-admin/variant.admin.service.ts:411`.
- **Impact.** "Move to trash" or deleting a variant makes `GET /cart`, the header badge, every cart write, wishlist move-to-cart and checkout fail with 404 for every shopper holding that line; the shopper cannot even see the cart to remove it; autoFix removes the line and still answers 404; merge silently drops a valid coupon.
- **Fix.** For cart and checkout quotes load deleted products and variants and price them as UNAVAILABLE lines (or exclude unsellable lines before the engine and map by line id).
- **Test.** Add a product to a guest cart, soft-delete it, `GET /cart` answers 200 with an UNAVAILABLE issue for that line (today 404); same for a deleted variant.

### A-050

**CATALOG_ONLY products can never be added to a cart or a wishlist.**
P1 · cart · LIVE · CONFIRMED · Phase 5

- **Evidence.** PROJECT_CONTEXT §45 makes CATALOG_ONLY reachable for "wishlist, CMS, cart"; `backend/src/modules/cart/cart.service.ts:326`, `:414` resolve lines with `storefrontRepository.findIndexableById` (`backend/src/repositories/storefront.repository.ts:34-36`, `:230-231`), the search set; `backend/src/modules/wishlist/wishlist.service.ts:136` reuses it.
- **Impact.** A product listed in categories but kept out of search shows on listings and its page, but "Add to cart" and the wishlist heart answer 404 "That product is not available".
- **Fix.** Resolve cart and wishlist lines with the reachability predicate (`findReachableById`), not the search set.
- **Test.** Extend the visibility walk in `catalog-correctness.test.ts` with cart add and wishlist add: 201 for every reachable visibility (CATALOG_ONLY is 404 today).

### A-051

**Cart cleanup detaches every cart idle for more than 6 h from its owner.**
P1 · cart · LIVE (when an admin runs cleanup) · CONFIRMED · Phase 5

- **Evidence.** `backend/src/modules/cart/cartExpiry.service.ts:20-23` marks stale ACTIVE carts ABANDONED; `backend/src/repositories/cart.repository.ts:212-213` sets `activeOwnerKey: null` with no `lastActivityAt` re-check; the owner's cart is found only through that key (`cart.repository.ts:28`, `cart.service.ts:92`); `backend/src/config/env.ts:245-246` — customer TTL 180 days, abandon after 6 h.
- **Impact.** The first cleanup gives every guest and signed-in shopper untouched for 6 h an empty cart; abandoned-cart recovery points at carts their owners can no longer see; a cart written between the read and the update is detached mid-session.
- **Fix.** ABANDONED stays the owner's cart (keep the key; flip back to ACTIVE on the next write); release the key only on EXPIRED, CONVERTED or MERGED; predicate the update on `lastActivityAt`; lease the job.
- **Test.** Guest adds an item, `lastActivityAt` 7 h back, cleanup, `GET /cart` with the same cookie still shows the line.

### A-052

**Edits to a published CMS page go live immediately, bypassing the publish gate.**
P1 · CMS · LIVE · CONFIRMED · Phase 5

- **Evidence.** PROJECT_CONTEXT §26: "it may not be _shown to customers_ half-finished"; `backend/src/modules/cms/page.service.ts:177`, `:181`, `:228`, `:237`, `:470` validate with the save-time schema and write the live rows with no status check; `backend/src/modules/cms/pageRenderer.service.ts:169-170` filter only inactive and out-of-window blocks.
- **Impact.** An editor drags a hero slider onto the live home page (zero slides, the §26 example) and customers see the empty block at once; removing every block publishes a blank page; restoring an old revision republishes references to deleted products or media.
- **Fix.** Render from the last published revision (edits are a draft until "Publish"), or run the publish blockers on every write to a PUBLISHED or SCHEDULED page and refuse with 422.
- **Test.** Publish a valid page, add a `HERO_SLIDER` with no slides: 422 or an unchanged public render (today the public render contains the empty slider).

### A-053

**Database outages, pool exhaustion and transaction timeouts are answered 400 and logged as warnings.**
P1 · dependency failure · LIVE · CONFIRMED (P2024 and P2028 certainly; connection-loss codes at query time SUSPECTED) · Phase 5

- **Evidence.** `backend/src/middleware/errorHandler.ts:71-74` — every unmapped Prisma code becomes `400 DATABASE_ERROR`; `:164-165` logs it as a warning; `:103` answers a `PrismaClientValidationError` with 422.
- **Impact.** Pool exhaustion (`pool_timeout=20`), the default 2 s interactive-transaction wait and a MySQL drop look like bad client input: nothing alerts on 5xx, clients and proxies do not retry, and logs bury it. Overflowing values (A-023) and missing tables after a skipped migration also become 400s.
- **Fix.** Map P1001, P1002, P1008, P1017, P2024, P2028, `PrismaClientInitializationError` and `PrismaClientRustPanicError` to 503 `SERVICE_UNAVAILABLE` with `Retry-After`, logged at error; P2000 to 422; P2021/P2022 and validation errors to 500.
- **Test.** A P2024 error through `errorHandler` yields 503 and an error-level log (today 400, warning).

### A-054

**A full search reindex clears the index first, runs inside the request with no lease, and an interruption leaves search empty.**
P1 · jobs, search · LIVE · CONFIRMED · Phase 5

- **Evidence.** `backend/src/modules/storefront/searchAdmin.service.ts:157`, `:165` — the job is RUNNING and `if (full) await search.clear(entityType);`; `backend/src/modules/storefront/searchIndexer.service.ts:500` re-prices every product before writing any document; `backend/src/repositories/listingIndex.repository.ts:159` — the reconciler detects only stale listing rows, not missing documents.
- **Impact.** `POST /admin/search/reindex?full=true` empties storefront search and suggestions for the whole rebuild (10 s at 3,600 products, 142 s at 50,000); two clicks run two clear-and-rebuilds; a deploy or crash mid-run leaves the job RUNNING forever and the index partly empty, and nothing repairs it.
- **Fix.** Rebuild without clearing (new generation and switch, or upsert then prune); run it as a leased background job that answers 202; teach the reconciler to detect missing documents.
- **Test.** Make `listingIndexService.rebuildAll` throw during a full reindex: the PRODUCT `SearchDocument` count is unchanged (today 0).

### A-055

**A failed upload poisons media de-duplication: the ghost row is returned as a successful upload forever.**
P1 · media · LIVE · CONFIRMED · Phase 5

- **Evidence.** `backend/src/modules/media/media.service.ts:279`, `:282-284` create the Media row (`path: pending/<sha>`, `status: 'PROCESSING'`) before the bytes are stored; `:270-272` return any row with the same checksum as `deduplicated: true`; `backend/src/repositories/media.repository.ts:140` ignores the status; `backend/src/controllers/media.controller.ts:228` runs garbage collection as a dry run only.
- **Impact.** One failure in processing or storage (disk full, an S3 error, a sharp failure, a crash) leaves a PROCESSING row; every later upload of the same file answers 201 with that broken row, whose URL then reaches product galleries; partial renditions stay on disk.
- **Fix.** Store under a provisional key and create the row as READY, or mark the row FAILED on error; make the checksum lookup skip FAILED and stale PROCESSING rows; reap stuck rows.
- **Test.** Make `storage.put` reject once, upload (5xx), upload the same bytes again: `deduplicated: false` and status READY (today the `pending/` row).

### A-056

**Root npm scripts target the removed frontend workspaces: `typecheck`, `build` and `dev` fail.**
P1 · tooling, deployment · LIVE · CONFIRMED · Phase 0

- **Evidence.** `package.json:10-15` still lists `frontend/web` and `frontend/admin` (both now separate repositories); `package.json:17`, `:19-21`, `:23` run them in `dev`, `dev:web`, `dev:admin`, `build` and `typecheck`. `infra/README.md:42-46` deploys with `npm run build` ("compiles shared, then backend, then both frontends").
- **Impact.** `npm run typecheck` — a required quality gate — exits 1 after checking `shared` and `backend`; the deploy runbook's build step exits non-zero (the backend is built, then the script fails); `npm run dev` cannot start.
- **Fix.** Point the root scripts at the workspaces this repository has (`shared`, `backend`) and correct the runbook and README lines; with one app left, `dev` no longer needs `concurrently` (critical `shell-quote` advisory, Appendix G), which goes. Dropping the workspaces themselves changes the lockfile: A-143.
- **Test.** `npm run typecheck` and `npm run build` exit 0 from a clean checkout.

### A-057

**`npm run preflight` hard-codes 45 binary-collated columns; a correct database has 46.**
P1 · deployment gate · LIVE · CONFIRMED · Phase 0

- **Evidence.** `backend/scripts/preflight.ts:176`, `:181` — `binary === 45`; `backend/src/db/caseSensitiveColumns.ts` registers 46 columns (`ImportJob.fileChecksum` arrived with `20260925100000_import_job_checksum`); `backend/tests/collation.test.ts:175` proves registry and database agree; the local-stack database reports 46.
- **Impact.** The pre-deploy gate fails on every correctly migrated database, so operators learn to ignore it.
- **Fix.** Compare the database with the registry's exact `(table, column)` pairs and name any registered column that is not binary and any binary column that is not registered. Put `backend/scripts` under the backend typecheck: `backend/tsconfig.json:13` covers `src`, `tests` and `prisma` only, so the gate never checked this script.
- **Test.** Against the harness database the collation check is PASS with the registry's count; with one registered column switched to `utf8mb4_unicode_ci` it is FAIL and names the column (a count check passes that database at 45).

### A-058

**BC-5: the storefront's SSR token is ignored, so every server render shares one per-IP limit.**
P1 · client integration (storefront) · LIVE · CONFIRMED · Phase 2

- **Evidence.** `frontend_clearwood/src/lib/api/server.ts:55` and `src/lib/api/proxy-client.ts:25` send `x-cw-internal`; `backend/src/middleware/rateLimiter.ts:15` — `skip: () => isTest,`; no `INTERNAL_SSR_TOKEN` exists in the backend; `backend/src/config/env.ts:388` (`RATE_LIMIT_MAX` 120); `backend/src/app.ts:186`.
- **Impact.** All server renders and proxy routing checks share one 120/min bucket from the storefront host's IP; BC-13 revalidation re-renders many pages together; when the bucket is spent pages fail. Shoppers behind one carrier NAT share cart-write and product-view budgets.
- **Fix.** BC-5 exactly as written in `frontend_clearwood/docs/prompts/02B-backend-urls-seo-limits.md` (32+ character `INTERNAL_SSR_TOKEN`, `timingSafeEqual`, loopback socket check, named auth limiters never skipped, principal keys for `cart-write` and `product-view`), plus the nginx lines and production values in the handoff.
- **Test.** The seven BC-5 tests listed in 02B (token + loopback skips; non-loopback, spoofed `X-Forwarded-For` and unset token do not; two guest carts behind one IP get separate budgets; a forged cart cookie falls back to IP keying).

### A-059

**Manual-collection edits in the admin destroy the curated order.**
P1 · client integration (admin) · LIVE · CONFIRMED · Phase 2

- **Evidence.** `admin_clearwood/src/features/catalog/collections/tabs/products-tab.tsx:32`, `:84`, `:114`, `:179` read members from the product list sorted by name and PUT that list back on every add or remove (`:119` documents the limitation); `backend/src/modules/catalog-admin/collection.admin.service.ts:220`, `:226` delete every member and renumber from array order; `:93` returns no members or positions, and the product list cannot sort by collection position (`backend/src/repositories/product.repository.ts:13`); the storefront shows collections in that position order (`productQuery.service.ts:119`, `listing.repository.ts:211`).
- **Impact.** Every add or remove on a MANUAL collection silently re-sorts it alphabetically on the storefront; the previous merchandising order is deleted and cannot be recovered.
- **Fix (backend, additive).** Expose membership in position order (`GET /admin/catalog/collections/{id}/products` → `{ productId, position }[]`, or `sort=collectionPosition` with `collectionId`) and make the PUT keep the positions of retained ids and append new ones; the admin then builds its list from position order (handoff).
- **Test.** Positions C=0, A=1, B=2; PUT `[A, B, C, D]`; the storefront collection lists C, A, B, D (today A, B, C, D).

### A-163

**Route transfers are recorded PROCESSED unless Razorpay answered `failed`, and transfer webhooks overwrite a leg's status in any order.**
P1 · payments (Route split) · LATENT · CONFIRMED (the code paths; Razorpay's ordering of transfer events and its answer to reversing an unprocessed transfer are SUSPECTED) · Phase 3 (found during the Phase 1 coverage work)

- **Evidence.** `backend/src/modules/payments/split/split.service.ts:274`, `:287` — `isFailed = result.status === 'failed'`; any other status, `created` and `pending` included, is stored PROCESSED with `processedAt`, and `backend/src/modules/payments/refund/refund.service.ts:104` reverses exactly the PROCESSED legs. `backend/src/modules/orders/webhook.service.ts:381-391` — `onTransfer` writes FAILED or PROCESSED by id with no ordering or terminal-state predicate, the transfer twin of A-013.
- **Impact.** The local record of what a partner holds drifts from Razorpay's: a refund can try to reverse a transfer Razorpay has not processed (a rejected reversal then blocks later refunds, A-018), and a redelivered or out-of-order event can return a leg already offered for retry to PROCESSED, or mark a settled leg FAILED.
- **Fix.** Map provider statuses explicitly (`processed` → PROCESSED, `created`/`pending` → PENDING, `failed` → FAILED, `reversed`/`partially_reversed` recorded as such); move a transfer forward only, with a predicated update; reverse only legs Razorpay reports processed; same table for webhooks and `createTransfers`.
- **Test.** A transfer created `pending` is stored PENDING and a refund does not reverse it (today PROCESSED and reversed); `transfer.failed` followed by a redelivered `transfer.processed` leaves the leg FAILED (today PROCESSED).

### A-167

**CART-scope discount rules and FREE_SHIPPING rule actions are accepted by the admin API and never applied; every loaded rule is reported as applied.**
P1 · pricing · LIVE · CONFIRMED · Phase 5 (found during the Phase 1 coverage work)

- **Evidence.** `shared/src/schemas/pricing.ts:377` accepts `scope: LINE | CART` and `:56` the action types `PERCENT`, `FIXED` and `FREE_SHIPPING` for `POST`/`PATCH /api/v1/admin/pricing/discount-rules`. The engine runs step 7 only for `candidate.scope === 'LINE'` (`backend/src/modules/pricing/pricing.engine.ts:491`) and skips every `FREE_SHIPPING` action (`:517`); no other step reads a rule's scope or actions. `:787` then pushes every rule in the context into `appliedRuleIds`, matched or not.
- **Impact.** A cart-wide promotion ("₹2,000 off orders above ₹50,000") or a free-shipping rule saves, shows as active in the admin and changes no price, against R8/R9; the breakdown's `appliedRuleIds` claims rules that did nothing, so the audit trail of a price is wrong.
- **Fix.** Apply CART-scope rules after the line rules against the eligible subtotal (spread across lines like the coupon, with the same stacking rules), apply `FREE_SHIPPING` in step 9 as a coupon does, and record only matched rules; until then refuse `CART` and `FREE_SHIPPING` with 422 rather than store a rule that cannot work.
- **Test.** An active CART rule of ₹2,000 above ₹50,000 takes ₹2,000 off a ₹60,000 cart and nothing off a ₹40,000 one (today nothing off either); a FREE_SHIPPING rule zeroes shipping; `appliedRuleIds` lists only the rule that matched.

### A-181

**Courier webhook events repeat the flaws Phase 3 removed from Razorpay's.** P1 · shipping, webhooks · LATENT (the courier webhook is not mounted yet, A-089) · CONFIRMED · Phase 10 (moved from Phase 4: lead decision D1, Phases 4–5; the courier webhook) (found by the Phase 3 bug-class sweep, classes 2, 3, 5, 7)

- **Evidence.** `backend/src/modules/fulfilment/tracking.service.ts:87` stores a redelivery as `${providerEventId}:dup:${Date.now()}` (two in one millisecond collide; A-012's sibling) and `:95` swallows that insert's failure (`.catch(() => undefined)`); `:111-114` answers a failed first insert `DUPLICATE`, so the courier stops redelivering an event never stored; `:134` replay writes RECEIVED and clears `processingLockedAt` with a plain update, taking a live worker's lock; `:145`, `:160-187` use the old `webhookEventRepository.claim`/`release` (`backend/src/repositories/payment.repository.ts:921-935`, an unpredicated status write, the one exception `tests/predicated-writes.test.ts` allows); nothing re-drives a courier event that failed or whose processor died (A-033's re-driver covers Razorpay only).
- **Impact.** Once Shiprocket's webhook is mounted, courier updates can be lost (never stored, yet acknowledged), processed twice (a replay beside a live worker) or never retried, and parcels then show stale statuses.
- **Fix.** Give courier events A-033's pipeline: the event id from the provider or a body digest, store then acknowledge (a failed insert is a retryable 5xx), process in the worker on a lease with the predicated release and the re-driver; replay through the same lease.
- **Test.** As A-012 and A-033's for Razorpay, on a courier fixture: a redelivery inside one millisecond, a failed insert answered 5xx, a replay beside a live lease, a stale lease re-driven.

### A-182

**Generated customer codes can collide or be guessed.** P1 · coupons, accounts · LIVE · CONFIRMED · Phase 5 (found by the Phase 3 bug-class sweep, class 2)

- **Evidence.** `backend/src/modules/pricing/pricingAdmin.service.ts:429-436` (`bulkGenerate`) draws single-use coupon codes from `Math.random()` (not a CSPRNG: its state can be recovered from a few outputs) and checks for an existing code before creating it, with no handling of the unique index the check races; every other token in the code base uses `node:crypto`. `backend/src/modules/auth/customer-auth.service.ts:68-70` makes a referral code from 4 random bytes (32 bits) for a `@unique` column (`backend/prisma/schema.prisma:1229`), and sign-up (`:297`, `:449`) does not retry a collision.
- **Impact.** A shopper who holds one code of a batch can predict others; two concurrent batches can fail half-way on the unique index. By about 100,000 customers some sign-up has likely failed with a 500 on a referral-code collision (birthday bound ≈ 69 %).
- **Fix.** `crypto.randomInt` for coupon codes, created with a retry on the unique violation; a longer referral code (8 bytes) generated with the same retry.
- **Test.** A batch is drawn from `crypto` (stub `randomInt`); a forced collision on either code retries and succeeds.

---

## 7. P2 — performance, maintainability, documentation, defence in depth

P2 items are written compactly: evidence, impact, fix, test.

### A-060

**Account enumeration through the lockout code, register, OTP request and reset timing.** P2 · authentication · LIVE · CONFIRMED · Phase 7

- **Evidence.** `backend/src/modules/auth/admin-auth.service.ts:147-148` answers `ACCOUNT_LOCKED` with `lockedUntil` where an unknown email gets `INVALID_CREDENTIALS` (`:137`); `customer-auth.service.ts:137` answers 409 for an existing account; `:245` runs `assertUsable` only for existing accounts; `admin-auth.service.ts:406`, `:411`, `:422` return at once for unknown addresses and do token and mail work for known ones. Contradicts §12 ("byte-identical for known and unknown addresses").
- **Impact.** Five bad passwords plus one tell whether an account exists; register and OTP request tell directly. Feeds A-001 and A-020.
- **Fix.** Generic `INVALID_CREDENTIALS` for locked or blocked accounts (reason in logs and audit); a neutral register response; OTP request always 200; move reset work off the request path.
- **Test.** The sixth wrong admin login for an existing email answers exactly like an unknown email.

### A-061

**Logout-all and password changes leave access tokens alive; refresh sessions have no absolute lifetime.** P2 · sessions · LIVE · CONFIRMED · Phase 7

- **Evidence.** `backend/src/middleware/authenticate.ts:38` — the only per-token revocation check is the admin `permissionVersion`; customer tokens have none and `sid` is never checked. `admin-auth.service.ts:326`, `:385`, `:487` revoke refresh families only (contrast `admin-user.service.ts:322`). `token.service.ts:153` — sliding refresh expiry.
- **Impact.** A stolen access token works for up to 15 minutes after logout-all or a password reset; a stolen refresh token used once per TTL never expires.
- **Fix.** Bump `permissionVersion` (admins) or a new `tokenVersion` (customers) on logout-all and password change; store each family's creation time and refuse rotation past an absolute maximum.
- **Test.** Device B calls logout-all; device A's access token answers 401 on `/auth/me` (today 200 until expiry).

### A-062

**Email, phone and first-password changes need no re-authentication.** P2 · authentication · LIVE · CONFIRMED · Phase 7

- **Evidence.** `backend/src/modules/auth/customer-auth.service.ts:440`, `:455` (new email or phone stored on a session alone, unverified); `:488` (an OTP-only account gets a first password with no proof).
- **Impact.** A 15-minute stolen session becomes a permanent takeover.
- **Fix.** Require the current password or a fresh OTP for these changes; verify the new identifier before switching; notify the old one.
- **Test.** With only a session cookie, `PATCH /auth/me { email: new }` answers 401/403 `STEP_UP_REQUIRED`.

### A-063

**The email-verification token is not bound to the address and forces `status: ACTIVE`.** P2 · authentication · LIVE · CONFIRMED · Phase 7

- **Evidence.** `backend/src/modules/auth/customer-auth.service.ts:590` invalidates outstanding tokens only when a new one is requested, not when the email changes (`:455`); `:621-623` set `emailVerifiedAt` and `status: 'ACTIVE'`.
- **Impact.** Request a link for address A, change the email to B, redeem the A link: B is marked verified. A customer blocked after requesting a link can unblock themselves within 24 h.
- **Fix.** Bind the token to the address (store a hash) and compare on redemption; invalidate on email change; never change status from BLOCKED here.
- **Test.** Send verification, change the email, redeem: `VERIFY_TOKEN_INVALID`.

### A-064

**The SVG sanitiser is regex-based and bypassable; S3 presigned uploads skip validation and never register a row.** P2 · uploads · LIVE (not exploitable today: helmet's CSP and `nosniff` reach `/media`) · CONFIRMED · Phase 7

- **Evidence.** `backend/src/config/env.ts:193` allows SVG by default; `backend/src/modules/media/upload.validator.ts:108`, `:135`, `:166` match unprefixed tag names only, so `<x:script xmlns:x="http://www.w3.org/2000/svg">` survives; `backend/src/controllers/media.controller.ts:96`, `:104` and `backend/src/drivers/storage/s3.storage.ts:242` sign a PUT with the client's content type, no sniffing or size cap, and create no Media row.
- **Impact.** A media uploader can store script-bearing SVG (local) or arbitrary HTML or JS (S3); the day media is served by nginx, S3 or a CDN without the API's headers, it is stored XSS on the media origin; every presigned upload is an orphan.
- **Fix.** Drop SVG from the default allowlist or sanitise with a DOM-based SVG sanitiser (or rasterise); serve user SVG with `Content-Security-Policy: sandbox` or as an attachment from a cookieless origin; allowlist presign content types, enforce size, validate the object and register it through a "complete" call; decide the malware-scanning hook left at `upload.validator.ts:180` (ClamAV on the host or an object-scanning function).
- **Test.** `validateUpload` of the prefixed-script SVG answers `UNSAFE_SVG`.

### A-065

**Upload limits: no decoded-pixel cap, 300 MB buffered per request, import buffered before the permission check.** P2 · uploads (availability) · LIVE · CONFIRMED (memory figures SUSPECTED) · Phase 7

- **Evidence.** `backend/src/modules/media/image.processor.ts:156` — `sharp(buffer, { failOn: 'none' })` with sharp's default ~268 MP limit; `backend/src/middleware/upload.ts:12-15` — `multer.memoryStorage()`, 15 MB × 20 files (`env.ts:186-187`); `backend/src/routes/adminCatalog.routes.ts:1303`, `:1313` run multer before the controller's permission checks (`catalogAdmin.controller.ts:1040`, `:1068-1070`); `infra/ecosystem.config.cjs:65-67` — 384 MB heap, 512 MB restart.
- **Impact.** Any authenticated admin, even one without catalog permission, can make a worker buffer 300 MB before the 403; a 16k × 16k image makes libvips allocate about a gigabyte; PM2 then recycles the worker mid-request.
- **Fix.** `limitInputPixels` around 40 MP and reject oversize dimensions from `metadata()` first; a route-level `requireAnyPermission` before multer and `files: 1` on import routes; disk storage or one file at a time.
- **Test.** An admin without import permissions posting 20 × 15 MB files answers 403 without multer consuming the body; a 20000 × 20000 PNG answers 422.

### A-066

**Anonymous write amplification: beacons, votes and `GET /wishlists` write rows; the quote endpoint is a coupon oracle.** P2 · rate limits · LIVE · CONFIRMED · Phase 7

- **Evidence.** `backend/src/modules/cms/banner.service.ts:197` with `banner.repository.ts:142` upsert a ContentView row for any id; `backend/src/controllers/storefront.controller.ts:247` takes the view-dedupe key from the client; `searchAnalytics.service.ts:50` marks any `queryLogId` clicked; FAQ and help votes have no dedupe; `shared/src/schemas/pricing.ts:100` + `pricing.engine.ts:801` echo `appliedCouponCode` from `POST /pricing/quote` (no limiter, `pricing.routes.ts:281`); `backend/src/controllers/cart.controller.ts:234` + `wishlist.service.ts:49` create a row and a cookie on every cookie-less `GET /wishlists` (contradicts §17); admin "Try a search" is logged as a customer search (`admin_clearwood/src/features/search/search-test.tsx:23`). Found during the Phase 1 coverage work: `backend/src/controllers/order.controller.ts:72-73` resolves a cookie-less guest twice for `POST /checkout/init`, so a second random id gets an empty ACTIVE cart that nothing points at before the request answers `CART_EMPTY`.
- **Impact.** Unbounded ContentView and Wishlist growth from anonymous traffic; inflatable banner CTR, FAQ helpfulness and product popularity; coupon-code guessing at 120/min/IP; polluted search analytics.
- **Fix.** Touch only existing, live entities; per-IP limiters and server-side (IP, day) dedupe on beacons; drop `couponCode` from the quote or put it behind the coupon limiter and full validation; a read-only `GET /wishlists`; an admin search preview that skips the log.
- **Test.** `POST /content/banners/<unknown>/impression` creates no row; two cookie-less `GET /wishlists` leave the count unchanged and set no cookie.
- **Admin.** The admin's C10 (`admin_clearwood/docs/CURRENT_STATE.md` §5) has the same root, reads that write: its "Try a search" is logged as a customer search and checking an old address counts a visit; the admin says so beside both tools (recorded in Phase 2).

### A-067

**The idempotency ledger is shared by all guests, ignores path parameters and ignores the principal in its unique key.** P2 · idempotency · LIVE · CONFIRMED (cross-guest replay needs a key collision) · Phase 7

- **Evidence.** `backend/src/middleware/idempotency.ts:62` (every guest is principal `null`), `:67` + `backend/prisma/schema.prisma:803` (`@@unique([scope, key])`), `:29` (the hash covers body and query, not params), `:15` (the comment promises per-principal scope); import commit runs the middleware before multer (`adminCatalog.routes.ts:1302-1303`).
- **Impact.** Two guests with the same key and body get each other's stored responses (cart, placement prefill); one principal reusing a key across ids (two checkout sessions, two variants) silently gets the first response; a second admin reusing a key gets `IDEMPOTENCY_KEY_REUSED`.
- **Fix.** Scope rows by (scope, principal or guest cart session, key); hash the path parameters; compute the hash after parsing.
- **Test.** Guests A and B posting the same key and body to `/cart/items` each get their own cart.

### A-068

**Production surface: public `/docs` and `/openapi.json`, switchable CSRF, an unused form parser, broad CORP, driver disclosure.** P2 · hardening · LIVE · CONFIRMED · Phase 7

- **Evidence.** `backend/src/app.ts:151`, `:156` mount `/openapi.json` (471 KB) and `/docs` in every environment, outside the rate limiter; `backend/src/config/env.ts:151` allows `CSRF_ENABLED=false` and the production block (`:493`) does not refuse it; `app.ts:105` — `express.urlencoded` serves no route (login CSRF by form post is blocked only because the CORS callback rejects foreign and `null` origins, verified live); `app.ts:86` — `crossOriginResourcePolicy: cross-origin` on every response; `/api/v1/version` and `/ready` disclose the drivers (`payment: mock`, `otp: log`).
- **Impact.** The full admin API map is public in production; one env typo disables CSRF; reconnaissance aid.
- **Fix.** Serve `/docs` and `/openapi.json` outside production only (or behind admin auth); refuse `CSRF_ENABLED=false` in production; remove the form parser; set CORP `cross-origin` only on `/media`; trim driver details from public responses in production.
- **Test.** With `NODE_ENV=production`, `GET /docs` answers 404; parsing `NODE_ENV=production` with `CSRF_ENABLED=false` fails.

### A-069

**Body-parser errors become 500 with an internal hint; P2002 details leak constraint names.** P2 · errors · LIVE · CONFIRMED (seen live) · Phase 7

- **Evidence.** `backend/src/middleware/errorHandler.ts:111` maps only `entity.parse.failed` and `entity.too.large`; everything else falls to `INTERNAL_SERVER_ERROR` (`:133`) with `{ hint: error.message }` outside production (`:169`) — live: `Content-Encoding: br2` answers 500 "unsupported content encoding". `:43` — `details: { target: error.meta?.target ?? null }`.
- **Impact.** Anonymous clients generate error-level 5xx at will; 409s disclose unique-index names.
- **Fix.** Map body-parser errors by type (`encoding.unsupported`/`charset.unsupported` → 415, `request.aborted` → 400, `parameters.too.many` → 413) as operational; drop or allowlist `target`.
- **Test.** A JSON body with `Content-Encoding: br2` answers 415 logged at warn.

### A-070

**Logging hygiene: debug by default, unmasked OTP destinations, capability tokens in logged URLs and rate-limit keys.** P2 · logging · LIVE · CONFIRMED · Phase 7

- **Evidence.** `backend/src/config/env.ts:389-391` default `LOG_LEVEL` `debug`, copied by the runbook (`backend/.env.example:294`, `infra/README.md:55`); `backend/src/drivers/otp/log.otp.ts:19` logs the full destination in production (mail masks it, `log.mail.ts:31`); `backend/src/middleware/httpLogger.ts:19` and `errorHandler.ts:156` log full URLs (`/wishlists/shared/{token}`, `/media-signed/…?signature=…`, `q=<email>`); `backend/src/middleware/authRateLimit.ts:21-23` puts emails, phones and lowercased tokens into limiter keys (Redis key names when Redis is on); redaction covers one nesting level (`config/logger.ts:10`).
- **Impact.** Phone numbers and emails of everyone requesting an OTP accumulate in production logs; share tokens and signed URLs are readable by log readers; Redis key names carry personal data. No usable credential is logged: reset tokens are case-sensitive and lowercased in the key.
- **Fix.** Default `LOG_LEVEL` to `info` in production; mask destinations; log `req.path` or route templates; key limiters on `sha256(identifier)` and never on `body.token`; deep redaction paths.
- **Test.** With production settings, `LogOtpDriver.send` logs a masked destination; `rateLimitKey(…, { token: 'Secret' })` contains no `secret`; parsing a production env without `LOG_LEVEL` yields `info`.

### A-071

**The safe-link check is bypassed with a backslash (`/\evil.example`).** P2 · input · LIVE · CONFIRMED · Phase 7

- **Evidence.** `shared/src/schemas/cms.ts:42` — `(value.startsWith('/') && !value.startsWith('//')) || /^https:\/\/[^\s/]+/i.test(value)`.
- **Impact.** Browsers normalise `\` to `/`, so `/\evil.example` becomes `//evil.example`: an open redirect from navigation items, banners and CMS calls to action (§26 does not treat admins as a trust boundary).
- **Fix.** Reject backslashes and control characters, or parse with `new URL(value, base)` and require the base origin for relative links (a tightening of a shared schema: recorded in `docs/CONTRACT_CHANGES.md`).
- **Test.** `linkUrlSchema.safeParse('/\\evil.example').success === false`.

### A-072

**The password blocklist has 20 entries.** P2 · authentication · LIVE · CONFIRMED · Phase 7

- **Evidence.** `backend/src/modules/auth/password.service.ts:52` — `const COMMON_PASSWORDS = new Set([` with 20 literals.
- **Impact.** Common breached passwords that meet the 10-character minimum (`Password@123`) are accepted for admins and customers (ASVS 2.1.7).
- **Fix.** Ship an offline top-100k breached-password list (or a k-anonymity breach-check driver) and check it in `assertPolicy`.
- **Test.** `assertPolicy('Password@123')` throws.

### A-073

**R2 gaps: seven routes without a params schema, unvalidated queries, a 7-digit pincode, a coerced boolean.** P2 · validation · LIVE · CONFIRMED · Phase 8

- **Evidence.** No params schema: `backend/src/routes/adminCatalog.routes.ts:839`, `:847` (`/catalog/attribute-values/:valueId`), `cms.routes.ts:576`, `:584` (`/cms/pages/:id/blocks/:blockId`), `:599` (revision restore), `content.routes.ts:405` (`/seo/preview/:type/:id`), `app.ts:183` (`/sitemap-:section.xml`). Unvalidated queries: `content.controller.ts:29`, `faq.controller.ts:110`, `pricing.controller.ts:507`, `:539`. `shared/src/schemas/pricing.ts:126` accepts a 7-digit pincode (live: `…/price?pincode=5600581` → 200 while serviceability answers 422). `shared/src/schemas/cms.ts:402` — `preview: z.coerce.boolean()` (the repo's own warning at `schemas/common.ts:50`).
- **Impact.** Unbounded strings reach queries and the audit log (`AuditLog.entityId` is 64 characters, so an overlong id silently drops the audit row); impossible pincodes are priced; `?preview=false` means true. No injection found.
- **Fix.** `validate({ params, query })` everywhere; reuse `pincodeSchema`; `booleanQuerySchema`.
- **Test.** `PATCH /admin/cms/pages/{id}/blocks/<65 chars>` answers 422; `…/price?pincode=5600581` answers 422.

### A-074

**CMS revision restore skips the current sanitiser, writes the redirect before the rename, and blocks are unversioned.** P2 · CMS · LIVE · CONFIRMED · Phase 5 (moved from Phase 7: lead decision D1, Phases 4–5; with A-052)

- **Evidence.** `backend/src/modules/cms/page.service.ts:470` replaces blocks with stored `configJson` without `blockValidator.validate` and today's iframe allowlist; `:451` records the slug redirect before the page update (unlike `update()`, `:125`); `:228` updates blocks without a version.
- **Impact.** A security response (removing an iframe host) is undone by restoring an older revision; a failed restore leaves an orphan redirect; two editors on one block overwrite each other.
- **Fix.** Re-validate and sanitise restored blocks with current settings; write the redirect after the update in one transaction; version blocks with `updateVersioned`.
- **Test.** Save an iframe from host H, remove H from the allowlist, restore the revision: the iframe is stripped.

### A-075

**Tax on successive partial refunds drifts above the line's tax.** P2 · refunds · LATENT · CONFIRMED (re-computed) · Phase 3

- **Evidence.** `backend/src/modules/payments/refund/refundCalculator.ts:182-183`, `:268` — tax per refund is rounded from a proportion of the remaining line.
- **Impact.** A 3-unit line with 100 paise tax refunded one unit at a time returns 34 + 34 + 33 = 101 paise of tax; credit notes over-reverse output tax.
- **Fix.** Track refunded tax (per head) on the order item and refund `taxPaise − refundedTaxPaise` proportionally.
- **Test.** Three single-unit refunds of that line refund exactly 100 paise of tax.

### A-076

**CGST and SGST are not computed independently.** P2 · tax · LIVE · CONFIRMED · Phase 3 (owner decision: it moves a displayed paisa)

- **Evidence.** `shared/src/money.ts:314-315` — `const cgst = Math.trunc(taxPaise / 2); return { cgstPaise: cgst, sgstPaise: taxPaise - cgst, … }`, applied per line at `backend/src/modules/pricing/pricing.engine.ts:708`.
- **Impact.** Every odd-paisa line carries SGST = CGST + 1; across an order SGST can exceed CGST by the number of lines, although they are separate levies at half the rate each.
- **Fix.** Compute each half on the taxable value with half-up rounding and derive the line tax as their sum (documenting the ≤ 1 paisa difference); this changes quotes, so it ships with a contract note and the owner's approval.
- **Test.** An intra-state line with taxable 56,108 paise at 18 % yields equal CGST and SGST.

### A-077

**`transition()` lets `context.data` override the target status; history is written outside the compare-and-set.** P2 · order state machine · LIVE · CONFIRMED (no current caller passes `status`) · Phase 5

- **Evidence.** `backend/src/modules/orders/orderStateMachine.ts:139-141` spread `context.data` after `status: to`; `:157` writes history in a separate statement.
- **Impact.** A future caller passing `data: { status }` writes a status the table never validated; a crash between the compare-and-set and the history insert leaves an unaudited change.
- **Fix.** Spread `data` first and `status: to` last (or reject a `status` key); write history in the same transaction.
- **Test.** `transition(order, 'PROCESSING', { data: { status: 'DELIVERED' } })` leaves PROCESSING.

### A-078

**PARTIALLY_REFUNDED is a dead end for fulfilment.** P2 · order state machine · LATENT · CONFIRMED · Phase 3

- **Evidence.** `backend/src/modules/orders/orderStateMachine.ts:33` — `PARTIALLY_REFUNDED: ['REFUNDED'],`; `backend/src/modules/fulfilment/shipment.service.ts:817` skips any order transition the table refuses.
- **Impact.** After one line of a two-line order is refunded, the order can never become SHIPPED or DELIVERED; status tracking and delivery notifications stop silently.
- **Fix.** Carry refund state in `paymentStatus` and keep `status` for fulfilment.
- **Test.** Partial refund on a CONFIRMED two-line order, then ship and deliver the other line: status DELIVERED.

### A-079

**GST document numbering gaps on failure, and two invoices for one order under concurrency.** P2 · documents · LIVE · CONFIRMED · Phase 5

- **Evidence.** `backend/src/modules/documents/invoice.service.ts:111` (existence check), `:124` (number allocated), `:129` (storage write), `:131` (row insert); `backend/prisma/schema.prisma:2650` — `@@index([orderId, type])`, not unique.
- **Impact.** A failure after allocation burns a number (a gap in the GST series); two concurrent issues create two tax invoices for one order.
- **Fix.** One TAX_INVOICE per order in the schema; allocate and insert in one transaction; render and store after commit, idempotent on the key.
- **Test.** `Promise.all` of two invoice issues for one order leaves one TAX_INVOICE row.

### A-080

**A place replay returns a misleading result; a failed order pins the checkout session.** P2 · checkout · LIVE · CONFIRMED · Phase 3

- **Evidence.** `backend/src/modules/orders/checkout.service.ts:941-942`, `:947` — a replay reports provider RAZORPAY, no `providerOrderId` and `requiresPayment` from `paymentStatus`; `:182`, `:207` — `init` reuses the ACTIVE session and never clears `orderId`.
- **Impact.** A replayed COD placement says "pay with Razorpay"; after a failed payment the shopper cannot place a new order for that cart.
- **Fix.** Persist and return the provider and `providerOrderId` on replay; close or reset the session when its order fails.
- **Test.** Place with the mock in the `timeout` scenario (order PAYMENT_FAILED), init again, place: a new order or a retryable payment.

### A-081

**Return quotes round per unit; return eligibility, concurrency and window gaps.** P2 · returns · LATENT (behind A-047) · CONFIRMED · Phase 5

- **Evidence.** `backend/src/modules/fulfilment/return.service.ts:238-239` (per-unit `Math.round`), `:45`, `:146` (PARTIALLY_REFUNDED orders are returnable and `fulfilledQty` is not checked), `:213`, `:264` (no lock between the returnable read and the insert), `:165-167` with `:582-600` (the window restarts after a rejected return).
- **Impact.** The amount shown differs from the refund paid; goods still in the warehouse can be "returned"; two creates over-return one chair; a rejected return grants a fresh window.
- **Fix.** Use `calculateRefund`/`splitPaise` for previews; require delivered quantities; lock the order row in `create`; base the window on the first DELIVERED transition.
- **Test.** A CONFIRMED order with a partial refund refuses `returnService.create` with `ORDER_NOT_RETURNABLE`.

### A-082

**Report date ranges are UTC instants with an inclusive end.** P2 · reports · LIVE · SUSPECTED (depends on the admin sending date-only strings) · Phase 5

- **Evidence.** `shared/src/schemas/fulfilment.ts:448-449` — `from`/`to` are `z.coerce.date()`; `backend/src/repositories/report.repository.ts:22` — `placedAt: { gte: from, lte: to }`.
- **Impact.** `to=2027-03-31` excludes almost all of the last day, and every day and FY boundary is 5 h 30 m off IST.
- **Fix.** Interpret dates as IST calendar days: `[from 00:00 IST, (to + 1 day) 00:00 IST)`.
- **Test.** An order placed 31 March 14:00 IST appears in the report to `2027-03-31`.

### A-083

**Split persistence reads through the global client inside an interactive transaction.** P2 · checkout · LIVE · SUSPECTED (needs a load measurement) · Phase 3

- **Evidence.** `backend/src/modules/orders/checkout.service.ts:1111-1112` open a transaction; `backend/src/modules/payments/split/split.service.ts:168`, `:81` read rules, accounts and facts through the global `prisma`.
- **Impact.** With `connection_limit=8`, eight concurrent placements each hold a transaction connection while waiting for a second one: pool timeouts or the 5 s transaction timeout fail placements after holds were taken (A-027).
- **Fix.** Compute the split before opening the transaction and use `tx` only for the insert.
- **Test.** Sixteen concurrent placements against `connection_limit=8` all succeed.

### A-084

**A failed order-status sync after a shipment write is never repaired.** P2 · shipments · LIVE · CONFIRMED · Phase 4

- **Evidence.** `backend/src/modules/fulfilment/tracking.service.ts:259-261` return early when the status did not change, so `:296` (`syncOrderStatus`) never runs on replay or poll; `:187` marks the event FAILED.
- **Impact.** If the sync throws after the last parcel's DELIVERED write, the order stays SHIPPED: no delivered email, no return window.
- **Fix.** Always call the idempotent `syncOrderStatus` on that path, or write the shipment and sync in one transaction.
- **Test.** Make the transition throw once while processing DELIVERED, replay: the order is DELIVERED.

### A-085

**Duplicate shipped and delivered emails when two workers derive the same transition.** P2 · notifications · LIVE · CONFIRMED · Phase 4

- **Evidence.** `backend/src/modules/orders/orderStateMachine.ts:139`, `:147` — the compare-and-set loser is told it succeeded; `backend/src/modules/fulfilment/shipment.service.ts:814`, `:819`, `:832-836` both dispatch; `notification.service.ts:116` has no once-per-order guard; `:834` names the first forward parcel ever created.
- **Impact.** Two "your order was delivered" emails (§24 promises one), possibly naming a cancelled parcel with no AWB.
- **Fix.** Dispatch only when this call won; a unique (event, order) guard for once-per-order events; pick a live parcel.
- **Test.** Deliver both parcels of a two-parcel order concurrently: exactly one ORDER_DELIVERED notification row.

### A-086

**No provider-operation reconciliation; non-repeatable failures permanently block a shipment.** P2 · shipping provider · LATENT · CONFIRMED · Phase 10 (moved from Phase 4: lead decision D1, Phases 4–5; provider calls only)

- **Evidence.** `backend/src/modules/fulfilment/providerGateway.service.ts:193`, `:299`; `backend/src/repositories/shipment.repository.ts:434` (`findUnfinished`, unused).
- **Impact.** After a 429, 401 or DNS failure `createOrder` answers 409 forever although the courier did nothing; the only way out (cancel and re-create) causes the duplicate the journal exists to prevent; crashed calls stay PENDING forever.
- **Fix.** A reconcile action that asks the provider and marks the operation; a leased sweep over unfinished operations; classify 429, 401 and pre-send transport errors as repeatable.
- **Test.** MOCK auth failure then success on AWB assignment: the second call succeeds.

### A-087

**`cancel()` promises CANCELLATION_REQUESTED for OUT_FOR_DELIVERY and UNDELIVERED, but the machine refuses it.** P2 · shipments · LIVE · CONFIRMED · Phase 4

- **Evidence.** `backend/src/modules/fulfilment/shipment.service.ts:722-727` vs `backend/src/modules/fulfilment/shipmentStateMachine.ts:24`, `:26`.
- **Impact.** The two states in which customers most often ask to stop a delivery answer 409.
- **Fix.** Add the CANCELLATION_REQUESTED edges, or route those states through NDR/RTO and document it.
- **Test.** Cancelling an UNDELIVERED shipment yields CANCELLATION_REQUESTED.

### A-088

**NDRs are never resolved; acting on a stale one asks the courier to return a delivered parcel.** P2 · shipments · LIVE · CONFIRMED · Phase 4

- **Evidence.** `backend/src/modules/fulfilment/ndr.service.ts:47`, `:102`, `:127` (`resolve` has no caller); `tracking.service.ts:308`.
- **Impact.** Delivered parcels keep open NDRs; acting RETURN on one sends a return request to the courier for a delivered parcel.
- **Fix.** Resolve NDRs when a shipment reaches a final state; refuse `act` unless the shipment is UNDELIVERED.
- **Test.** UNDELIVERED → OUT_FOR_DELIVERY → DELIVERED leaves the NDR RESOLVED.

### A-089

**The courier webhook is not mounted, the poller is never scheduled, and the MOCK courier is seeded active in production.** P2 · shipping wiring · LATENT · CONFIRMED · Phase 4 (the MOCK courier in production) and Phase 10 (the courier webhook and the poller): lead decision D1, Phases 4–5

- **Evidence.** `backend/src/modules/fulfilment/tracking.service.ts:47` documents `POST /api/v1/webhooks/shipping/:providerCode`, but only `/razorpay` is mounted (`backend/src/routes/order.routes.ts:645`); `tracking.service.ts:373` `syncStale` has no caller; `backend/prisma/seed/32-shipping-providers.ts:24-27` seeds MOCK active in every environment with the public token `mock.shipping.driver.ts:42`; `backend/src/repositories/shipment.repository.ts:51-52` match AWB and reference without the provider.
- **Impact.** No courier event can arrive (the go-live check "confirm a real webhook is received" cannot be met); an admin can pick a demo courier in production; once the route is mounted, anyone with the source can move any shipment through the MOCK token.
- **Fix.** Mount the route (raw body, before JSON) and a leased poller; seed MOCK only outside production (or inactive) and refuse the mock driver in production; scope provider matching by `providerCode`.
- **Test.** A signed mock webhook is PROCESSED; with `NODE_ENV=production` the seeded MOCK row is inactive; a webhook for provider A naming provider B's shipment is IGNORED.

### A-090

**Shipment timestamps are processing time; courier dates are parsed in the server's zone.** P2 · shipments, time zones · LIVE · CONFIRMED · Phase 4

- **Evidence.** `backend/src/modules/fulfilment/tracking.service.ts:228`, `:241`, `:278-279`.
- **Impact.** A delivery found by a late poll is stamped days late (and the return window with it); Shiprocket dates without a zone are read as UTC on the VPS, 5 h 30 m off (§35).
- **Fix.** Parse courier dates with an explicit `+05:30`; take the courier's delivered date for `deliveredAt`; keep processing time in `lastSyncedAt` only.
- **Test.** A scan dated `2022-07-19 11:37:00` is stored as `2022-07-19T06:07:00.000Z` on a UTC runner.

### A-091

**Shiprocket NDR, AWB, manifest and serviceability mismatches; token memo, `Retry-After`, webhook URL keyword, scan dedupe keys.** P2 · Shiprocket · LATENT · CONFIRMED against the published collection · Phase 10 (moved from Phase 4: lead decision D1, Phases 4–5; the Shiprocket driver)

- **Evidence.** `backend/src/drivers/shipping/shiprocket.shipping.driver.UNVERIFIED.ts:155`, `:692`, `:700`, `:704`, `:710`, `:715`, `:724` (NDR path, fields, action values, 202 success); `:556-557` (AWB fields not in the response); `:488-494`, `:520` (serviceability without dimensions; a rating read as a capability); `:252` vs `providerGateway.service.ts:46`, `:97` (a 10-day token on a driver rebuilt every minute); `:302` (no `Retry-After`); seeded code `SHIPROCKET` in the planned URL (`32-shipping-providers.ts:32`) although the docs forbid the keyword; `:632` (dedupe key includes the row index of a newest-first list).
- **Impact.** NDR decisions never reach the courier; shipping cost and ETA stay empty; pickups may be refused without a manifest; bulky parcels are under-quoted; needless logins; every poll duplicates the customer-visible timeline.
- **Fix.** Correct paths, values and parsers; send dimensions; call manifest after pickup; send `status: reassign` when the courier changes; cache tokens per provider outside the driver instance; honour `Retry-After`; stable dedupe keys; a neutral URL segment.
- **Test.** Two polls where the second prepends one activity add exactly one ShipmentEvent; an NDR action posts `{ action: 're-attempt', comments }` and a 202 is accepted.
- **Phases 4–5 (dates, found by A1's sweep, rule S4).** `shiprocket.shipping.driver.UNVERIFIED.ts:439` sends `order_date` as the UTC wall time without a zone (5 h 30 early in Shiprocket's IST reading); `:573` (`pickup_date`) and `:728` (`deferred_date`) send the UTC day; the courier-only inputs `pickupDate` and `reattemptDate` (`shared/src/schemas/fulfilment.ts`) are read as 00:00 UTC, and the idempotency salt at `shipment.service.ts:763` is built from that day. Fix with A-091 in Phase 10 through `shared/src/time.ts` (`istDate`, `istLocalToInstant`); the manual shipping path does not reach them (A-090's LIVE part is Phase 4). The Part A sweep fixed `pickup_date` and `pickupDate` (IST days) and found the rest: zone-less IST strings read by `new Date()` at `shipment.service.ts:738`, `:789`, `tracking.service.ts:235`, `:252` and the driver's `:631`, `:714`, `:786`; `reattemptDate` is marked `TODO (A-091)`.
- **Phases 4–5 (the coverage gate).** The driver is the one file Phases 4–5 touched that stays below 85 % of lines (31.7 %, 184 of 580, at `7cc9bae`): the Part A sweep changed only its IST dates, it is inert while `SHIPROCKET_ENABLED` is false, and no recorded Shiprocket fixtures exist yet (`backend/tests/fixtures/shiprocket/`). Phase 10 records the fixtures from Shiprocket's published documentation (each citing its URL) and brings the driver to at least 85 % with them, through a local fake server; tests written now against unverified shapes would prove nothing.

### A-092

**The cart `If-Match` check is check-then-write.** P2 · cart · LIVE · CONFIRMED · Phase 5

- **Evidence.** `backend/src/controllers/cart.controller.ts:60`, `:67` compare against a read; writes are unpredicated (`cart.service.ts:212`, `:230`, `:260`); `backend/src/repositories/cart.repository.ts:53`, `:59` (`updateVersioned`) has no caller.
- **Impact.** Two concurrent writes with the same stale version both land; D51's guarantee holds only for sequential writes.
- **Fix.** Claim the version (`updateMany({ where: { id, version } })`) in the same transaction as the item write; 409 on a miss.
- **Test.** `Promise.all` of two `DELETE /cart/items/:id` with the same `If-Match`: exactly one 409.

### A-093

**Guest-to-customer cart merge is not atomic.** P2 · cart · LIVE · CONFIRMED · Phase 5

- **Evidence.** `backend/src/modules/cart/cartMerge.service.ts:63`, `:73`, `:80` claim the guest cart last with an unpredicated write; `:130`, `:152`; `customer-auth.service.ts:95-98` keep the cookie on partial failure.
- **Impact.** Two logins at once (two tabs, an OTP double submit) sum the guest quantity twice; §17's "run twice, nothing changes" holds only sequentially.
- **Fix.** Claim the guest cart first (`updateMany({ where: { id, status: 'ACTIVE' }, data: { status: 'MERGED' } })`) and write lines in the same transaction.
- **Test.** Guest sofa × 1, customer sofa × 1, two concurrent merges: quantity 2 and one `merged: true`.

### A-094

**`hashCustomization` drops nested keys.** P2 · cart · LIVE (P1 once Prompt 11 ships) · CONFIRMED (reproduced) · Phase 5

- **Evidence.** `backend/src/modules/cart/lineKey.ts:16` — `JSON.stringify(customization, Object.keys(customization).sort())`: an array replacer allowlists keys at every depth.
- **Impact.** Two different made-to-order configurations (`{ dims: { width: 180 } }` and `{ dims: { width: 240 } }`) hash alike, so the second only increments the first line's quantity.
- **Fix.** Canonicalise recursively before hashing.
- **Test.** `hashCustomization({ a: { b: 1 } }) !== hashCustomization({ a: { b: 2 } })`.

### A-095

**`GET /cart` persists price snapshots, so a price-change warning shows once.** P2 · cart · LIVE · CONFIRMED · Phase 5

- **Evidence.** `backend/src/modules/cart/cartPricing.service.ts:87`, `:102-103`, `:129`, `:135`; `cart.repository.ts:68` also refreshes `lastActivityAt` on reads.
- **Impact.** §17's promise that drift "surfaces … instead of being quietly papered over" lasts one request; reads count as activity; a GET performs N writes.
- **Fix.** Acknowledge price changes only on an explicit action; keep GET read-only; touch `lastActivityAt` on writes only.
- **Test.** Change a variant's price, `GET /cart` twice: `priceChanges` is non-empty both times.

### A-096

**The first two simultaneous identical adds give one shopper a 409 (MySQL emulated upsert).** P2 · cart · LIVE · CONFIRMED (Prisma documentation) · Phase 5

- **Evidence.** `backend/src/repositories/cart.repository.ts:120-124` — `upsert` on `cartId_lineKey`; on MySQL Prisma emulates it (find then create), so the loser gets P2002, mapped to 409 (`errorHandler.ts:38-41`).
- **Impact.** One of two simultaneous adds loses its quantity with "A record with these unique values already exists"; §17's "ten parallel identical adds collapse to one line of quantity ten" fails for the first insert. Same for wishlists and recently viewed.
- **Fix.** Catch P2002 and retry the increment, or `INSERT … ON DUPLICATE KEY UPDATE`.
- **Test.** Ten concurrent identical adds on a fresh cart: all 201, quantity 10.

### A-097

**Cart line and quantity limits are bypassable.** P2 · cart · LIVE · CONFIRMED · Phase 5

- **Evidence.** `backend/src/modules/cart/cart.service.ts:105`, `:108` (only IN_CART counted) vs `:222-230` (move back with no cap); per-product ceilings are per line and the line key includes client option ids; `:362` (an inactive default variant is accepted; `storefront.repository.ts:96`). Found during the Phase 1 coverage work: `TOO_MANY_LINES` (`backend/src/modules/cart/cartValidation.service.ts:111-117`) never reaches a client, because a cart over `CART_MAX_LINES` (default 50, `env.ts:247`) is also over `PRICING_MAX_QUOTE_ITEMS` (default 50, `env.ts:222`) and its quote fails first (`pricingContext.loader.ts:267-270`): `GET /cart` and `/cart/validate` answer 422 `VALIDATION_ERROR` instead of a cart with a blocking issue.
- **Impact.** Unlimited saved rows per guest cart; per-product maximums circumvented; carts holding lines that are immediately UNAVAILABLE.
- **Fix.** Cap total rows; check the line cap on move-to-cart; enforce per-product totals across lines; refuse inactive variants at add.
- **Test.** Fill to `CART_MAX_LINES`, save one, add one, move the saved line back: 422.

### A-098

**The product publish gate is check-then-write, and `publish` accepts a trashed product.** P2 · product lifecycle · LIVE · CONFIRMED · Phase 5

- **Evidence.** `backend/src/modules/catalog-admin/product.admin.service.ts:885`, `:912-915` (gate outside any lock, unconditional write); `:940` (`activate` refuses trash, `publish` does not); `bulkAction.service.ts:169`.
- **Impact.** A concurrent edit can make an ACTIVE product with a blocker; bulk PUBLISH over trashed products sets them ACTIVE with a trash-time `publishedAt`.
- **Fix.** Run the gate and the write inside `withProductLock` and predicate on `deletedAt: null` (409 `PRODUCT_DELETED`).
- **Test.** Publishing a soft-deleted product answers 409.

### A-099

**Product duplicate ignores slug-redirect reservations and is not transactional.** P2 · product lifecycle · LIVE · CONFIRMED · Phase 5

- **Evidence.** `backend/src/modules/catalog-admin/product.admin.service.ts:461` (create reserves the slug) vs `:1001` (duplicate does not); `:1013`, `:1033` … separate autocommit writes.
- **Impact.** A copy can take a slug that still redirects to the renamed original; a failure half-way leaves a half-copied draft, and the released idempotency key lets the retry create a second copy.
- **Fix.** `assertSlugFree` in `duplicate`; one transaction for the copy (media usage after commit).
- **Test.** Rename A `oak-table` → `oak-table-v2`; duplicating B with slug `oak-table` answers 409.
- **Phases 4–5 (found by A6, the outbox).** Product `create` and `setCategories` have the same flaw as `duplicate`: `product.admin.service.ts` commits each step separately and enqueues the outbox row only in the last one (`finishWrite`), so a crash between steps leaves a committed DRAFT whose search document and caches no outbox row will ever update until its next save. Same fix (one transaction per operation, its outbox row inside it); test: a failure injected between the steps leaves nothing committed.

### A-100

**Deleting or deactivating the default variant leaves no usable default.** P2 · product lifecycle · LIVE · CONFIRMED · Phase 5

- **Evidence.** `backend/src/modules/catalog-admin/variant.admin.service.ts:413-414` clear the mark without promoting another variant; `backend/src/modules/cart/cart.service.ts:362` ignores `isActive` while pricing uses `isDefault && isActive` (`pricingContext.loader.ts:356`).
- **Impact.** Add-to-cart picks an inactive default or no variant at all (OUT_OF_STOCK at the base price) for a product with sellable variants; the publish gate does not require a default.
- **Fix.** Promote the first active variant inside `withProductLock`; add a `NO_DEFAULT_VARIANT` blocker; resolve the cart default with `isDefault && isActive`.
- **Test.** Delete default variant A of a product with A and B; `POST /cart/items { productId }` lands on B.

### A-101

**CMS "Publish now" keeps a future date; the home page ignores schedule windows; the sitemap omits live scheduled pages.** P2 · CMS · LIVE · CONFIRMED · Phase 5

- **Evidence.** `backend/src/modules/cms/page.service.ts:368-370`, `:351`, `:338`, `:546`; `backend/src/repositories/page.repository.ts:36`, `:38`, `:88`; `pageRenderer.service.ts:134-137`.
- **Impact.** Schedule, unschedule, "Publish now" → 200 PUBLISHED but the page 404s until the old date; a future-dated home wins at once, an expired home keeps showing, a SCHEDULED home never goes live; live scheduled pages are missing from the sitemap.
- **Fix.** Publishing sets `publishedAt` to now when the stored date is in the future; `findHome` applies the live window and accepts SCHEDULED; the sitemap uses the same predicate.
- **Test.** Schedule +7 d, unpublish, publish: the page renders.

### A-102

**BC-7: personalised responses are sent `Cache-Control: public` with no `Vary`.** P2 · caching · LATENT (no shared cache in front of the API yet) · CONFIRMED · Phase 2

- **Evidence.** `backend/src/controllers/storefront.controller.ts:52` and `backend/src/controllers/cms.controller.ts:57` set `public, max-age=…` for listings, product pages and CMS pages priced per customer group (`storefront.facade.ts:169`, `cms.controller.ts:113`) and chosen by User-Agent (`cms.controller.ts:49`); live responses vary only on `Origin, Accept-Encoding`.
- **Impact.** The day a CDN or nginx cache sits in front of the API, one customer group's prices or the mobile layout is served to everybody.
- **Fix.** BC-7 as written: `private, max-age=…` when `req.auth` is set, `Vary: User-Agent` when the device was inferred (keep ETag and 304).
- **Test.** The five BC-7 tests in 02B.

### A-103

**BC-6: the sitemap lists hidden, scheduled and unreachable pages; arbitrary page numbers fill the cache.** P2 · SEO · LIVE · CONFIRMED · Phase 2

- **Evidence.** `backend/src/modules/cms/seo.service.ts:115` (products: `status: 'ACTIVE', deletedAt: null` only), `:133` (categories under an inactive parent), `:151` (collections ignore their window); `backend/src/controllers/content.controller.ts:288` + `seo.service.ts:99` cache one entry per requested page number, outside the API limiter (`app.ts:183`).
- **Impact.** Slugs of hidden products and of products scheduled for a future launch are published to search engines (contradicting §45); any `/sitemap-products-<n>.xml` creates a cache entry.
- **Fix.** BC-6 as written: reuse the storefront reachability predicates, `categoryService` live ids and `liveCollectionWhere`; refuse page numbers beyond the last page before caching.
- **Test.** One test per state (draft, archived, hidden, scheduled, soft-deleted, child of an inactive parent, collection outside its window), each absent while a live one is present.

### A-104

**BC-4, BC-11 and BC-12 (and optional BC-8, BC-9) are still open.** P2 · client integration (storefront) · LIVE · CONFIRMED · Phase 2

- **Evidence.** BC-4: `backend/src/services/navigation.service.ts:23` emits `/c/{slug}` (the storefront 301s every menu click, `frontend_clearwood/src/proxy.ts:194`). BC-11: `shared/src/constants.ts:145`, `:147` (`categoryTile: ['SMALL', 'MEDIUM']`; tree tiles use `icon`). BC-12: no `listingCount`; live `sofas` `productCountCache` 0 against 18 listed. BC-8: `shared/src/enums.ts:1525` (`DEVICE_KINDS` has no `ALL`). BC-9: `shared/src/types/order.ts:144` (no `cancellable`).
- **Impact.** Every category menu click costs a redirect; 2× tiles are soft; parent categories show 0 or too few products.
- **Fix.** Implement 02B exactly as written (additive contract changes recorded in `docs/CONTRACT_CHANGES.md`).
- **Test.** The 02B tests for each item (e.g. `listingCount` equals the listing `totalCount` for the same category; the navigation URL equals the sitemap URL).

### A-105

**Trashed PRIMARY images still render on product cards.** P2 · soft delete · LIVE · CONFIRMED (0 live products affected today) · Phase 5

- **Evidence.** `backend/src/repositories/storefront.repository.ts:178-180` — only the HOVER arm filters `media: { deletedAt: null }`; `card.mapper.ts:42-43` take the PRIMARY link as is; every other public path filters it (`gallery.resolver.ts:91`, `media.repository.ts:58`).
- **Impact.** Trashing an in-use primary image hides it on the product page but listings, search, wishlists and CMS cards keep it (and break once the file is purged).
- **Fix.** Add `media: { deletedAt: null }` to the PRIMARY arm.
- **Test.** Soft-delete a product's PRIMARY media: the listing card's image matches the gallery (absent).

### A-106

**Sixteen lists accept `sort`/`order` and ignore them.** P2 · API quality · LIVE · CONFIRMED · Phase 5 (moved from Phase 8: lead decision D1, Phases 4–5; the admin needs it)

- **Evidence.** `backend/src/modules/catalog-admin/collection.admin.service.ts:85` hard-codes its order although `collection.repository.ts:44` honours `sort`; same for brands (`brand.admin.service.ts:45`), pricing lists (`pricingAdmin.service.ts:76`), CMS pages (`page.repository.ts:56`) and others; meanwhile `repositories/helpers.ts:42` answers 422 for an unknown sort elsewhere. The admin's Collections sort does nothing (`admin_clearwood/src/features/catalog/collections/collections-screen.tsx:58`, `:75`).
- **Impact.** Sort arrows over rows that do not move; collection pickers are not alphabetical; R5 is inconsistent.
- **Fix.** Route every list through `orderBy()` with a per-entity allowlist.
- **Test.** `GET /admin/catalog/collections?sort=name&order=desc` returns names descending; `?sort=bogus` answers 422.

### A-107

**The ordering helper's `id ASC` tie-break defeats indexes; `page` has no upper bound.** P2 · indexes, paging · LIVE · CONFIRMED (EXPLAIN A/B) · Phase 6

- **Evidence.** `backend/src/repositories/helpers.ts:51-53` appends `{ id: 'asc' }` to every ordering, so `createdAt DESC, id ASC` cannot be read from an index: the audit-log list reads 5,747 rows and file-sorts (5.3 ms) where `id DESC` reads 25 rows backwards (0.05 ms). `shared/src/schemas/common.ts:12` — `page` has no maximum (`OFFSET 5000` costs a full scan). Callers include `auditLog.repository.ts:39`, `order.repository.ts:152`, `enquiry.repository.ts:65`, `cart.repository.ts:249`, `product.repository.ts:321-324`.
- **Impact.** Default admin lists on append-only tables sort the whole filtered set per page, and deep pages cost O(offset).
- **Fix.** Tie-break in the direction of the last sort key; cap `page` (or `page × limit`); keyset cursors for audit, webhook and notification lists.
- **Test.** `orderBy(undefined, 'desc', …, [{ createdAt: 'desc' }])` ends with `{ id: 'desc' }`; with ≥ 1,000 audit rows the default list's plan has no filesort.

### A-108

**Missing indexes on request-path lookups.** P2 · indexes · LIVE · CONFIRMED (`possible_keys` NULL) · Phase 6

- **Evidence.** `backend/src/repositories/payment.repository.ts:23-29` (`Payment.providerOrderId`, on every verify and webhook) — full scan; `backend/src/repositories/searchAnalytics.repository.ts:219` (`SlugRedirect.fromSlug`, public resolve, up to three hops) — full scan, the unique index leads with `entityType`; `pricingContext.loader.ts:682-684` and `checkout.service.ts:656-658` (`CouponRedemption` by customer and by order) use only the status index.
- **Impact.** Full scans of tables that only grow, on payment and public paths.
- **Fix.** One additive migration: `Payment @@index([providerOrderId])`, `SlugRedirect @@index([fromSlug])`, `CouponRedemption @@index([customerId, status])` and `@@index([orderId])` (online in MySQL 8; a DB_MIGRATION_PLAN section).
- **Test.** A plan test that EXPLAINs each repository statement and requires a non-NULL key.

### A-109

**Admin list and report sort keys are unindexed; `Order.orderNumber` is indexed twice.** P2 · indexes · LIVE · CONFIRMED · Phase 6

- **Evidence.** Webhook list (`payment.repository.ts:428-432`), notification log (`document.repository.ts:142-146`), enquiries (`enquiry.repository.ts:62-66`), admin products (`product.repository.ts:317-325`), reports (`report.repository.ts:21-128`), tracking poller (`shipment.repository.ts:157-165`) all full-scan and file-sort; `backend/prisma/schema.prisma:1776` repeats the unique index of `:1693`.
- **Impact.** Admin lists and a 366-day report degrade linearly with history; a write per order for nothing.
- **Fix.** The indexes listed in Appendix B (`WebhookEvent[receivedAt]`, `NotificationLog[createdAt]`, `Enquiry[deletedAt, createdAt]`, `Product[deletedAt, updatedAt]`, `Order[createdAt]`, `Order[placedAt]`, `InventoryLedger[createdAt]`, `PaymentTransfer/Refund/TransferReversal[createdAt]`, `Shipment[status, lastSyncedAt]`); drop the duplicate.
- **Test.** The A-108 plan test extended to these statements.

### A-110

**N+1 on the public `POST /catalog/products/batch`: 11 statements per slug.** P2 · N+1 · LIVE · CONFIRMED (Prisma query log) · Phase 6

- **Evidence.** `backend/src/modules/storefront/storefront.facade.ts:382-385` — `Promise.all(input.slugs.map((slug) => storefrontRepository.findCardBySlug(slug)))`, up to 50 slugs (`shared/src/schemas/storefront.ts:130`) on an unauthenticated route with no budget.
- **Impact.** Up to about 550 statements per anonymous request against a pool of 8: an easy amplification.
- **Fix.** `findCardsBySlugs(slugs)` in one query with the reachability predicate; a query budget entry.
- **Test.** Budget scale invariance at 1 and 20 slugs (equal statement counts).

### A-111

**N+1 in the admin order list and in `GET /wishlists`.** P2 · N+1 · LIVE · CONFIRMED · Phase 6

- **Evidence.** `backend/src/modules/orders/order.service.ts:366`, `:370-378` (two queries per row, plus full detail loaded for a row that uses `items.length`); `backend/src/modules/wishlist/wishlist.service.ts:51`, `:266-276` (about 25 statements per non-empty list; guests have no list cap, `:54-66`).
- **Impact.** Up to 200 extra queries and about 0.5 MB of unused JSON per 100-row order page; about 250 statements for ten wishlists.
- **Fix.** Batch customers and failed-transfer counts; `_count` instead of full detail; price and card all lists' products once.
- **Test.** Budget scale invariance for both paths.

### A-112

**Per-row statements in admin bulk paths and jobs, including a database lookup in a controller.** P2 · N+1, layering · LIVE · CONFIRMED · Phase 6

- **Evidence.** `backend/src/controllers/catalogAdmin.controller.ts:826-838` (per-item `prisma.productVariant.findFirst` through a dynamic import, up to 1,000 items, then a transaction per item); `pricingAdmin.service.ts:143-151`, `:250-262`, `:429-441`, `:683-692`; `storefront.repository.ts:496-500`; `variantMatrix.service.ts:234-272`; `product.admin.service.ts:1044-1160` (duplicate, no transaction); `cartExpiry.service.ts:24-26`; `popularity.service.ts:61-78`; `sql.search.driver.ts:175-177`; `cartPricing.service.ts:117-133` (writes on a cart read).
- **Impact.** Thousands of round trips per admin request, long transactions, partial writes on failure.
- **Fix.** `createMany({ skipDuplicates })`, `updateMany`, one `findMany({ where: { sku: { in } } })` in the service, transactions where atomicity matters.
- **Test.** Statement-count assertions at N = 1 and N = 50 per path.

### A-113

**Unbounded reads on growing tables.** P2 · unbounded queries · LIVE · CONFIRMED · Phase 6

- **Evidence.** `backend/src/repositories/payment.repository.ts:76-81` (`capturedWithoutTransfers`, with two aggregates per row in reconciliation); `refreshToken.repository.ts:62-83` (every token of a principal; one local admin owns 1,620); `searchAnalytics.repository.ts:95-101` (a year of logs into memory); `report.repository.ts:20-128` with `report.service.ts:64` (the whole CSV as one string); `export.service.ts:124-141`, `:279-284`.
- **Impact.** Memory and latency grow with history against a 384 MB heap cap.
- **Fix.** `take`/cursor batching; restrict `capturedWithoutTransfers` to transfer-due payments in a window; paginate sessions; stream reports.
- **Test.** Reconciliation over 1,000 captured payments with split off issues a constant number of statements.

### A-114

**No retention for operational tables; the purge helpers are never called; stuck jobs are never recovered.** P2 · jobs, data growth · LIVE · CONFIRMED · Phase 5

- **Evidence.** `backend/src/middleware/idempotency.ts:176-177` ("called by the admin GC endpoint and by tests" — no such endpoint calls it) and `refreshToken.repository.ts:92` have no caller; nothing purges LoginAttempt, OtpChallenge, VerificationToken, WebhookEvent, NotificationLog, SearchQueryLog or CartEvent; local data: 1,619 of 1,781 refresh tokens expired, 546 of 604 idempotency keys expired holding 1.38 MB of response bodies. An ImportJob left IMPORTING by a crash can never be committed (`import.service.ts:1125`); a SearchIndexJob can stay RUNNING forever; FAILED webhooks are never retried (`webhook.service.ts:192`).
- **Impact.** Unbounded growth of tables read on hot paths; jobs that a crash makes permanently unusable.
- **Fix.** Leased purge and reaper jobs in the A-028 runner with documented retention per table (keep the audit log).
- **Test.** One runner tick deletes seeded expired rows and recovers a stuck job; a repository test asserts each purge helper has a scheduled caller.

### A-115

**R5 gaps: lists without paging, silent caps, ignored paging parameters, two `totalPages` rules.** P2 · API (R5) · LIVE · CONFIRMED · Phase 5 (moved from Phase 8: lead decision D1, Phases 4–5; the admin needs it)

- **Evidence.** Silent caps: `pricingAdmin.service.ts:169` (500 members), `:624` (1,000 pincodes), `coupon.redemption.service.ts:133` (200), `payment.repository.ts:343-355` (200); `GET /admin/auth/sessions` (no paging, `shared/src/schemas/auth.ts:248-250`); validated then ignored: `shared/src/schemas/storefront.ts:205` with `storefront.facade.ts:357`, `variant.admin.service.ts:210`; public FAQs have `limit` without `page` (`shared/src/schemas/cms.ts:278`); `shared/src/types/api.ts:53` vs `storefront.controller.ts:74` disagree on an empty list's `totalPages`; 31 admin and 14 public array endpoints return no meta (Appendix F).
- **Impact.** An admin sees the first 500 group members or 200 redemptions with no hint of more; FAQs beyond 100 are unreachable; clients cannot treat `meta` uniformly; the OpenAPI contract of `/catalog/collections` is false.
- **Fix.** `listQuerySchema` + `paginated()` everywhere a list can grow; one `totalPages` rule; document the listing's direction-in-`sort` choice.
- **Test.** 501 members → `meta.total = 501, hasNext = true`; a route-contract test requiring `meta` on every growable GET collection.
- **Phases 4–5 (found with the admin's pass 5 asks).** `ndrRepository.list` orders by `raisedAt desc` alone (`backend/src/repositories/shipment.repository.ts:454`): two NDRs raised in one millisecond page in no fixed order; every ordering ends with `id` (`repositories/helpers.ts`). The admin zone list orders by `priority` alone (`backend/src/modules/pricing/pricingAdmin.service.ts:634`), display only.
- **Phases 4–5 (found by the D5/D6 helper).** `GET /api/v1/admin/pricing/customer-groups/{id}/members` answers the newest 500 members, unpaged, with no sign of the rest (`backend/src/modules/pricing/pricingAdmin.service.ts` `customerGroupService.members`, `take: 500`); `GET /api/v1/admin/pricing/coupons/{id}/redemptions` the newest 200 (`backend/src/modules/pricing/coupon.redemption.service.ts` `list`, `take: 200`). Paging either (R5, with `meta`) changes what the admin gets by default: a contract row and the admin's move in the same change (H2).

### A-116

**Cart cleanup can starve behind empty or long-TTL carts.** P2 · jobs · LIVE (once scheduled) · CONFIRMED · Phase 5

- **Evidence.** `backend/src/modules/cart/cartExpiry.service.ts:20-21` filter empty carts after fetching the 500 oldest (`cart.repository.ts:200-206`), so the same head returns on every run; `:31-42` do the same with customer carts younger than their TTL. Locally 44 of 67 active carts are empty.
- **Impact.** Once 500 such carts exist, carts behind them are never ABANDONED or EXPIRED.
- **Fix.** Put `itemCount > 0` and the per-owner TTL into the WHERE clause, or iterate with a cursor.
- **Test.** 600 empty idle carts and one non-empty cart idle past the threshold: cleanup marks the non-empty one.

### A-117

**Unique keys that never fire because of NULL columns; AWB numbers are not unique.** P2 · constraints · LIVE · CONFIRMED (AWB SUSPECTED as a business assumption) · Phase 6

- **Evidence.** `backend/prisma/schema.prisma:882` (`PriceListItem` unique includes a nullable `variantId`/`productId`), `:480` (`ProductAttributeValue` unique includes a nullable `attributeValueId`), `TierPrice` has no unique key (`:888-905`), `Shipment.awbNumber` is only indexed (`:2465`) while public tracking resolves by AWB with `findFirst` (`shipment.repository.ts:33-35`).
- **Impact.** Duplicate price-list and tier rows resolved silently by id order; a shared AWB would let tracking show another order's shipment.
- **Fix.** Service-side 422 on duplicates or a non-null derived `targetKey` with a unique; `Shipment @@unique([providerCode, awbNumber])`.
- **Test.** `setItems` with two rows for one product and quantity answers 422.
- **Phases 4–5 (B7, found by its helper).** Dockets are stored trimmed and upper-cased since B4 (`awbNumberSchema`), and the lookups find either spelling (`awbSpellings`), but `shipmentRepository.awbHolderIn` (`backend/src/repositories/shipment.repository.ts:102`, 409 `AWB_TAKEN`) compares the normalised docket byte-wise (`utf8mb4_bin`): a live parcel stored before B4 as `dl-123` for courier X is not seen when another parcel books `DL-123` for X. Legacy data only (no production install yet). With this item: an idempotent post-deploy command that upper-cases the dockets of hand-arranged parcels, then the key, and the lookups' as-typed fallback can go.

### A-118

**`ON DELETE CASCADE` would erase payments, refunds, transfers and the stock ledger.** P2 · constraints · LATENT (no code path deletes these today) · CONFIRMED · Phase 6

- **Evidence.** `information_schema.REFERENTIAL_CONSTRAINTS`: Payment, Refund, SplitAllocation, StockReservation, Shipment and others → Order CASCADE (`schema.prisma:1828`, `:1923`, `:2006`, `:2108`, `:2234`, `:2452`, `:2569`, `:2647`); PaymentTransfer → Payment; InventoryLedger → ProductVariant (`:697`, documented as append-only); CouponRedemption → Coupon (`:953`); `productAdminService.hardDelete` (`product.admin.service.ts:1200-1222`) has no caller.
- **Impact.** One manual `DELETE FROM Order`, a future hard-delete route or a test helper silently removes the money and stock history.
- **Fix.** `onDelete: Restrict` for money and ledger relations; delete the dead hard-delete code or make it refuse.
- **Test.** In a throwaway test database, deleting an order that has a payment fails with ER_ROW_IS_REFERENCED.

### A-119

**Migration online-safety and rollback gaps.** P2 · migrations · LIVE · CONFIRMED (locking per MySQL 8 online-DDL rules, not executed) · Phase 6

- **Evidence.** `backend/prisma/migrations/20260923090000_catalog_integrity/migration.sql:111-120` add CHECK constraints (table copy, blocks writes on ProductVariant, ProductCategory, ProductMedia) and `:27-96` backfill in single statements; `20260924090000_product_listing_index/migration.sql:27-31` and `20260924130000_product_listing_attribute/migration.sql:34-46` backfill with `INSERT … SELECT` under REPEATABLE READ; no rollback for `catalog_integrity` or the initial migration; no runbook for a half-applied `migrate deploy`; the only rollback section restores SQLite (`docs/DB_MIGRATION_PLAN.md:118-122`), which the sync script no longer allows.
- **Impact.** The next constraint or backfill migration on a larger live database blocks checkout writes; a failed deploy has no documented recovery.
- **Fix.** A migration checklist (online DDL asserted, chunked backfills, off-peak CHECKs), a mandatory rollback and "failed half-way" section per migration.
- **Test.** A migration-lint test that fails on `ADD CONSTRAINT … CHECK` or an unbounded backfill without an `-- online-safe:` justification.

### A-120

**Large loops run inside interactive transactions with the 5 s default timeout.** P2 · transactions · LIVE · SUSPECTED (not reproduced locally) · Phase 6

- **Evidence.** Only `listingIndex.repository.ts:60-68` sets a timeout; defaults apply to `import.service.ts:1196-1213` (up to 1,000 rows per chunk), `pricingAdmin.service.ts:250-262` (up to 2,000 inserts) and `variantMatrix.service.ts:224-276` (up to `VARIANT_MATRIX_MAX` creates under the product lock).
- **Impact.** On a slower database the transaction expires mid-chunk (P2028), the chunk rolls back and is reported as row errors; the matrix holds the product lock until then.
- **Fix.** Batch the writes and pass a timeout sized to the batch; smaller import chunks.
- **Test.** A 1,000-row import chunk commits against a database with injected latency.

### A-121

**Seeds reset admin presentation choices (positions, labels).** P2 · seeds · LIVE · CONFIRMED · Phase 5

- **Evidence.** `backend/prisma/seed/09-roles.ts:19-21`, `41-faqs.ts:80-85`, `42-help-center.ts:259-263`, `43-testimonials-stores.ts:154-165`, `32-shipping-providers.ts:62-68`, `28-split-accounts.ts:39-44`, `12-media-folders.ts:20-25` update positions, labels and flags of existing rows; demo orders run the real checkout and follow the wall clock (`31-demo-orders.ts:125-147`), which `check-seed-dates` cannot see.
- **Impact.** Admin re-ordering and labels revert on every deploy.
- **Fix.** Create-only updates (the same rule as A-008); note the demo-order exception in §32.
- **Test.** `seed-idempotency.test.ts` cases for role, FAQ, help and store positions.

### A-122

**The listing reconciler full-scans catalog tables on every pass (documented scale item).** P2 · indexes · LIVE · CONFIRMED · Phase 6

- **Evidence.** `backend/src/modules/storefront/listingReconciler.service.ts:218`, `:229`, `:297` → `listingIndex.repository.ts:154-164`, `:172-179` and `catalogSchedule.repository.ts:60-68` (five full scans when nothing changed); `docs/DB_MIGRATION_PLAN.md:245-247`.
- **Impact.** Negligible at 1,000 products; linear in catalog size every minute on the lease holder, and the prune takes write locks each pass.
- **Fix.** `@@index([updatedAt])` on the five tables when the catalog grows; prune only when a product left ACTIVE in the span.
- **Test.** A plan test that `catalogWrittenSince` uses an index once the indexes exist.

### A-123

**`DATABASE_PROVIDER` still defaults to `sqlite`.** P2 · configuration · LIVE · CONFIRMED · Phase 8

- **Evidence.** `backend/src/config/env.ts:115` — `.default('sqlite')`; `backend/scripts/sync-prisma-provider.cjs:26` falls back to `sqlite` while `SUPPORTED = ['mysql']`, so an unset variable exits 1 in `postinstall`; `shared/src/enums.ts` keeps `'sqlite'` in `DATABASE_PROVIDERS`. Masked by `backend/.env.example:54`.
- **Impact.** A misleading `drivers.db: sqlite` and a failing install when the variable is missing.
- **Fix.** Default to `mysql` (or require it) and drop `sqlite` from the enum in an additive-safe way (recorded as a contract change).
- **Test.** Parsing an env without `DATABASE_PROVIDER` yields `mysql`; the sync script succeeds without the variable.

### A-124

**Graceful shutdown drains only HTTP, races PM2's kill and can strand the reconciler lease.** P2 · shutdown · LIVE · CONFIRMED · Phase 7

- **Evidence.** `backend/src/server.ts:71-74` force-exit at 10 s, equal to `kill_timeout: 10000` (`infra/ecosystem.config.cjs:72`); `:82-84` wait for the reconciler, close drivers and Prisma, but never `catalogEvents.settled()` (tests do, `tests/setup.ts:73`) or `storefrontRevalidator.flush()`; `keepAliveTimeout` and `headersTimeout` are never set.
- **Impact.** Every `pm2 reload` cuts off in-flight invalidations, reindexes and revalidations; a forced exit strands the reconciler lease for up to 5 minutes; with nginx upstream keepalive, sockets Node already closed give sporadic 502s.
- **Fix.** Stop timers, `server.close()` + `closeIdleConnections()`, await `catalogEvents.settled()` under a deadline, flush revalidation, release the lease, close drivers, then Prisma; force-exit at about 8 s; `keepAliveTimeout = 65_000`, `headersTimeout = 66_000`, and the nginx value documented below it.
- **Test.** Spawn the server, emit an event whose listener takes 500 ms, SIGTERM: the listener completed, exit 0, and the lease owner is NULL.
- **Phases 4–5 (found by A7).** The worker force-exits 30 s after a SIGTERM (`backend/src/worker.ts`), so an admin job (A-132) still running is queued again only when its 60 s lease runs out, and a full search reindex then restarts from its first batch. Same fix: stop claiming, let the running batch finish under a deadline, release the admin job's lease (QUEUED again at once), then exit.

### A-125

**The traceId is missing from service logs and is not propagated to outbound calls, events or jobs.** P2 · logging · LIVE · CONFIRMED · Phase 7

- **Evidence.** `backend/src/middleware/httpLogger.ts:9` and `errorHandler.ts` are the only places that carry the id; `backend/src/config/logger.ts:31-34` has no `mixin`; 137 `logger.*` calls in 63 files use the module logger; outbound headers carry no correlation id (`razorpay.payment.driver.ts:156-158`); `backend/src/docs/registry.ts:19` declares `traceId` a UUID while `requestId.ts:8` accepts any `[A-Za-z0-9_-]{8,64}`.
- **Impact.** "refund outcome UNKNOWN" or "catalog event listener failed" cannot be joined to the traceId a customer reports.
- **Fix.** Request scope in AsyncLocalStorage plus a pino `mixin()`; `X-Request-Id` on outbound calls; `originRequestId` on events and a `runId` on jobs; correct the OpenAPI type.
- **Test.** With `X-Request-Id: trace-test-123`, every log line of that request carries it.

### A-126

**There are no metrics.** P2 · metrics · LIVE · CONFIRMED · Phase 7

- **Evidence.** No metrics dependency (`backend/package.json:54-55` are the only telemetry packages) and none of the 438 routes is a metrics endpoint; job health is written (`maintenanceTask.repository.ts:89`) but never exposed.
- **Impact.** Every outage in this document is visible only by reading warning lines.
- **Fix.** `prom-client`, `/metrics` on loopback or behind a token, outside `/api` and the limiter: HTTP RED, Prisma pool wait and query duration, Redis latency and fallbacks, event-loop lag and memory, job runs and failures, webhook counts, provider calls and errors, audit-write failures; aggregate across PM2 workers.
- **Test.** After one request `GET /metrics` exposes `http_request_duration_seconds_bucket`; a forced audit failure increments its counter.

### A-127

**`/ready` checks no migrations, has no deadline and does not flip during shutdown.** P2 · health · LIVE · CONFIRMED · Phase 7

- **Evidence.** `backend/src/services/health.service.ts:58-59` probe the database and cache only; `backend/src/config/prisma.ts:73` is a bare `SELECT 1` with no timeout; `backend/scripts/preflight.ts:172` counts only unfinished or rolled-back migration rows, so a migration shipped but never deployed passes.
- **Impact.** A build ahead of its schema serves P2021/P2022 errors (400s, A-053) while `/ready` says ready; under pool saturation the probe waits the full 20 s and reports a false outage.
- **Fix.** Compare migration directory names with `_prisma_migrations` at boot (refuse in production) and in `/ready` and preflight; bound each probe at about 2 s; a `draining` flag that makes `/ready` answer 503 during shutdown.
- **Test.** `pendingMigrations(dir, rows)` reports an extra folder; with the ping never resolving, `/ready` answers 503 within 3 s.

### A-128

**The audit trail is thin: 22 admin writes unaudited, few diffs, rows dropped on error.** P2 · audit · LIVE · CONFIRMED · Phase 5 (moved from Phase 7: lead decision D1, Phases 4–5; the admin needs it)

- **Evidence.** Appendix E lists the 22 admin write routes with no audit call (shipping zones, rates and pincodes, return reject and receive, default variant, reindex, synonyms, collection evaluation, presign …); only 10 of 195 audit call sites carry `changes` and 7 of 86 updates have a before/after diff (`pricing.controller.ts:252-255`); the "before" is read outside the write (`catalogAdmin.controller.ts:538-539`); `audit.service.ts:130` `withAudit` has no caller; failures are swallowed (`audit.service.ts:101-104`); the list cannot filter by request id or IP (`auditLog.repository.ts:18`).
- **Impact.** "Who changed this shipping rate, from what, from where" is unanswerable for many money-affecting writes.
- **Fix.** Audit in services with a typed helper that requires `changes` for updates; write money and security audits in the write's transaction (or an outbox); filters and an index for request id and IP; count audit-write failures.
- **Test.** A table-driven test over the route inventory: every admin write (except the seven read-only POSTs) leaves an audit row with its request id, with `changesJson` for updates.
- **Admin.** Reported by the admin as C5 (`admin_clearwood/docs/CURRENT_STATE.md` §5): synonym changes, reindex, popularity recompute, delivery zone, rate and pincode operations and customer-group member changes leave no audit row (recorded in Phase 2).
- **Phases 4–5 (the Part B sweep, class 7).** In the modules Part B touched, audit rows are still written after the write's transaction in `fulfilment.controller.ts` (shipment create, an NDR decision, refund create, approve and execute), `order.controller.ts` (transfer and reversal retries, reconcile, split rules and accounts, payment settings, webhook replay) and `notificationAdmin.service.ts` (templates); fire-and-forget (`void`) after the write in `catalogAdmin.controller.ts` (55 sites), `pricing.controller.ts` (24), `media.controller.ts` (15), `customer-auth.service.ts` (12), `admin-auth.service.ts` (9), `admin-user.service.ts` (5), `role.service.ts` (3), `adminJob.service.ts` (2), `rbac.service.ts`, `adminCustomer.service.ts`, `enquiry.controller.ts`; awaited after the write in `cms.controller.ts` (19), `content.controller.ts` (14), `faq.controller.ts` (14), `document.controller.ts` (2), `report.controller.ts`. Four of Appendix E's 22 are now audited in their transactions (return reject and receive, shipment pickup and sync). H1 fixes the class.
- **Phases 4–5 (found by the D5/D6 helper).** `backend/src/controllers/pricing.controller.ts`: removing customer-group members writes no audit row; adding members and the group's create, update and delete write theirs after the commit, fire-and-forget.

### A-129

**The in-process event bus has no outbox, retry or dead letter.** P2 · jobs · LIVE · CONFIRMED · Phase 5

- **Evidence.** `backend/src/events/catalogEvents.ts:55-58` run listeners after commit and only log failures; `backend/src/events/subscribers.ts:136` increments counters non-idempotently; `:95` reindexes pages.
- **Impact.** A crash, a deploy or one failing listener loses the work; page and help search documents, renamed brands or categories in product documents, and storefront revalidation stay stale until a related write; ProductStat counters drift.
- **Fix.** A transactional outbox row with the business write, drained by a leased worker with retries and dead letters; idempotent counters keyed by order line or cart item.
- **Test.** Make `indexPages` throw once during a page publish: the page becomes searchable after the retry; delivering `order.confirmed` twice raises `purchaseCount` once.

### A-130

**A slow Redis has no circuit breaker.** P2 · dependency failure · LIVE · CONFIRMED (latencies bounded by configuration) · Phase 6

- **Evidence.** `backend/src/drivers/cache/redis.connection.ts:36` (500 ms command timeout), `redis.cache.ts:136`, `:142` (a `wrap` miss costs three round trips), `backend/src/middleware/rateLimitStore.ts:58` (every `/api` request pays the limiter's EVAL).
- **Impact.** A slow Redis hurts more than a down one: up to 1.5 s per cached read and 500 ms per request, with nothing remembering the slowness.
- **Fix.** A breaker in the shared connection (open after N timeouts, half-open probes); a shorter read timeout than for invalidations; export the latency.
- **Test.** A Redis stub delaying every command by 600 ms: after the breaker opens, reads return in under 10 ms from the producer.

### A-131

**Workers can serve staler data than §42 states.** P2 · multi-instance state · LIVE · part CONFIRMED, part SUSPECTED · Phase 6

- **Evidence.** `backend/src/drivers/cache/redis.cache.ts:52` remembers unconfirmed invalidations in one worker's memory, while PROJECT_CONTEXT §42 promises "never a stale hit"; `backend/src/modules/storefront/searchAdmin.service.ts:84` clears the synonym memo in one worker only (`sql.search.driver.ts:123`, 60 s memo).
- **Impact.** After a failed delete the other three workers keep serving the stale entry until its TTL; a synonym edit can take about a minute plus the cache TTL to reach every worker, and stale results are written back to the shared cache.
- **Fix.** Generation counters in cache keys (stored in Redis and MySQL); a synonyms version compared per query (or a few-second memo); correct §42.
- **Test.** The two-process Redis suite: update a synonym through worker A, search through worker B, the synonym applies.

### A-132

**Worst-case outbound latency of 74–81 s, and long admin jobs run inside HTTP requests.** P2 · outbound calls · LATENT · CONFIRMED (computed from configuration) · Phase 5

- **Evidence.** `backend/src/config/env.ts:275-276` (15 s × 4 attempts plus backoff for Razorpay) and `:320-321` (20 s × 3 for Shiprocket); `searchAdmin.service.ts:148` (reindex inline), import commit, popularity recompute, evaluate-all and cart cleanup inline.
- **Impact.** One provider call can exceed the proxy's 60 s timeout; the client retries while the work continues.
- **Fix.** A deadline budget per request with an AbortSignal passed to drivers; cap total provider time; long admin jobs as leased jobs that answer 202; keep nginx `proxy_read_timeout` consistent.
- **Test.** With a provider that never responds, `place()` fails within the configured budget; `POST /admin/search/reindex` answers 202 before the work finishes.

### A-133

**The S3 driver has no HTTP timeouts and lists one page.** P2 · storage · LATENT (`STORAGE_DRIVER=s3`) · CONFIRMED · Phase 7

- **Evidence.** `backend/src/drivers/storage/s3.storage.ts:54`, `:57-71` (no `requestHandler` timeouts), `:185` (one `ListObjectsV2` page of up to 1,000 keys).
- **Impact.** A stalled connection hangs an upload; above 1,000 objects garbage collection reports rows as missing files and misses real orphans.
- **Fix.** `NodeHttpHandler({ connectionTimeout: 3_000, requestTimeout: 30_000 })`; page through `ContinuationToken`.
- **Test.** A client mock returning `IsTruncated: true` with a token: `list()` returns both pages.

### A-134

**Unimplemented drivers can be selected by configuration.** P2 · configuration · LIVE · CONFIRMED · Phase 7

- **Evidence.** `backend/src/drivers/search/index.ts:23-25` boots the Meili stub with a warning (contradicting `meili.search.driver.ts:16`); `backend/src/drivers/mail/index.ts:13-14` and the OTP factory throw for `smtp`, `sms` and `whatsapp` while `container.ts` loads, after env validation accepted them.
- **Impact.** `MAIL_DRIVER=smtp` or `OTP_DRIVER=sms` crash-loops the process until PM2 gives up — an outage from a configuration change; Meili boots and every search answers 503.
- **Fix.** Refuse unimplemented drivers in `envSchema.superRefine` with a clear message; correct the Meili comment.
- **Test.** Parsing `SEARCH_DRIVER=meili` with host and key, or `MAIL_DRIVER=smtp` with its keys, fails and names the driver.

### A-135

**Prisma query events are emitted in production although nothing listens.** P2 · performance · LIVE · SUSPECTED (cost not measured) · Phase 6

- **Evidence.** `backend/src/config/prisma.ts:21` registers `{ emit: 'event', level: 'query' }` in every environment; `:28-29` attach the listener outside production only; every operation also passes through the extension (`:47-49`).
- **Impact.** Per-statement overhead on the performance-sensitive path for nothing.
- **Fix.** Register the query level and the extension only outside production.
- **Test.** Perf-baseline p50/p95 and RSS before and after.

### A-136

**`check:production` inspects secrets only; production can boot with localhost media and sitemap URLs (BC-15).** P2 · configuration · LIVE · CONFIRMED · Phase 7

- **Evidence.** `backend/scripts/check-production.ts:21-33` run `findPlaceholderSecrets` only: a production-like environment with `PAYMENT_DRIVER=mock`, `CACHE_DRIVER=memory`, `LOG_LEVEL=debug` and localhost CORS passes; `backend/src/config/env.ts:174` (`PUBLIC_MEDIA_BASE_URL` default `http://localhost:7180/media`) and `:372` (`SITEMAP_BASE_URL` default `http://localhost:7181`) are not refused in production (`:493`).
- **Impact.** One missing variable at go-live and no image loads anywhere and the sitemap advertises localhost, with no boot failure; a deploy can pass the gate with debug logging and per-worker caches.
- **Fix.** Extend `check:production` (and the boot guard where appropriate) to refuse mock or stub drivers in production, debug logging, permissive or localhost CORS, insecure cookie flags, `localhost`/`127.0.0.1`/`http://` media, CDN and sitemap URLs, `CSRF_ENABLED=false`, `TRUST_PROXY` misconfiguration; ship a generator for a production-like environment with throwaway secrets for the gate.
- **Test.** The gate fails on each unsafe setting, naming the key; it passes on the generated production-like environment.
- **Phases 4–5 (found by the Part A sweep, class 6; the CSRF and demo-seed refusals are done, `a917821` before its rebase).** Still accepted in production: `DATABASE_URL` defaults to a committed credential (`backend/src/config/env.ts:124-127`, `mysql://clearwood:clearwood@…`) and is not in `GUARDED_SECRETS`; `MAIL_FROM` (`:284`, the `{{supportEmail}}` of every email) and `SUPPORT_EMAIL` (`:448`, in the public OpenAPI) default to `.local` addresses; `RAZORPAY_API_BASE` (`:312`) and `SHIPROCKET_BASE_URL` (`:375`) accept `http://`; `RATE_LIMIT_MAX` (`:451`) and `AUTH_RATE_LIMIT_MAX` (`:180`) have no upper bound. Fix with the rest: production requires `DATABASE_URL` and refuses the placeholder or the default, refuses `.local` contacts with `MAIL_DRIVER=smtp`, non-https provider URLs, and caps the limits.

### A-137

**Layering: Prisma in 37 services, data access and business logic in controllers.** P2 · architecture (R1) · LIVE · CONFIRMED · Phase 8

- **Evidence.** 396 Prisma model calls in 37 non-repository files (largest: `pricingAdmin.service.ts` 61, `import-export/import.service.ts` 43, `product.admin.service.ts` 43, `attribute.admin.service.ts` 36, `variant.admin.service.ts` 19, `refund.service.ts` 15); `backend/src/controllers/catalogAdmin.controller.ts:826-838` queries Prisma; controllers import repositories (`order.controller.ts:182-185`, `:205`, `:227`, `:354`, `:388`; `notification.controller.ts:72`; `document.controller.ts:57`, `:108`, `:127`; `fulfilment.controller.ts:69`, `:96`, `:447`; `storefront.controller.ts:92`, `:108`, `:242`); authorization logic in a controller (`catalogAdmin.controller.ts:671-672`); the `/media-signed/*` handler inline in `app.ts:120`.
- **Impact.** Data access cannot be reasoned about or transaction-scoped in one place; audits and money rules live in controllers (A-128).
- **Fix.** Move data access into repositories and logic into services, module by module, with tests green before and after; then an import rule: controllers may not import `repositories/*` or `config/prisma`.
- **Test.** An architecture test that scans controller imports.

### A-138

**God services.** P2 · architecture · LIVE · CONFIRMED · Phase 8

- **Evidence.** `product.admin.service.ts` 1,248 lines, `import.service.ts` 1,233, `checkout.service.ts` 1,183, `catalogAdmin.controller.ts` 1,098, `shipment.service.ts` 1,013, `refund.service.ts` 919 (physical lines).
- **Impact.** The money paths and catalog writes mix mapping, validation, orchestration and persistence, which makes review hard and transactions impossible to scope.
- **Fix.** The splits proposed in the reliability review (mapper, categories, publication, duplicate and SKU services for products; one writer per import entity; session, placement, confirmation and holds services for checkout; …), behind a ~600-line CI cap.
- **Test.** No behaviour test; the CI cap and the A-137 import rule.

### A-139

**Dead code and duplicated rules.** P2 · architecture · LIVE · CONFIRMED (importer scan) · Phase 8

- **Evidence.** `checkout.service.ts:716` `expireStaleOrders` (test-only, and unsafe: it expires without asking the provider, unlike `reconciliation.service.ts:34-92`); `services/product.service.ts` (a second PDP mapping used only by `tests/catalog.test.ts:8`); `productRepository.findById`, `.list`, `.count`, `.findForAdminBySku`; `auditService.withAudit`; `fulfilmentOrderController`; `orderNoteRepository`; `refundService.applyProviderStatus`. Two HTTP retry clients with different policies (`razorpay.payment.driver.ts`, `shiprocket.shipping.driver.UNVERIFIED.ts`); request context extracted four ways (`admin-auth.service.ts:37-43`, `audit.service.ts:110-122`, `order.controller.ts:62-68`, `enquiry.service.ts:107`).
- **Impact.** The obvious job to schedule is the unsafe one; duplicated rules drift (A-023 is the result).
- **Fix.** Delete or wire the dead code; one provider HTTP client with explicit idempotent and non-idempotent policies; one `requestContext(req)`; `knip` or `ts-prune` in CI.
- **Test.** An unused-export check reports zero for `backend/src`.
- **Phase 2.** The helpers no code called in files Phase 2 touched are gone (found by the Phase 2 coverage gate): `collectionRepository.findBySlug`, `.findAll`, `.list`, `.slugExists` and `.count` (with `CollectionFilter`), `cmsCacheService.bannerKey`, `.faqKey`, `.helpKey` and `.ttl`, and `adminUserRepository.count`. The rest of A-139 stays in Phase 8.
- **Phases 4–5 (the coverage gate's helpers).** Gone: `roleRepository.upsertRole` and `.upsertPermission` (`0743e80`; `upsertRole` would also have reset a role's `isSystem` and `position`, found by F2). Still uncalled, for Phase 8: `slugRedirectService.resolve` (`slugRedirect.service.ts:67`; the storefront resolves old slugs through `slugRedirectRepository` in `storefront/redirect.service.ts:72-75`), the four `productRepository` methods above and the category filter only they use (`product.repository.ts:158`), and `fulfilmentNumberService.invoice`, `.creditNote`, `.looksValidShipment` and `.looksValidReturn` (`fulfilmentNumber.service.ts:50-65`; `invoiceService.allocateNumber` allocates from the same series, which `tests/fulfilment-number-coverage.test.ts` pins).
- **Phases 4–5.** The request context is now extracted one way: `backend/src/utils/requestContext.ts` (A-023's fix, Part A3, `d5f7411` – `98abb2d`), used by admin sign-in, the audit service, the order controller and enquiries. The rest of A-139 stays in Phase 8.
- **Phases 4–5 (B5 – B7 and F3 helpers).** `backend/src/modules/pricing/pricingAdmin.service.ts` writes zones, rates and pincode ranges, and `taxClass.admin.service.ts` tax classes, with Prisma directly (R1): their data access belongs in repositories.

### A-140

**A 63-file runtime import cycle through `container.ts`.** P2 · architecture · LIVE · CONFIRMED (import-graph SCC) · Phase 8

- **Evidence.** `backend/src/container.ts` creates the drivers and re-exports 120 services and repositories; 40 services import `cache`, `storage`, `mailer`, `search` or `payment` back from it. The comment at `container.ts:26-30` relies on lazy bindings to keep the cycle safe.
- **Impact.** Any top-level use of a driver during module evaluation reads `undefined`; load order is fragile and the graph is unreadable.
- **Fix.** Move driver construction into `drivers/registry.ts` (no service imports) and import services directly.
- **Test.** A cycle check over `backend/src` in CI.

### A-141

**`process.env` is read outside `config/env.ts`.** P2 · conventions · LIVE · CONFIRMED · Phase 8

- **Evidence.** `backend/src/config/productionSecrets.ts:98`, `backend/src/modules/auth/password.service.ts:42`, `backend/src/modules/notifications/templateRenderer.ts:43`.
- **Impact.** Breaks the "one place reads the environment" rule.
- **Fix.** Pass values from `env`.
- **Test.** A repository test that fails on `process.env` outside `config/env.ts`.

### A-142

**TODOs without an AUDIT id.** P2 · conventions · LIVE · CONFIRMED · Phase 0

- **Evidence.** `backend/src/drivers/mail/smtp.mail.ts:4` (SMTP driver, A-134), `backend/src/drivers/otp/sms.otp.ts:4` (SMS driver, A-134), `backend/src/drivers/search/meili.search.driver.ts:15` (Meilisearch driver, A-134), `backend/src/modules/media/upload.validator.ts:180` (malware scanning, A-064), `backend/src/services/product.service.ts:161` (stale: Prompt 7 shipped, A-139).
- **Impact.** The quality gate requires every TODO to name its AUDIT id.
- **Fix.** Tag each TODO with its id.
- **Test.** A repository test that fails on a TODO without `A-\d{3}`.

### A-143

**The lockfile still installs the removed frontend workspaces' dependencies.** P2 · dependencies · LIVE · CONFIRMED · Phase 0

- **Evidence.** `package.json:10-15` still lists `frontend/web` and `frontend/admin`; `package-lock.json` keeps their workspace entries and 114 packages that only they use and nothing in this repository imports — 19 production (`react`, `react-dom`, `react-router-dom@6.30.6`, `axios` → `follow-redirects@1.16.0`, `@tanstack/react-query`, `zustand` …) and 95 development (`tailwindcss`, `postcss`, `@vitejs/plugin-react`, Babel …).
- **Impact.** `npm ci` on the server installs them; four carry advisories (`react-router`, `react-router-dom` and `follow-redirects` high, `postcss-selector-parser` moderate).
- **Fix.** Drop the workspaces from `package.json` and let npm prune the lockfile; no remaining package changes version. Pinning and the remaining advisories are A-144.
- **Test.** `npm ls react react-router-dom axios follow-redirects` finds nothing; the lockfile has no `frontend/` entry; `npm audit` no longer lists those four packages.

### A-144

**Remaining dependency advisories (zod, markdown-it, csv-parse, qs, development tooling).** P2 · dependencies · LIVE · CONFIRMED · Phase 7

- **Evidence.** `npm audit` (Appendix G): `zod@3.25.76` (memory exhaustion on oversized constrained collections, bounded by the 2 MB body limit; fix needs zod 4, a contract-wide change), `markdown-it@15.0.2` (quadratic DoS, admin-authored input), `csv-parse@5.6.0` (prototype replacement through `columns`, admin import), `qs@6.16.0` (`stringify` only, not reachable); development tooling: vitest, vite, tinypool, esbuild, vite-node, @vitest/mocker, cross-spawn, typescript-eslint/minimatch, source-map-js, prisma/@prisma/config/effect/deepmerge-ts (`concurrently`/`shell-quote` leave with A-056, `postcss-selector-parser` with A-143).
- **Impact.** Low or bounded reachability today; tooling advisories matter on developer machines and CI.
- **Fix.** Upgrade within ranges where available; plan zod 4 with both clients (contract); pin versions.
- **Test.** The triaged audit report in the phase report lists each remaining advisory with its reason.
- **Phases 4–5.** The triage of 2026-12-08 (Appendix G, after A-024) confirms the runtime rows: zod `GHSA-mrhx-c7xc-m3w5` is reachable from every validated body and has no 3.x fix (zod 4, a contract-wide change); markdown-it 15.0.3 is within the declared range (admin help articles, `html: true`); csv-parse needs 7.0.2 (the admin import's `columns` path). Still Phase 7.

### A-145

**86 files fail the format gate.** P2 · tooling · LIVE · CONFIRMED · Phase 0

- **Evidence.** `npx prettier --check . --end-of-line auto` lists 86 files (41 `backend/src`, 25 `backend/tests`, 6 `backend/prisma/seed`, 4 `shared/src`, `backend/scripts/preflight.ts`, `eslint.config.mjs`, 5 root scripts, `docs/PROJECT_CONTEXT.md`, `docs/ROADMAP.md`, `infra/README.md`); the differences are line wrapping beyond `printWidth: 100`.
- **Impact.** A required gate fails on every phase.
- **Fix.** `prettier --write --end-of-line auto` in one formatting-only commit; the four `shared/src` files change bytes but not meaning, so the clients' hashes move (recorded in `docs/CONTRACT_CHANGES.md`).
- **Test.** The format gate passes.

### A-146

**Public settings stay stale after pricing or payment settings change.** P2 · caching · LIVE · CONFIRMED · Phase 5

- **Evidence.** `backend/src/services/setting.service.ts:12`, `:38` cache public settings for 60 s; only `content.service.ts:496` and `catalogSettings.service.ts:83` invalidate them; pricing settings (`pricingAdmin.service.ts:753`) trigger a storefront revalidation that re-reads the stale value; payment settings (`paymentAdmin.service.ts:305`) neither invalidate nor revalidate.
- **Impact.** After a free-delivery threshold change the storefront shows the old "free delivery over ₹X" for up to about 6 minutes while the cart charges the new rule; COD on/off is never pushed.
- **Fix.** Invalidate from every AppSetting writer through one service and tag `settings` for the storefront.
- **Test.** `PUT /admin/pricing/settings`, then `GET /settings/public` reflects the value at once.

### A-147

**Public settings contract: an integer served as a string, two conflicting free-shipping keys.** P2 · contract · LIVE · CONFIRMED (live `/settings/public`) · Phase 2

- **Evidence.** `backend/prisma/seed/33-fulfilment-settings.ts:22` stores `valueType: 'INT'` while `backend/src/services/setting.service.ts:19`, `:29` decode lower-case names only → `fulfilment.return_window_days = "7"`; `seed/01-settings.ts:67` `site.free_shipping_threshold` (₹9,999) vs `seed/15-pricing-settings.ts:62` `pricing.free_shipping_threshold_paise` (₹50,000, the one the engine reads); `README.md:155` points at the dead key.
- **Impact.** A client reading the return window as a number gets nothing; two public free-shipping figures disagree.
- **Fix.** Decode `INT`/`BOOL`/`STRING` (or fix the stored type); stop publishing `site.free_shipping_threshold` (a contract change with a client note); correct the README.
- **Test.** `typeof data['fulfilment.return_window_days'] === 'number'` and no `site.free_shipping_threshold` key.

### A-148

**Business-rule refusals are sent as 403 `FORBIDDEN`.** P2 · errors · LIVE · CONFIRMED · Phase 8

- **Evidence.** `backend/src/modules/media/mediaFolder.service.ts:143`, `:165`; `role.service.ts:147`, `:191`; `admin-user.service.ts:257`, `:293` — the same code as a real permission denial (`requirePermission.ts:23`), which the admin renders as "Ask a Super Admin" (`admin_clearwood/src/lib/api/error-messages.ts:180`).
- **Impact.** A Super Admin deleting a system role is told to ask a Super Admin; the real reason is hidden.
- **Fix.** 409/422 with specific codes (`SYSTEM_ROLE_LOCKED`, `SYSTEM_FOLDER_LOCKED`, `SELF_DELETE_FORBIDDEN`, …) and a client mapping (handoff).
- **Test.** Deleting a system role answers 409 `SYSTEM_ROLE_LOCKED`.
- **Phases 4–5 (found by the Part A sweep, class 5).** More of the class: `REFUND_AWAITING_VERIFICATION` answers 403 (`refund.service.ts:678`, `:735`); `ACCOUNT_DISABLED` answers 403 at `customer-auth.service.ts:153` but 401 elsewhere; `COLLECTION_NOT_AUTOMATIC` and `COLLECTION_RULES_MISSING` answer 400 (`collectionRules.service.ts:271`, `:280`).

### A-149

**Error codes and statuses are inconsistent for the same condition.** P2 · errors · LIVE · CONFIRMED · Phase 8

- **Evidence.** Signed-out: `NOT_AUTHENTICATED` (`authenticate.ts:87`) vs `AUTH_REQUIRED` (`checkout.service.ts:788`); `ACCOUNT_DISABLED` 401 (`authenticate.ts:33`) vs 403 (`customer-auth.service.ts:106`); `INVALID_WEBHOOK_SIGNATURE` 400 vs 401; `SHIPPING_PROVIDER_UNKNOWN` 404 vs 422; `CART_CONFLICT` for three conditions; invalid input answered 400 (`OTP_INVALID`, reset and verify tokens, `INVALID_JSON`) against R2's 422; service-thrown `ZodError`s lose `location`; 26 generic `CONFLICT`s.
- **Impact.** Clients special-case per route; field mapping of 422 details is not uniform.
- **Fix.** One code per condition with one status; specific 409 codes; always `location`.
- **Test.** A static test that fails when one code is thrown with two statuses.

### A-150

**A failing CSV export returns 200 with a header-only file.** P2 · API · LIVE · CONFIRMED · Phase 5

- **Evidence.** `backend/src/modules/catalog-admin/import-export/export.service.ts:115`, `:117` write headers and a BOM before the first query; `errorHandler.ts:183-184` just ends a response whose headers were sent; `cms.controller.ts:160`, `:170` send envelope-shaped 202s outside `ok()`.
- **Impact.** A database error during an export yields a valid-looking CSV with only the header row and an audit row recording a successful export.
- **Fix.** Query the first batch before writing headers; on a mid-stream error destroy the socket; send the 202s through `ok()`.
- **Test.** With the product query failing, `GET /admin/catalog/export/PRODUCT` does not finish as a clean 200.

### A-151

**Raw Prisma rows in responses; the CMS and content DTOs are not in `shared/`.** P2 · contract · LIVE · CONFIRMED (live) · Phase 5 (moved from Phase 8: lead decision D1, Phases 4–5; BC-39)

- **Evidence.** Live `/content/stores` rows carry `openingHoursJson` as a string, `mediaIdsJson`, `deletedAt`, `version`; both clients parse them (`frontend_clearwood/src/lib/cms/records.ts:118`, `admin_clearwood/src/features/pricing/promotions-api.ts:80`, `admin_clearwood/src/features/content/api.ts:8`); `shared/src/types` has no CMS, content or settings types (the storefront's DECISIONS D13 asks for them).
- **Impact.** D3's storage format is the public API: renaming a column silently breaks both clients; internals leak.
- **Fix.** Map rows to DTOs and export the types from `shared/src/types` (additive: new parsed fields beside the old ones, the old ones deprecated with a migration note).
- **Test.** Items of `GET /content/stores` have an `openingHours` array (and, once the deprecation completes, no `…Json` keys or `deletedAt`).
- **Phases 4–5 (found with the admin's pass 5 asks).** BC-65 and BC-66 made the admin's parcel and NDR answers their shared DTOs. Still raw or untyped: the pricing admin's zones, rates and pincodes (`backend/src/modules/pricing/pricingAdmin.service.ts:633-680`, Part F); `remaining[]` of `GET /api/v1/admin/orders/{orderNumber}/shipments` (no shared type, `backend/src/routes/fulfilment.routes.ts:222`). The admin's return answers against `ReturnRequestDto` are fixed with C1 – C3.
- **Phases 4–5 (found by the D5/D6 helper).** `GET /api/v1/admin/pricing/coupons/{id}/redemptions` answers raw rows with bare `customerId` and `orderId` (`backend/src/modules/pricing/coupon.redemption.service.ts` `list`): BC-50's shape (names beside the ids) applies.

### A-152

**Shipping pincode ranges are write-only, and overlapping ranges resolve nondeterministically.** P2 · API · LIVE · CONFIRMED · Phase 4 (moved from Phase 8: lead decision D1, Phases 4–5; the admin needs it, ADM-22)

- **Evidence.** `backend/src/routes/pricing.routes.ts:673` is the only ranges route (POST); `admin_clearwood/src/features/pricing/delivery-dialogs.tsx:335` notes "the API has no list of ranges"; `backend/src/modules/pricing/shipping.service.ts:60`, `:65` pick the first active range with no order.
- **Impact.** A mistaken range (zone, COD, ETA for a whole band) can be neither seen nor removed.
- **Fix.** List, update and delete for ranges; deterministic precedence (narrowest, then newest).
- **Test.** POST a range, GET lists it, DELETE removes it and serviceability falls back.
- **Admin.** Reported by the admin as C7 (`admin_clearwood/docs/CURRENT_STATE.md` §5): ranges can be created but not listed or deleted (recorded in Phase 2).

### A-153

**The resolver answers 422 to a malformed path, which the storefront treats as an outage.** P2 · client integration (storefront) · LIVE · CONFIRMED (live 422s) · Phase 2

- **Evidence.** Live: `GET /api/v1/catalog/resolve?path=/sof%C3%A1` → 422; `frontend_clearwood/src/lib/api/proxy-client.ts:31`, `src/proxy.ts:101`, `src/lib/api/server.ts:116` treat anything but 404 as an outage.
- **Impact.** Mistyped or scanner URLs render the landing's retry state instead of a 404 and cost two API calls each.
- **Fix.** The resolver answers `type: NOT_FOUND` for any syntactically invalid path (a lookup, not a write); the storefront may also map 422 to not-found (handoff).
- **Test.** `GET /catalog/resolve?path=/sof%C3%A1` answers 200 `NOT_FOUND`.

### A-154

**The OpenAPI document is invalid for auth and thin on errors and paging.** P2 · OpenAPI (R7) · LIVE · CONFIRMED (live `/openapi.json`) · Phase 8

- **Evidence.** 116 operations reference `adminBearer`, `adminCookie`, `customerBearer` or `customerCookie`, none declared in `components` (e.g. `backend/src/routes/cart.routes.ts:285`); 72 of 188 authenticated operations declare no security; the CSRF header is undocumented; `backend/src/docs/registry.ts:41-44` common errors are 422/429/500 only (131 of 188 authenticated operations lack 401, 120 of 172 permission-guarded lack 403, 96 of 136 with path params lack 404); `registry.ts:29` leaves `meta` untyped; `openapi.ts:42` points `servers` at localhost; 13 tags are undeclared; multipart bodies are undocumented.
- **Impact.** Swagger UI's "Authorize" cannot work, validators reject the document, and the error and paging contract is not machine-readable.
- **Fix.** Register security schemes and the CSRF header; derive 401/403/404 from route metadata; a `PaginationMeta` schema; `servers` from config; declare every tag; document multipart bodies.
- **Test.** Validate `/openapi.json` with an OpenAPI 3.0 validator in `tests/api.test.ts`; every session route documents 401.

### A-155

**OpenAPI debt is 172 routes (39 %) and the ratchet has four routes of slack.** P2 · OpenAPI (R7) · LIVE · CONFIRMED · Phase 2 (ratchet), Phase 8 (burn-down)

- **Evidence.** `docs/openapi-debt.json:6` — `"count": 172`; `backend/tests/api.test.ts:15` — `const DEBT_CEILING = 176;` checked as `toBeLessThanOrEqual` (`:353`), so four new debt entries would pass despite "This list may only shrink" (`openapi-debt.json:3`). Debt by file: `adminCatalog.routes.ts` 66, `pricing.routes.ts` 42, `cart.routes.ts` 22, `media.routes.ts` 14, `admin.routes.ts` 13, `customerAuth.routes.ts` 7, `storefront.routes.ts` 6, `app.ts` 2. The admin calls 139 undocumented routes, the storefront 19.
- **Impact.** Half of the admin's integration surface has no machine-readable contract; the ratchet does not enforce what it says.
- **Fix.** Set `DEBT_CEILING` to the current count now and lower it with every burn-down, starting with routes the clients call; reach 0 in Phase 8.
- **Test.** The ratchet asserts `openapiDebt.count === DEBT_CEILING`, and `DEBT_CEILING` reaches 0.

### A-156

**`docs/api/*.http` covers 221 of 438 routes; whole modules have no file.** P2 · documentation (R11) · LIVE · CONFIRMED · Phase 8

- **Evidence.** Twelve files ending at `10a-cms.http`; no requests at all for admin shipments (0/7), returns (0/7), refunds (0/3), NDR (0/2), documents (0/1), notifications (0/3), reports (0/1), customers (0/1), payment attention (0/1), pricing customer groups, discount rules, price lists, shipping zones, rates, pincodes and ranges, tier prices, catalog attributes and attribute groups, CMS FAQ categories, stores and testimonials, public `track/shipments/{awb}` and `/media-signed/*`.
- **Impact.** Manual verification and onboarding for fulfilment, refunds, documents, notifications, reports and pricing admin rely on reading code.
- **Fix.** `09b-fulfilment.http`, `09c-documents-notifications-reports.http`, `06b-pricing-admin.http`, `10b-faq-help-content.http`, and extensions of 03, 08 and 09a.
- **Test.** A test that resolves every `.http` request line against the route inventory and enforces a rising coverage floor.

### A-157

**Contract pins and the BC register drift; one BC number names two things.** P2 · contracts · LIVE · CONFIRMED · Phase 2, Phase 8 (handoff)

- **Evidence.** `admin_clearwood/contracts/manifest.json:4` pins `e37609f` (backend HEAD `bf82c0b`; only `shared/src/types/cart.ts` differs, `droppedCoupon`, unused by the admin); `frontend_clearwood/docs/PRODUCTION_REVIEW.md:216` still lists BC-13 as open (done in `e591889`); "BC-11" means "export the CMS DTOs" at `frontend_clearwood/docs/DECISIONS.md:405` and "tree tile renditions" in 02B; BC-26 to BC-29 exist only in `frontend_clearwood/docs/prompts/10-auth-account.md:117-139`; there is no `docs/CONTRACT_CHANGES.md`. Behaviour drifts too: the admin's real-stack e2e `e2e-real/backend-alignment.spec.ts:69` (written against `e37609f`) fails deterministically because backend `524633b` deliberately keeps specifications a product already holds editable after their attribute is unlinked (`product.admin.service.ts:636-644`), where the test expects a refusal.
- **Impact.** The DTO-export request cannot be tracked separately; readers believe closed gaps are open; the admin's `contracts:check --against-backend` is red for a change it does not consume.
- **Fix.** Create `docs/CONTRACT_CHANGES.md`; the admin re-pins (handoff); one BC register with unique ids (the DTO export gets its own id) that both clients link to.
- **Test.** `npm run contracts:check -- --against-backend` is green in both clients after the handoff, and the admin's `npm run e2e:real` passes with `backend-alignment.spec.ts:69` updated.

### A-158

**Stale documentation: README, DB_MIGRATION_PLAN, parts of PROJECT_CONTEXT, code comments.** P2 · documentation · LIVE · CONFIRMED · Phase 8 (DB_MIGRATION_PLAN with the Phase 6 migration)

- **Evidence.** `README.md:9` ("Status: Prompt 1 of 17"), `:24` (SQLite), `:38` (`npm run dev` runs three apps); `docs/DB_MIGRATION_PLAN.md:1`, `:6-7`, `:20`, `:35`, `:46`, `:118-122`, `:146`, `:260` (SQLite now, `@db.*` forbidden, SQLite rollback, SQLite tests); `docs/PROJECT_CONTEXT.md` §2/§4/§10/§11 (SQLite, Vite frontends, "current prompt 4"), `:79` (D4 forbids `@db.*`, retired in 17A), `:1982` (45 binary columns; now 46); comments that are no longer true: `idempotency.ts:176`, `reconciliation.service.ts:30`, `cartExpiry.service.ts:13`, `pricingContext.loader.ts:679`, `searchDocument.repository.ts:89`, `seed.ts:51-59`.
- **Impact.** An operator following the migration plan would attempt a SQLite rollback; reviewers trust guarantees that do not hold.
- **Fix.** Rewrite DB_MIGRATION_PLAN for MySQL only (current migrations, rollback, failed-deploy runbook); update README and the stale constitution sections (adding, never weakening); correct the comments. `.github/copilot-instructions.md` was refreshed in Phase 0.
- **Test.** Documentation only.

### A-159

**No coverage provider is installed, so the 85 % line-coverage gate cannot be measured.** P2 · tooling · LIVE · CONFIRMED · Phase 0

- **Evidence.** `backend/package.json` declares `vitest` but neither `@vitest/coverage-v8` nor `@vitest/coverage-istanbul`, and `node_modules/@vitest` contains neither; `backend/vitest.config.mts` has no `coverage` block. The program's quality gate asks for at least 85 % of the lines in every module a phase touches and every transition of the payment and shipping state machines.
- **Impact.** Every phase would report coverage as an unverified claim.
- **Fix.** Add `@vitest/coverage-v8` at the installed vitest version, a `coverage` block (v8 over `src/**/*.ts`; text summary, JSON summary and HTML into `backend/coverage/`, which is already ignored) and an `npm run test:coverage` script; the normal run stays uninstrumented.
- **Test.** `stack.ps1 backend-test --coverage` writes `backend/coverage/coverage-summary.json` with per-file line totals.

### A-160

**The recorded pricing fixture hashed `engineVersion`, a label echoed from the local `PRICING_ENGINE_VERSION`: a fresh checkout failed 200 of 200 cases.** P2 · tooling · LIVE · CONFIRMED · Phase 1 (found while running the Phase 1 suite from a worktree; gate repair)

- **Evidence.** `backend/tests/helpers/pricingCases.ts` `fingerprint()` hashed every breakdown field except `calculatedAt` and `contextHash`. `engineVersion` is not computed: `pricing.engine.ts:811` copies the option `pricing.facade.ts:116` passes from `env.PRICING_ENGINE_VERSION`, whose default and `.env.example` value is 2 (`env.ts:227`), while `tests/fixtures/pricing-breakdowns.json` was recorded on the one checkout whose untracked `.env` still says 1. With an `.env` generated from `.env.example`: "200 of 200 breakdowns changed against the recorded fixture".
- **Impact.** The full suite was red on every fresh checkout and green only where the stale value survives, and a configuration label was indistinguishable from a pricing regression.
- **Fix.** Exclude `engineVersion` from the fingerprint and assert it separately against the env; re-record - after proving the current code reproduces the old fixture byte for byte under `PRICING_ENGINE_VERSION=1`.
- **Test.** The fixture passes with `PRICING_ENGINE_VERSION` 1 and 2.

### A-161

**The catalog-clock tests gave their "before" reads 1.2–3 s of wall clock, and under the full suite with coverage those reads took longer.** P2 · tooling · LIVE · CONFIRMED · Phase 1 (found by the Phase 1 coverage gate runs; gate repair)

- **Evidence.** Five tests put a schedule boundary a moment ahead and then do a handful of writes, a reconcile pass and HTTP reads that must all land before it: `backend/tests/catalog-hardening.test.ts:821` and `:864` (a collection window opening and closing 1.5 s out), `:880` (a product leaving the new-arrival window 2 s out), `:906` (a product publishing 1.2 s out, then two racing reconcile workers), `backend/tests/catalog-correctness.test.ts:675` (a price-rule window 2 s out) and `backend/tests/catalog-management.test.ts:397` (a scheduled publication and a featured window 3 s out). The Phase 1 coverage runs (`stack.ps1 backend-test --coverage`, 8 workers) failed twice: at `:851` with 79 files ("expected true to be false": the collection already showed), and, after that test was widened, at `:886` with 101 files ("expected false to be true": the product had already aged out). Each file alone passes.
- **Impact.** A gate that depends on machine load: the full suite with coverage, which the phase gate requires, could fail with nothing wrong in the code, and the failures read like real catalog bugs.
- **Fix.** Put every boundary six seconds out, take the "before" readings first and assert that they finished before the boundary (so a slow machine fails with that message, not a misleading one), wait for the boundary itself plus 200 ms instead of a fixed sleep, and give each test 60 s. The boundary is still crossed by the clock, never by a write.
- **Test.** The full suite with coverage passes; the three files pass alone in 64 s.

### A-162

**The idempotency middleware accepts keys of up to 200 characters, but the ledger column holds 191: a longer key cannot be stored and the write runs unprotected.** P2 · idempotency · LIVE · CONFIRMED · Phase 7 (found while raising the Phase 1 coverage of `middleware/idempotency.ts`)

- **Evidence.** `backend/src/middleware/idempotency.ts:41` refuses only keys shorter than 8 or longer than 200 characters; `backend/prisma/schema.prisma:789` declares `IdempotencyKey.key` as `@db.VarChar(191)`. The insert of a 192–200-character key fails, the failure lands in the "ledger unavailable" branch (`idempotency.ts:123-125`; `:57` and `:109-112` after A-003's `90c07a5`), and the handler runs with nothing recorded. Probe on a throwaway database: the same 195-character key sent twice to `POST /me/addresses` answered 201 twice, created two addresses and left no ledger row.
- **Impact.** A client that sends such a key loses the retry protection it asked for and gets no error saying so. Today's clients send UUID-based keys (36–60 characters), so nothing reaches it yet; place-order is unaffected because A-003 claims the checkout session in the database.
- **Fix.** Refuse keys longer than 191 characters with the existing 422 (or widen the column with a migration), and keep the validation and the column in one place so they cannot drift; with A-067 (scope keys per principal).
- **Test.** A 192-character key answers 422 and creates nothing; a 191-character key is recorded and replayed.
- **Phases 4–5 (sibling, found by the A3 sweep).** `backend/src/middleware/idempotency.ts:107` stores `req.originalUrl` (without its query) unclipped in `IdempotencyKey.path` (`@db.VarChar(255)`): a protected write whose path is longer than 255 characters (a long route parameter) fails the ledger insert the same way, logs a false "ledger unavailable" error and runs unprotected. Same fix (clip or refuse with the column sizes of `backend/src/db/columnSizes.ts`) and test, with A-162 in Phase 7.

### A-164

**Split account and split rule edits check `version` on a read: two concurrent edits both land.** P2 · payments admin · LIVE · CONFIRMED · Phase 3 (found during the Phase 1 coverage work)

- **Evidence.** `backend/src/modules/payments/paymentAdmin.service.ts:116` and `:166` compare `input.version` with a row read a moment earlier; `:124` and `:180` then update by id alone. The shape of A-092 (cart `If-Match`).
- **Impact.** Two admins editing one payout account or split rule from the same version both get 200; the later write silently replaces the earlier one, so a changed share or recipient is lost without a 409.
- **Fix.** Claim the version in the write (`updateMany({ where: { id, version } })`, 409 `STALE_RESOURCE` on a miss) and add both to `tests/predicated-writes.test.ts`.
- **Test.** `Promise.all` of two `PATCH /api/v1/admin/payments/split-rules/{id}` with the same `version`: exactly one 409 (today two 200s).

### A-165

**A refund's failed restock is only logged, and the refund is marked restocked all the same.** P2 · refunds, inventory · LIVE · CONFIRMED · Phase 5 (found during the Phase 1 coverage work)

- **Evidence.** `backend/src/modules/payments/refund/refund.service.ts:853-888` — `restock` catches a failed `inventoryService.adjust` per item and logs "restock failed — refund stands, stock left for manual correction", then sets `restockedAt` for the whole refund. Nothing records which units failed; neither `GET /api/v1/admin/payments/attention` nor the ledger checks look at restocks.
- **Impact.** A refund whose units were to go back on sale reads as restocked although some never did; the sellable stock is short and no screen asks anyone to correct it.
- **Fix.** Record the restocked quantity per refund item (as `ReturnItem.qtyRestocked` does after A-017), set `restockedAt` only when every unit went back, and list partly restocked refunds in the attention queue.
- **Test.** Fail `inventoryService.adjust` for one line of a two-line restocking refund: the refund stays PROCESSED, `restockedAt` stays null and the attention queue lists it (today `restockedAt` is set and the queue is silent).

### A-166

**Courier quotes and bookings ignore what the admin chose, and a failed quote is a server error.** P2 · fulfilment · LATENT (courier API paths; the seeded MOCK courier reaches them locally) · CONFIRMED · Phase 4 (what manual shipping reaches: a hand-entered AWB, an inactive pickup location, `force` on cancel) and Phase 10 (courier quotes, `courierStrategy`, `courierId`, the operation statuses): lead decision D1, Phases 4–5 (found during the Phase 1 coverage work)

- **Evidence**
  - `backend/src/modules/fulfilment/shipment.service.ts:472-476` — a failed quote is logged and the raw `ProviderError` rethrown, against the comment above it; it never passes `toAppError` (`providerGateway.service.ts:273`), so the API answers 500 `INTERNAL_SERVER_ERROR` with the courier's message in `details.hint` outside production (`backend/src/middleware/errorHandler.ts:170`).
  - `backend/src/controllers/fulfilment.controller.ts:130` never passes a strategy, so `shipment.service.ts:478` always ranks `LOWEST_COST`; the shipping setting `courierStrategy` (`shippingSettingsSchema`, `shared/src/schemas/fulfilment.ts:310`) is read nowhere in `backend/src` (R8).
  - `shared/src/schemas/fulfilment.ts:57`, `:77` (`courierId`) and `:106` (`force` on cancel) are accepted and never read; `shipment.service.ts:316`, `:416` use a pickup location by code without checking that it is active.
  - `shipment.service.ts:647-653` — a shipment whose AWB was entered by hand has no `providerShipmentId`, so scheduling its pickup answers 422 "Assign an AWB before scheduling a pickup".
  - `providerGateway.service.ts:209` and `backend/src/repositories/shipment.repository.ts:422`, `:436` write and read the operation statuses `SUCCESS` and `RETRYING`; `PROVIDER_OPERATION_STATUSES` (`shared/src/enums.ts:256-261`) has PENDING, SUCCEEDED, FAILED and SKIPPED (D2).
- **Impact.** A courier that cannot quote looks like a server bug; the admin's courier strategy, a forced cancel and a pre-chosen courier silently do nothing; a report or filter on the shared operation statuses misses every successful call.
- **Fix.** Map quote failures through `toAppError`; read `courierStrategy` from the shipping settings; honour or drop `force` and `courierId` (a logged contract change); refuse an inactive pickup location with 422; give a hand-entered AWB a precise answer; journal `SUCCEEDED` and add `RETRYING` to the shared union or stop writing it.
- **Test.** A courier timeout on `GET /api/v1/admin/orders/{orderNumber}/serviceability` answers a provider error code, not 500; with `courierStrategy: FASTEST` the quickest courier ranks first; a successful operation is journalled `SUCCEEDED`.
- **Phases 4–5 (B5).** `fulfilment.auto_ndr_policy` is seeded `REATTEMPT_TWICE`, which is not one of `NDR_POLICIES`; it and `fulfilment.courier_strategy` are allow-listed for this item by the settings register (A-185) and are given their meaning, additively, when Phase 10 builds courier automation. The shipping settings answer `options.providers` and `options.pickupLocations` read-only: their admin routes come with Phase 10 (couriers) and Phase 8 (pickup points).

### A-168

**Cart, checkout and wishlist loose ends: a billing-only edit forgets the saved shipping address, wishlist stats count deleted lists, the abandoned filter ignores its setting.** P2 · cart, checkout · LIVE · CONFIRMED · Phase 5 (found during the Phase 1 coverage work)

- **Evidence**
  - `backend/src/modules/orders/checkout.service.ts:784` starts `shippingAddressId` at null and sets it only when the request names one; `:267` writes it back, so `PATCH /api/v1/checkout/{sessionId}` with only a billing address clears the session's saved shipping address id and the order's shipping address loses its `sourceAddressId`.
  - `backend/src/repositories/cart.repository.ts:453` (most-wishlisted) and `:485` (item total) count items on soft-deleted wishlists, so a guest list merged at sign-in is counted twice.
  - `cart.repository.ts:221` — the admin cart list's `abandoned` filter uses a hard-coded 6 h instead of `CART_ABANDON_AFTER_HOURS`, the threshold cleanup uses (`cartExpiry.service.ts`).
  - `backend/src/modules/cart/cartMerge.service.ts:298` says "the newer row wins" for a recently viewed product seen as guest and customer, but the guest row is always the one dropped.
  - `backend/prisma/seed/26-demo-addresses.ts:63` says no seeded zone covers 682555, but an uncovered pincode resolves to the default zone as serviceable (`backend/src/modules/pricing/shipping.service.ts:83-87`, by design), so the demo address meant to show "we don't deliver here" never does.
  - `backend/src/modules/pricing/pricing.engine.ts:614` traces a coupon worth ₹0 on eligible lines as "no eligible items in the cart".
- **Impact.** Orders lose the link to the saved address they came from; admin wishlist and cart reports disagree with the configured thresholds and with themselves; the demo data cannot show an unserviceable address; price traces mislead whoever debugs a coupon.
- **Fix.** Keep the session's existing address ids unless the request replaces them; filter soft-deleted lists in both statistics; read `CART_ABANDON_AFTER_HOURS`; keep the newer recently viewed row; seed the unserviceable pincode as an explicit non-serviceable entry; trace a zero coupon as such.
- **Test.** A billing-only PATCH keeps `shippingAddressId`; after a guest list merges at sign-in each product counts once; with `CART_ABANDON_AFTER_HOURS=2` a cart idle for 3 h is listed as abandoned.

### A-169

**Recently viewed is never recorded through the API: its `record` handler has no route.** P2 · storefront API · LIVE · CONFIRMED · Phase 5 (moved from Phase 8: lead decision D1, Phases 4–5; the storefront needs it) (found during the Phase 1 coverage work)

- **Evidence.** `backend/src/controllers/cart.controller.ts:359` defines `recentlyViewedController.record`; `backend/src/routes/cart.routes.ts:603`, `:609` mount only `list` and `clear`, and nothing else calls `recentlyViewedService.record`. The sign-in merge and the per-owner cap work on rows nothing can create.
- **Impact.** The storefront's "recently viewed" list is always empty; the feature, its merge and its cap are dead code that tests can reach only by calling the service.
- **Fix.** Mount `POST /api/v1/me/recently-viewed` (guest or customer, rate limited, product must be live) with OpenAPI and a `docs/api` entry, or record the view server-side when a product page is served; log the new endpoint in `docs/CONTRACT_CHANGES.md`.
- **Test.** Viewing two products through the API lists them newest first in `GET /api/v1/me/recently-viewed`.

### A-170

**Navigation, product-relation and tier-price admin writes carry no version: the last save silently wins.** P2 · admin API, concurrency · LIVE · CONFIRMED · Phase 5 (moved from Phase 8: lead decision D1, Phases 4–5; the admin needs it)

- **Evidence.** `PATCH /api/v1/admin/navigation/items/{id}` (`backend/src/routes/content.routes.ts:379-385`, `navigationItemUpdateSchema` at `shared/src/schemas/cms.ts:452`), `POST /api/v1/admin/navigation/{key}/reorder` (`content.routes.ts:411-417`, `cmsReorderSchema`), `PUT /api/v1/admin/catalog/products/{id}/relations` (`backend/src/routes/adminCatalog.routes.ts:1093-1099`, `productRelationsSchema` at `shared/src/schemas/catalogAdmin.ts:426`) and `PATCH /api/v1/admin/pricing/tier-prices/{id}` (`backend/src/routes/pricing.routes.ts:459-465`, `tierPriceUpdateSchema` at `shared/src/schemas/pricing.ts:256`) take no `version`, and `NavigationMenu`, `NavigationItem`, `ProductRelation` and `TierPrice` (`backend/prisma/schema.prisma:1068`, `:1079`, `:707`, `:892`) have no version column, while products, carts, wishlists and enquiries answer a stale write with 409 `STALE_RESOURCE` (`repositories/versioned.updateVersioned`). Reported by the admin as C4 (`admin_clearwood/docs/CURRENT_STATE.md` §5).
- **Impact.** Two admins editing one menu, one product's related products or one tier price overwrite each other without a word; a reorder sent from a stale list can undo an item another admin just added or moved. Rare with few admins, but silent.
- **Fix.** A `version` on the menu (item edits and reorders move it), on `TierPrice`, and for relations the product's own `version`; each write takes the caller's version through `updateVersioned` and answers 409 `STALE_RESOURCE`. An additive, online-safe migration (`version INT NOT NULL DEFAULT 0`) and a logged contract change (an optional field first, required after both clients send it).
- **Test.** Two PATCHes of one tier price with the same version: the second answers 409 `STALE_RESOURCE` and the first value stays; the same for a navigation item, a menu reorder and a relations PUT.

### A-171

**`GET /admin/pricing/settings` does not return `shippingTaxClassCode`, which the PUT accepts.** P2 · admin API · LIVE · CONFIRMED · Phase 5 (moved from Phase 8: lead decision D1, Phases 4–5; the admin needs it)

- **Evidence.** `shared/src/schemas/pricing.ts:493` — `pricingSettingsSchema.shippingTaxClassCode`, which `PUT /api/v1/admin/pricing/settings` stores as `pricing.shipping_tax_class_code` (`backend/src/modules/pricing/pricingAdmin.service.ts:722`); the GET answers `PricingSettings` (`shared/src/types/pricing.ts:120-130`), built by `backend/src/modules/pricing/pricingContext.loader.ts:93-110`, which resolves the class into `shippingTaxRateBp` and drops its code. Reported by the admin as C8.
- **Impact.** The pricing settings form cannot show which tax class shipping uses, so a save either re-sends a guess or leaves the field out; the rate alone does not name the class.
- **Fix.** Add `shippingTaxClassCode: string` to `PricingSettings` and return it (additive; a re-pin for both clients, logged in `docs/CONTRACT_CHANGES.md`).
- **Test.** PUT `{ shippingTaxClassCode: "GST_12" }`, then GET answers `shippingTaxClassCode: "GST_12"` with `shippingTaxRateBp: 1200`.

### A-172

**Cart clean-up has no dry run: it changes carts at once, with thresholds as low as an hour.** P2 · admin API, cart · LIVE · CONFIRMED · Phase 5 (moved from Phase 8: lead decision D1, Phases 4–5; the admin needs it, ADM-40)

- **Evidence.** `POST /api/v1/admin/carts/cleanup` (`backend/src/routes/cart.routes.ts:961-966`) validates `cartCleanupSchema` (`shared/src/schemas/cart.ts:208-212`: `abandonAfterHours` from 1, `expireGuestAfterDays` and `expireCustomerAfterDays` from 1, no `dryRun`) and runs `cartExpiryService.cleanup` (`backend/src/modules/cart/cartExpiry.service.ts:51-75`), which marks carts ABANDONED and EXPIRED in batches of 500 and answers only the counts. Nothing moves a cart back. Reported by the admin as C9 (accepted there behind an explicit acknowledgement).
- **Impact.** One mistyped threshold changes thousands of carts before anyone sees a number; with A-051 (cleanup detaches every cart it marks from its owner) each of those shoppers comes back to an empty cart.
- **Fix.** `dryRun: true` answers the counts (and a sample of cart ids) the same thresholds would change, without writing; the admin shows them before the real run. A-051 (Phase 5) remains the fix for the detach itself.
- **Test.** A dry run answers the counts a real run with the same thresholds then reports, and no cart changes in between.

### A-173

**Business enquiries have no quote, no history and no link to the order they become.** P2 · leads · LIVE · CONFIRMED · PRODUCT DECISION (from the admin's risk register, recorded in Phase 2)

- **Evidence.** `Enquiry` (`backend/prisma/schema.prisma:755-786`) holds a status, an assignee and one `adminNote`: no quote (amount, validity, lines), no history of notes or status changes, no `orderId`. The admin API is the list, the assignees, one read and `PATCH /api/v1/admin/enquiries/{id}` (`backend/src/routes/enquiry.routes.ts:169-198`), which overwrites the note. Reported by the admin as E1.
- **Impact.** Bulk and made-to-order enquiries, the business the shop is built around, are handled outside the system: the quote lives in email, each note replaces the last, and nobody can tell which order an enquiry became.
- **Fix (after the decision).** Decide the flow (a quote in the admin accepted on the storefront, or a record only); then an enquiry history (status changes, notes, assignments), a quote in paise (D5) and an `orderId` link set when the order is placed with the enquiry's reference.
- **Test.** After the decision: two notes leave two history rows; an order placed from a quoted enquiry links back to it.

### A-174

**Staff cannot create an order: every order starts at the storefront checkout.** P2 · orders · LIVE · CONFIRMED · PRODUCT DECISION (from the admin's risk register, recorded in Phase 2)

- **Evidence.** `backend/src/routes/order.routes.ts:689-850`: the admin order routes list, read, reconcile, change status, cancel and retry transfers; there is no `POST /api/v1/admin/orders`. Orders come only from `POST /api/v1/checkout/{sessionId}/place`. The admin records the flow as "customer orders on the storefront" (`CURRENT_STATE.md` §5, E1).
- **Impact.** A phone, showroom or enquiry order must be keyed in by the customer, or by staff signed in as the customer; a quoted price cannot be honoured.
- **Fix (after the decision).** Decide who may create orders and at which prices; then an assisted order that builds a checkout session for a customer or a guest contact, applies an approved quote as an audited price override, and places it through the same `place` path, so stock, coupons, tax and idempotency stay one code path.
- **Test.** After the decision: an assisted order appears in the customer's account at the quoted price, holds stock exactly like a storefront order, and is audited.

### A-175

**Three permission codes guard nothing: customer, enquiry and audit exports have no endpoint.** P2 · RBAC · LIVE · CONFIRMED · Phase 5 (moved from Phase 8: lead decision D1, Phases 4–5; D7, ADM-41)

- **Evidence.** `shared/src/enums.ts:1427`, `:1449`, `:1461` define `order.customer.export`, `lead.enquiry.export` and `system.audit.export` in `PERMISSION_CODES`; no route requires any of them (`order.customer.block`, `:1426`, got its route with AG-1 in Phase 2, `fc5f5e2`). Reported by the admin as S2.
- **Impact.** The role editor offers permissions that do nothing, so an admin who grants "export customers" believes it is controlled, and a future export would ship under a code roles already hold.
- **Fix.** Build the three exports (paginated, audited, rate-limited, minimal personal data) or retire the codes from `PERMISSION_CODES` and every role by a data migration; then a test that every permission code is required by a route or listed as reserved.
- **Test.** Over the route inventory: every `PERMISSION_CODES` entry is required by at least one route.

### A-176

**The cache's invalidation epoch never expires, and production Redis was set to evict rate-limit counters.** P2 · cache, rate limits · LIVE · CONFIRMED · Phase 2 (found by the Phase 2 system design)

- **Evidence.** `backend/src/drivers/cache/redis.cache.ts:112` and `:224` `INCR` the `{prefix}!epoch` key, which has no TTL; `infra/README.md` configured `maxmemory 256mb` with `maxmemory-policy allkeys-lru`, and nothing checked the policy. The rate-limit counters (`rateLimitStore.ts`) share that Redis.
- **Impact.** Under an LRU policy a full Redis evicts rate-limit counters as readily as cache entries, so the credential limits (A-019) silently reset under memory pressure, and a key without a TTL leaves only by eviction. Giving the counter a TTL alone is not enough: an epoch that expired and was incremented again repeats a value a builder already read (ABA) and lets a stale value back in.
- **Fix.** Each invalidation writes a fresh token with `EX 86400` instead of incrementing; production runs `noeviction` with `maxmemory 768mb` (`docs/SYSTEM_DESIGN.md` §5, `infra/README.md`); `npm run preflight` refuses any other policy when `NODE_ENV=production` and reports it elsewhere.
- **Test.** `tests/redis-integration.test.ts` (A-176): every key family under a run prefix - cache entries, the epoch, a counter - has a TTL; a value built before an invalidation is refused although the epoch expired in between; the preflight fails `allkeys-lru` in production, reports it in development and passes `noeviction`.

### A-177

**Every rendition is stored twice, in the source format and as WebP; only WebP is shown.** P2 · media, disk · LIVE · CONFIRMED · Phase 6 (found by the Phase 2 system design)

- **Evidence.** `backend/src/modules/media/image.processor.ts:188-194` (`formatsFor`) emits every preset in the source format as well as in the preset's formats (`WEBP` for every preset in `RENDITION_PRESETS`, `shared/src/constants.ts`): a photo gets 16 renditions for 8 labels (`docs/SYSTEM_DESIGN.md` §5 measured 1.52 MB of renditions for a detailed 3840 × 2400 JPEG at `MAX_IMAGE_DIMENSION=4000`). The storefront renders `<picture>` with AVIF and WebP first and uses a source-format rendition only as the `<img>` fallback (`frontend_clearwood/src/lib/media/resolve.ts:41`, `:146-161`), which a browser that supports WebP never downloads.
- **Impact.** Half of the rendition files, and their encoding time on upload, serve a fallback almost no browser fetches; media is the one store that grows quickly (SYSTEM_DESIGN §5 plans S3 before 100 GB).
- **Fix.** Emit the source format only for the presets a consumer without WebP needs (the Open Graph size and an email size) and WebP for the rest; measure the saving on the SYSTEM_DESIGN §5 photo; a one-off job (dry run first) removes the redundant files.
- **Test.** A JPEG upload creates WebP for every preset and JPEG only for the kept presets; the storefront's fallback still resolves.

### A-178

**The admin session list shows the latest renewal as the sign-in and never a last use; logout-all counts tokens, not sessions.** P2 · sessions · LIVE · CONFIRMED · Phase 5 (moved from Phase 7: lead decision D1, Phases 4–5; the admin needs it, UX-77) (found during Phase 2, BC-27)

- **Evidence.** Rotation marks the presented token used and never revoked (`backend/src/repositories/refreshToken.repository.ts:39-44`), so a live session keeps one unrevoked row per renewal. `listFamilies` (`:74`) keeps each family's newest row, and `admin-auth.service.ts:550` and `:552` answer that row's `createdAt` as the session's `createdAt` and its `usedAt` - always null on the newest row - as `lastUsedAt`. `logoutAll` (`admin-auth.service.ts:352-358`) answers the `updateMany` row count as `sessionsRevoked` (`adminAuth.controller.ts:62`).
- **Impact.** The admin's "where am I signed in" screen dates every renewed session from its latest renewal, never shows a last use, and logout-all reports more sessions ended than existed. Display only: no session survives that should not.
- **Fix.** Read sessions the way the customer list does (BC-27, `refreshTokenRepository.listSessions`: the oldest token on record is the sign-in, the newest the latest renewal) and count distinct families on logout-all (`revokeOtherSessions` already does).
- **Test.** Two admin sign-ins and one renewal: `GET /admin/auth/sessions` shows the renewed session's sign-in as `createdAt` and the renewal as `lastUsedAt`; logout-all answers `sessionsRevoked: 2`.

### A-179

**Closing an account leaves the person's details in their enquiries, which have no retention rule, and in logs nothing purges yet.** P2 · data lifecycle · LIVE · CONFIRMED · Phase 5 (found during Phase 2, BC-29)

- **Evidence.** `backend/src/repositories/customer.repository.ts` `closeAccount` erases what BC-29 names: the customer row, addresses, wishlists, recently viewed, carts and their checkout sessions, sessions, reset tokens and one-time codes. It leaves `Enquiry` rows the customer sent (`name`, `email`, `phone`, `customerId`; `backend/prisma/schema.prisma:755`), for which `docs/SYSTEM_DESIGN.md` §9 sets no retention, and `LoginAttempt.identifier` (the email or phone), earlier `AuditLog.actorEmail` values, `NotificationLog` recipients and `SearchQueryLog` (`customerId`, `ip`, `rawQuery`; no index on `customerId`, `schema.prisma:1370`), whose §9 retention nothing enforces yet (A-114).
- **Impact.** Under the DPDP Act 2023 a closed account's details should go once no purpose or law needs them: an enquiry's never go, and the logs outlive their retention because nothing purges them.
- **Fix.** A retention rule for `Enquiry` (lead decision: anonymise a set time after its last change, or at account closure once it is closed); the A-114 purge enforces §9 for the logs; `SearchQueryLog` gets an index on `customerId` before any per-customer erasure touches it.
- **Test.** An enquiry past the rule's window carries no name, email or phone; the purge removes login attempts older than 90 days.

### A-180

**A deploy serves the previous release's cached DTO shapes until their TTL runs out.** P2 · cache, deploys · LIVE · CONFIRMED (seen on the local stack, 2026-12-06) · Phase 3 (found after the Phase 2 restart; fixed in C8)

- **Evidence.** `backend/src/drivers/cache/redis.cache.ts:86`, `:113` read and write `keyPrefix + key`, and the prefix is the deploy-independent `REDIS_KEY_PREFIX` (`backend/src/config/env.ts:127`); no key carries the release that wrote it. Entries live up to `MAX_TTL_SECONDS` = 86,400 (`backend/src/drivers/cache/cache.driver.ts:29`); the category tree (`cat:tree:`, `backend/src/services/category.service.ts:20`) for `CATALOG_CACHE_TTL_SECONDS` (300). On 2026-12-06, after the Phase 2 API restarted with BC-12, `GET /api/v1/catalog/categories/tree` answered without `listingCount` for up to 300 s: the new code read the old release's cached tree.
- **Impact.** After every deploy that changes a cached DTO, clients get the previous shape (missing or stale fields) for minutes and, for day-long keys, up to 24 hours; a client that relies on a new field breaks on a cached answer while the uncached routes already carry it.
- **Fix.** A release segment in every cache key, shared by all workers of one deploy (`APP_RELEASE` set at deploy, falling back to the backend version and commit at build, never a per-process value); rate-limit counters and the A-176 epoch keep their semantics; infra/README's deploy steps say it.
- **Test.** A value cached under one release is never served under the next.

### A-183

**A cash-on-delivery order gets no confirmation email, and the only template says the payment was received.** P2 · notifications · LIVE · CONFIRMED · Phase 5 (found by the Phase 3 bug-class sweep)

- **Evidence.** `ORDER_CONFIRMED` is sent only by the follow-up steps of an order a payment confirmed (`backend/src/modules/orders/orderFollowUp.service.ts:132`, `order.confirmedPaymentId`); Phase 2 sent it from the online confirmation only, so COD orders never had one. Its template (`backend/prisma/seed/35-notification-templates.ts:48-57`) says "Your payment of {{paidAmount}} has been received", which would be false for a COD order.
- **Impact.** A shopper who chose cash on delivery is told nothing after placing it but what the page showed.
- **Fix.** A COD confirmation template (seeded create-only, say `ORDER_CONFIRMED_COD`: the amount due on delivery) sent by the same follow-up step for an order confirmed without a payment.
- **Test.** A COD placement logs one `ORDER_CONFIRMED_COD` notification and no `ORDER_CONFIRMED`; a retried step sends nothing twice.

### A-184

**The test database template is fingerprinted without the code its seed runs.** P2 · test tooling · LIVE · CONFIRMED (Phase 3 C4) · Phase 8 (found by the Phase 3 bug-class sweep: a cache key that misses an input, A-180's class)

- **Evidence.** `backend/tests/helpers/mysqlTemplate.ts:49-75` (`fingerprintSources`) hashes `prisma/schema.prisma`, `prisma/migrations` and `prisma/seed` only, but the seed runs `src/` services (refunds, returns, checkout). In C4 a fail-first run with `src/` stashed and a new migration cached a template seeded by the old code, and the passing run reused it: the seeded refund had pre-C4 parts and a ledger check failed until the cached `template-*.sql` was deleted by hand.
- **Impact.** After a change to what the seed's services write, tests can run against a database the old code seeded and pass or fail for the wrong reason.
- **Fix.** Add the source files the seed imports (their import graph from `prisma/seed`) to the fingerprint, or the whole of `src/` behind a flag for fail-first runs.
- **Test.** A change to a service the seed calls yields a new fingerprint; a change to an unrelated route does not.
- **Phases 4–5 (found by A6).** Seed 44 reads `backend/src/jobs/codes.ts` (the `MaintenanceTask` rows, now with `outbox-drain` and `admin-jobs`), and since the outbox the seed's catalogue writes leave PENDING `OutboxEvent` rows through `src/` services: both are seed inputs the fingerprint misses.
- **Phases 4–5 (found by the lead; the same cache, a second defect).** Two runs that find no cached template for one fingerprint both build it, and nothing serialises them: `backend/tests/global-setup.ts:77-89` drops and recreates `clearwood_test_tpl_<fingerprint>` (and the shared `clearwood_test_shadow`) on entry, so the later run drops the earlier run's database mid-seed. Seen on 2026-12-08: two targeted runs in one worktree right after a new migration; the first failed in global setup inside the seed (`media.service.ts` `upload` from `seedBrands`), with no test run. Worktrees at the same commit share the fingerprint, so parallel helpers race the same way. Fix: take a MySQL advisory lock named after the fingerprint (`GET_LOCK`, a timeout longer than one build) around the build, and re-check the dump file once it is held; a shadow database per build. Test: two global setups started together for an uncached fingerprint build it once, and both runs pass.

### A-185

**Settings nothing reads.** P2 · settings (R8) · LIVE · CONFIRMED · Phase 4 (found by the Phase 3 bug-class sweep, class 6)

- **Evidence.** `backend/prisma/seed/33-fulfilment-settings.ts:24-45` seeds `fulfilment.return_window_days`, `fulfilment.courier_strategy` (A-166), `fulfilment.auto_ndr_policy` and `fulfilment.tracking_poll_minutes`; no code reads or writes any of them. `backend/prisma/seed/01-settings.ts:32-46` seeds `site.phone`, `site.whatsapp` and `site.email` from env beside the CMS's `site.contact_phone`, `site.whatsapp_number` and `site.support_email` (`backend/src/modules/cms/content.service.ts:423-425`); the storefront prefers the CMS keys and falls back to the old ones, so clearing a CMS value brings the env value back. `shared/src/schemas/fulfilment.ts:324-348` (`shippingSettingsSchema`, 21 fields, three of them COD settings the payment settings own, A-037) has no route; both clients vendor it unused.
- **Impact.** An admin who could edit the fulfilment keys would change nothing; a contact detail cannot be removed from the storefront; a client building a shipping-settings form on the shared schema would save COD values nothing reads.
- **Fix.** With Phase 4's shipping settings: read each `fulfilment.*` key or delete it (contract row), drop the COD fields from the shipping schema (they live in the payment settings) and give it its route; retire the three `site.*` keys in favour of the CMS ones (migration note for the storefront's fallback).
- **Test.** Every seeded setting key is read somewhere (a register test like `collation.test.ts`); the shipping schema has no COD field.

### A-186

**A return's amounts and tax are re-derived from a rounded per-unit share.** P2 · returns, money (M5) · LATENT (returns are frozen, A-047) · CONFIRMED · Phase 5 (found by the Phase 3 bug-class sweep, class 8)

- **Evidence.** `backend/src/modules/fulfilment/return.service.ts:243-251` sets a return line's `refundableAmountPaise` and `refundableTaxPaise` to `Math.round(lineTotal / qty) × qty` and `Math.round(tax / qty) × qty`, and `:335-338` re-derives the approved amount the same way; the refund itself is booked later by the refund calculator from the lines (`:513`), which splits a line's money and tax per head losslessly (A-036, A-076).
- **Impact.** The amount a return shows staff and the shopper can differ by paise from the refund actually booked, and its tax is a rounded proportion of the line's.
- **Fix.** The return's amounts come from the refund calculator's preview of its lines (the same function the refund uses), so the two always agree.
- **Test.** A line of 3 whose total does not divide by 3: the return's amount equals the refund's, paisa for paisa, for every quantity.

### A-187

**Popularity scores are recomputed only when staff click.** P2 · storefront · LIVE · CONFIRMED · Phase 5 (found by the Phase 3 bug-class sweep, class 9; Appendix D lists it as manual)

- **Evidence.** `backend/src/modules/storefront/popularity.service.ts:52` (`recomputeScores`) has one caller, the admin route (`backend/src/controllers/storefront.controller.ts:299`); no job runs it.
- **Impact.** The storefront's "popular" sort reflects whenever someone last clicked, not the last seven days of views, carts and purchases.
- **Fix.** A `popularity-recompute` job in the clearwood-worker on its lease (daily), the admin route running it under the same lease.
- **Test.** The job's run updates scores and drops the listing cache; a click beside a running job answers 409.

### A-188

**An admin money action that reaches Razorpay and then fails writes no audit row.** P2 · audit · LIVE · CONFIRMED · Phase 3 (found while checking the Phase 3 rule "an audit row for every admin money action"; the sweep's class 7, a failure only logged)

- **Evidence.** Before the fix, `backend/src/controllers/fulfilment.controller.ts` `execute` and `backend/src/controllers/order.controller.ts` `retryTransfers` and `retryReversal` wrote their audit row only after the service returned. `refundService.execute` throws 502 `REFUND_PENDING_VERIFICATION` when Razorpay may have created the refund and 502 `REFUND_PROVIDER_FAILED` when it refused; `retryReversal` throws when Razorpay cannot be read back after the claim.
- **Impact.** The attempt whose outcome is unknown, the one staff most need to trace, has no row naming who made it; the refund keeps its attempt count but not the actor.
- **Fix.** `auditService.attempt` writes the row whatever the outcome: a success carries the same meta as before; a failure carries `outcome: 'FAILED'` and the error's status and code, then the error is rethrown unchanged.
- **Test.** `payments-refunds.test.ts`: an execute Razorpay never answers and one it refuses each leave a CRITICAL row naming the admin with its 502 code; a reversal retry whose read-back fails leaves one with 502 `PAYMENT_PROVIDER_UNAVAILABLE`.

### A-189

**Search normalisation turns Devanagari vowel signs into spaces, so Hindi queries and product text match as single letters.** P2 · search · LIVE · CONFIRMED · Phase 5 (found by the Phases 4–5 A3 sweep while checking text limits)

- **Evidence.** `backend/src/drivers/search/tokenize.ts:9` (`PUNCTUATION = /[^\p{L}\p{N}\s]+/gu`) keeps letters and digits only, and Devanagari vowel signs, the virama and the nukta are combining marks (`\p{M}`), so `normalise` replaces them with spaces: `normalise('सोफा')` is `'स फ'`, `'कुर्सी'` is `'क र स'` and `'पलंग'` is `'पल ग'` (checked with Node 22 on 2026-12-08). The same function normalises search documents at index time and queries at query time, and suggestions (`highlightRange`) use it too.
- **Impact.** A shopper who types a Hindi word matches every document that contains its consonants as separate one-letter tokens: irrelevant results, no useful ranking, and a synonym such as `सोफा → sofa` can never match.
- **Fix.** Keep combining marks in the token class (`/[^\p{L}\p{M}\p{N}\s]+/gu`) while still stripping Latin diacritics (the NFD step), then rebuild the search documents with the reindex job (G3).
- **Test.** `normalise('सोफा') === 'सोफा'` and `tokenise('कुर्सी सोफा')` gives two tokens; a product titled in Hindi is found by its Hindi name and not by a single consonant.

### A-190

**S3 storage calls have no timeout and never take the request's deadline.** P2 · storage · LATENT (`STORAGE_DRIVER=local` today) · CONFIRMED · Phase 7 (found by the Phases 4–5 A7 sweep, class 8)

- **Evidence.** `backend/src/drivers/storage/s3.storage.ts:54` builds the `S3Client` without a `requestHandler` (no `connectionTimeout` or `requestTimeout`), and every `this.client.send(…)` (`:103`, `:127`, `:138`, `:145`, `:153`, `:167`, `:184`, `:201`) passes no `abortSignal`, so none of them stops at `REQUEST_DEADLINE_MS` (A-132's `currentDeadline()`).
- **Impact.** With S3 switched on, a slow or unreachable bucket holds an upload, a media read or a document download past nginx's 60 s, and a job's storage call past its timeout.
- **Fix.** `new NodeHttpHandler({ connectionTimeout, requestTimeout })` from env values, and `send(command, { abortSignal: currentDeadline()?.signal })`; a timeout or abort answers 503 `SERVICE_UNAVAILABLE` with `Retry-After` (S5).
- **Test.** Against a local server that accepts and never answers, an upload ends by the request's deadline with 503 and `Retry-After`.

### A-191

**The admin's reconcile runs the whole reconciliation inside the request, past the request deadline.** P2 · payments, operations (S7) · LIVE · CONFIRMED · Phase 5 (found by the Phases 4–5 A7 sweep, class 8)

- **Evidence.** `backend/src/controllers/order.controller.ts:326-341` (`reconcile`) runs `paymentReconciliationJob` through `runJob` in the request (Phase 3: under the job's lease, 409 `RECONCILIATION_RUNNING` beside a live run); the job's timeout is 480 s and its batch 100 orders (`backend/src/jobs/definitions.ts`), while A-132 bounds every request's outbound calls to `REQUEST_DEADLINE_MS` (25 s) and nginx cuts the request at 60 s.
- **Impact.** With Razorpay live, a click on a backlog reads Razorpay past the deadline: the calls after 25 s fail as RETRYABLE and are left for the worker's next run, so the report the click answers under-counts; a backlog that outlasts nginx answers 504 while the run goes on.
- **Fix.** A job-form kind `orders.reconcile` (permission `order.order.update`, under the same lease) answering 202 with its `JobStatus` and the `ReconciliationReportDto` as its result; the synchronous route keeps its 200 and its report (lead decision D12), deprecated until the admin's final pass.
- **Test.** `POST /api/v1/admin/jobs {"kind":"orders.reconcile"}` answers 202; the worker's tick runs it and the job's result is the report; beside a live reconciliation lease the kind waits and the old route still answers 409.

### A-192

**A payment-provider outage answers 502 with no `Retry-After`.** P2 · payments, errors (S5) · LATENT (`RAZORPAY_ENABLED=false`) · CONFIRMED · Phase 9 (found by the Phases 4–5 A7 sweep, class 5)

- **Evidence.** `backend/src/drivers/payment/payment.driver.ts:66-69` maps a provider call that failed without a decision to 502 `PAYMENT_PROVIDER_UNAVAILABLE` (`details.outcome` UNKNOWN or RETRYABLE, A-011); `backend/src/middleware/errorHandler.ts:323-328` sets `Retry-After` on 503s only.
- **Impact.** A client cannot tell how long to wait before retrying a payment step the provider could not answer; S5 asks every availability failure to say it. The status stays 502: it is the documented Phase 3 contract and HTTP's meaning for a failed upstream (lead decision, Phases 4–5: S5's 503 is for the API's own dependencies).
- **Fix.** Add `Retry-After` (seconds, from the driver's back-off) to 502 `PAYMENT_PROVIDER_UNAVAILABLE` when `details.outcome` is RETRYABLE; additive, with the Razorpay go-live (Phase 9) and the storefront's Prompt 15.
- **Test.** A provider call refused before sending answers 502 with `Retry-After`; an UNKNOWN outcome answers without one (it is read back, never retried blindly).

### A-193

**The countdown block's `endsAt` refuses a datetime-local value every other admin date reads as IST.** P2 · CMS, time (S4) · LIVE · CONFIRMED · Phase 8 (found by the Phases 4–5 Part A sweep, class 4)

- **Evidence.** `shared/src/cms/blockRegistry.ts:331`, `:335` use `z.string().datetime()` for the countdown's `endsAt`, while every other admin date goes through `shared/src/time.ts` (`istInstantSchema`, `istWindowEndSchema`).
- **Impact.** A datetime-local value from the block editor is refused instead of being read as IST.
- **Fix.** `istWindowEndSchema` for `endsAt` (the registry is shared: additive for clients, a re-pin).
- **Test.** `endsAt: "2027-04-01T10:00"` is saved as `2027-04-01T04:30:00.000Z`.

### A-194

**A conflict names the field but not the record in the way.** P2 · errors (S5) · LIVE · CONFIRMED · Phase 8 (found by the Phases 4–5 Part A sweep, class 5)

- **Evidence.** Taken codes, SKUs and keys answer 409 with `details.field` but without the existing record: `role.service.ts`, the attribute, tax-class and pricing services, `paymentAdmin.service.ts`; `DUPLICATE_REMAINDER_RULE` (`split.service.ts:626`) names nothing.
- **Impact.** Staff are told a code is taken but not by which record, so they cannot open it (S5: "the id and name of the record in the way for a conflict").
- **Fix.** `details.conflictsWith: { id, code | name }` for admin records; never for a customer's email or phone.
- **Test.** A duplicate role code answers 409 carrying the existing role's id and code.

### A-195

**`VALIDATION_ERROR` has two `details` shapes, and its issues did not say the limit a value broke.** P2 · errors (S5) · LIVE · CONFIRMED · Phase 5 (the limit) and Phase 8 (the shapes) (found by the Phases 4–5 Part A sweep, class 5)

- **Evidence.** `backend/src/middleware/validate.ts:46` answers an array of issues; services answer an object with `field` (`AppError.validation(…, { field })`). The issues carried no `maximum` or `minimum`, so a client could only say "at most N characters" by copying N from the schema.
- **Impact.** Clients parse two shapes and hard-code limits that drift.
- **Fix.** Add the bounds to every issue (additive; done in Phases 4–5); document both shapes and converge them in Phase 8 with A-149.
- **Test.** A `too_big` issue carries `type`, `maximum` and `inclusive` (done); one shape documented in OpenAPI (Phase 8).

### A-196

**Materialized paths built from slugs can outgrow their 255-character columns.** P2 · data (A-023 class) · LIVE · CONFIRMED · Phase 8 (found by the Phases 4–5 Part A sweep)

- **Evidence.** `Category.path`, `HelpCategory.path` and `MediaFolder.path` are `VarChar(255)`, built from slugs of up to 160 characters (`backend/src/utils/slug.ts:11`): `category.admin.service.ts:174`, `:245`, `:276` (and every descendant on a move), the import's CATEGORY writer, help categories and media folders.
- **Impact.** A deep tree or long slugs fail late with `VALUE_TOO_LONG` on `path`, a column nobody typed.
- **Fix.** Measure the new path (on a move, the deepest descendant's) and refuse 422 on `slug` or `parentId` before writing.
- **Test.** A 160-character slug under a 100-character path answers 422 with `details.field: slug` and writes nothing.

### A-197

**Generated variant names and SKUs are never measured against their columns.** P2 · catalogue (A-023 class) · LIVE · CONFIRMED · Phase 8 (found by the Phases 4–5 Part A sweep)

- **Evidence.** `backend/src/modules/catalog-admin/variantMatrix.service.ts:187` joins option labels of up to 255 characters each into `ProductVariant.name` (255); `:186` and `:47` (`renderPattern`: a 120-character pattern, a SKU of up to 191 and value codes) fill `ProductVariant.sku` (191).
- **Impact.** Generating a matrix with long labels fails with `VALUE_TOO_LONG` part-way, or not at all until a row is written.
- **Fix.** The preview flags combinations that will not fit; generate refuses 422 on `namePattern` or `skuPattern`.
- **Test.** Long labels answer 422 with `details.field: namePattern` and create nothing.

### A-198

**Upload `tags` sent as one string skip the tag rules and the 25-tag cap.** P2 · media, validation · LIVE · CONFIRMED · Phase 8 (found by the Phases 4–5 Part A sweep)

- **Evidence.** `shared/src/schemas/media.ts:63-74` splits a comma-separated `tags` string without `mediaTagSchema` (40 characters, a fixed character set) or the 25-tag cap, which the array form applies.
- **Impact.** Any text, of any length and count, is stored as tags through the multipart form.
- **Fix.** `.pipe(z.array(mediaTagSchema).max(25).optional())` after the split.
- **Test.** `tags: "ok,<script>"` answers 422 on `tags.1`.

### A-199

**Staff have no in-system way to send a customer a message about an order: `OrderNote` has no route.** P2 · orders, API completeness · LIVE · CONFIRMED · Phase 8 (found by the Phases 4–5 B7 helper)

- **Evidence.** `orderNoteRepository` (`backend/src/repositories/document.repository.ts:171-183`) has no caller (A-139 lists it as dead code); the only staff text a shopper could see is the note on a status change (`POST /api/v1/admin/orders/{id}/status` with `isCustomerVisible`), which the storefront does not show. Since Phases 4–5 the shopper's shipment timelines show only standard words (BC-47's siblings, lead decision like D2).
- **Impact.** Staff tell a customer anything about an order by phone or email, outside the system, with no record on the order.
- **Fix.** Order-note routes: the admin writes a note and marks it customer-visible; the owner's order detail answers visible notes without the author's name; an email on a new visible note (a template); with the storefront's ask for showing them.
- **Test.** A customer-visible note appears on `GET /api/v1/me/orders/{orderNumber}` without its author; an internal one never does.

### A-200

**Shopper-facing order timelines answer the staff member's email as `actorName`, and a staff cancel's reason reaches the shopper by default.** P2 · privacy, orders (lead decision D2's rule) · LIVE · CONFIRMED · Phase 4 (found by the Phases 4–5 B7 helper)

- **Evidence.** `backend/src/controllers/order.controller.ts:222` records the admin's email as the history row's `actorName`, and `toTimelineDto` (`backend/src/modules/orders/order.service.ts:156-167`) answers it on the shopper's `GET /api/v1/me/orders/{orderNumber}/timeline` and on `POST /api/v1/orders/track`; the row "derived from shipment progress" names the admin who moved the parcel. A staff cancel's typed reason is written customer-visible without staff choosing it.
- **Impact.** Any shopper (or anyone with an order number and its email on the track route) can read staff email addresses and internal reasons; the storefront hides them, the API does not.
- **Fix.** Shopper-facing answers carry no staff identity (`actorName` null or a generic name) and show a staff-typed note only when staff marked it customer-visible; a cancel's reason is internal unless marked.
- **Test.** After an admin status change and an admin cancel, the shopper's timeline and the track answer contain neither the admin's email nor the typed reason; a note marked customer-visible still appears.

### A-201

**A cookieless `GET /wishlists` stores a new guest list on every call.** P2 · wishlist, data growth · LIVE · CONFIRMED · Phase 5 (found by the Phases 4–5 A8 helper)

- **Evidence.** `backend/src/controllers/cart.controller.ts:234` resolves a guest owner and `backend/src/modules/wishlist/wishlist.service.ts:47` (via `:34`) creates the default list on a read when none exists.
- **Impact.** Every cookieless caller - a crawler, a monitor - adds a `Wishlist` row per request; since Phases 4–5 the retention purge bounds them to the guest window, but they still churn the table.
- **Fix.** Answer a virtual empty list on read (as `emptyCart` does for the cart) and create the list on the first write.
- **Test.** A cookieless `GET /api/v1/wishlists` answers an empty list and leaves no row.

### A-202

**A refused shopper request still refreshes the guest cookie, so the guest-row purge can miss a live session.** P2 · cart, wishlist, retention · LIVE · CONFIRMED · Phase 5 (found by the Phases 4–5 A8 helper)

- **Evidence.** `ownerForWrite` and `ownerOf` set the guest cookie before the service runs (`backend/src/controllers/cart.controller.ts:51`, `backend/src/controllers/order.controller.ts:64`); a refused wishlist write, recently-viewed beacon or placement slides the cookie's expiry but stores nothing. The guest-row purge (A-114, `0c54065` before its rebase) counts a guest session's latest stored activity; the cart paths now record a visit (`cartService.markGuestActive`), the others do not.
- **Impact.** A guest whose only requests in the window were refused could lose wishlists and recently viewed products that a still-valid cookie can read.
- **Fix.** Set the cookie only when the request succeeds, or record the visit on those paths too.
- **Test.** A refused wishlist write leaves the cookie's expiry unchanged (or records the visit); the purge keeps that guest's rows.

### A-203

**One stranger's wrong guesses or code requests can hold back a destination's one-time codes for everyone.** P2 · authentication, availability · LATENT (no SMS provider yet: the OTP drivers are stubs, A-026, A-134) · CONFIRMED · Phase 7 (found by the Phases 4–5 D1 helper)

- **Evidence.** After Phases 4–5's D1 (A-020, lead decision D5), code requests are budgeted per requester, but what happens after a request still works per destination: the guess budget that refuses new codes (`backend/src/modules/auth/otp.service.ts:147` on `p45-d1`) and the verify route's identifier-only limiter bucket (`backend/src/routes/customerAuth.routes.ts:529`), the resend cooldown and the supersession of the live code (`otp.service.ts:107`, `:151`).
- **Impact.** Ten wrong guesses from anywhere stop new codes for that phone or address for an hour; a stranger's request starts the resend cooldown and replaces the owner's code, at most `OTP_DESTINATION_MAX_PER_HOUR` (20) times an hour. A customer who signs in only by code is held back; a password still works. The per-client budget (`OTP_CLIENT_MAX_PER_HOUR`, 30 an hour) counts an IPv4 address, which a mobile carrier may share among many customers (found by D1).
- **Lead decision (Phases 4–5).** Kept as they are for now: one live code per destination and a destination-wide guess budget are what bound brute force of a 6-digit code from many clients (at most 20 codes × 5 guesses an hour). Making them per client multiplies the live codes a guess can match. Revisit with the SMS provider, before OTP sign-in goes live.
- **Fix.** Choose a design that keeps both properties, for example: a code bound to the requesting client, accepted from another client only after a second factor; or a destination-wide guess budget that a successful password sign-in or the code's own delivery channel resets. Write the bound down.
- **Test.** An attacker's ten wrong guesses and repeated requests from other clients neither stop the owner's next code nor raise the chance of a correct guess above the written bound.

### A-204

**A transaction that locks a range and then inserts into the same index can deadlock with its twin under REPEATABLE READ.** P2 · data layer, concurrency · LATENT (measured once, on a path now fixed) · CONFIRMED · Phase 6 (found by the Phases 4–5 D1 helper)

- **Evidence.** MySQL's default isolation, REPEATABLE READ, takes gap locks on the ranges a transaction reads with a lock or updates. Two such transactions for neighbouring keys that then insert into the same index each wait for the other's gap. Measured on the one-time-code send (`p45-d1`, `otp.service.ts`, before `521aada`): under REPEATABLE READ, 16 of 20 sends for unrelated destinations from unrelated clients failed with P2034 (deadlock). It runs READ COMMITTED now, as checkout placement (A-003) and the outbox claim (A-129) already do. The other interactive transactions that lock or update a range and then insert have not been swept.
- **Impact.** Unrelated customers' requests fail together with 409 `WRITE_CONFLICT` (A-053's mapping of a deadlock) under load, on whichever path has the pattern.
- **Fix.** Sweep every `runInTransaction` / `$transaction` that reads with `FOR UPDATE`, or updates a range, and then inserts into the same table: run it READ COMMITTED, or lock point keys (a guard row, as `CodGuard` and `OtpSendGuard` do), and retry a P2034 once where the transaction is safe to repeat.
- **Test.** Per site found: 20 parallel writes for unrelated keys all succeed (as `tests/sign-in-throttle.test.ts` proves for the one-time code).

### A-205

**A legacy PARTIALLY_REFUNDED order is told "delivered" again when it is re-derived.**
P2 · notifications, fulfilment · LIVE · CONFIRMED · Phase 4 (found by the Phases 4–5 B1 – B4 helper; closed in Part B)

- **Evidence.** `backend/src/modules/fulfilment/shipment.service.ts` (`noticesFor`) wrote ORDER_DELIVERED whenever the order moved to DELIVERED from another status; `backend/src/modules/orders/orderStateMachine.ts` gives PARTIALLY_REFUNDED an edge to DELIVERED (A-078); a refund booking or a courier repeat re-derives the order (`followParcelsIn`).
- **Impact.** An order a refund left PARTIALLY_REFUNDED before A-078 is moved back to DELIVERED by its first re-derivation, and its customer is emailed "delivered" a second time. The per-order dedupe key cannot stop it: the first message predates the outbox, or its row was purged after 7 days (A-114).
- **Fix.** Write ORDER_DELIVERED only for the order's first arrival at DELIVERED, read from its history under the order lock before the move.
- **Test.** `status-transitions.test.ts`: a delivered order set PARTIALLY_REFUNDED, its outbox rows gone, re-derived: no new ORDER_DELIVERED row; a legacy order delivered for the first time still gets one.

### A-206

**`npm run orders:refund-status -- --apply` skips orders when a correction takes one out of its pages.**
P2 · payments, operations · LIVE · CONFIRMED · Phase 4 (found by the Phases 4–5 B1 – B4 helper; closed in Part B)

- **Evidence.** `backend/src/modules/payments/refund/refund.service.ts` (`correctPaymentStatuses`) paged with a Prisma cursor and `skip: 1`. A correction (for example back to CAPTURED) takes the page's last order out of the filter, so the next page's first order was skipped. Sibling: `backend/src/repositories/storefront.repository.ts:226` (`findIndexable`, the search rebuild) pages the same way, so a product unpublished during a rebuild makes the next one be skipped.
- **Impact.** An order whose payment state disagrees with its refunds stays wrong after an `--apply` run (a second run catches it); a search rebuild can miss a product until its next write.
- **Fix.** Keyset pages on `id >` the last id seen. The search rebuild's sibling is fixed with G3 (A-054).
- **Test.** `fulfilment-api.test.ts`: three orders to correct with `batch: 1` are all corrected in one run.

### A-207

**Two staff moving one pickup day at the same time: the last write wins silently.**
P2 · fulfilment, concurrency · LIVE · CONFIRMED (reasoned, not executed) · Phase 6 (found by the review of Phases 4–5 B1 – B4, its R1)

- **Evidence.** `backend/src/modules/fulfilment/shipment.service.ts:1004` (`schedulePickup`): booking again from PICKUP_SCHEDULED with another day is a same-status move whose compare-and-set (`shipmentRepository.transitionStatus`) is on the status only, not on the day the move was decided from.
- **Impact.** Both staff get 200; the parcel keeps the day written last, and the other believes theirs stands (both are on the timeline and in the audit log).
- **Fix.** Predicate the reschedule on the pickup day it was read with; the loser answers 409 `SHIPMENT_CHANGED` naming the stored day.
- **Test.** Two reschedules of one parcel at once on real MySQL: one 200, one 409, and the stored day is the winner's.

### A-208

**A refund's units are matched to a mixed line's parcels in a fixed order, and a return's refund counts as live before the return records it.**
P2 · refunds, fulfilment · LIVE · CONFIRMED (reasoned, not executed) · Phase 6 (found by the review of Phases 4–5 B1 – B4, its R2)

- **Evidence.** `backend/src/modules/fulfilment/shipment.service.ts:1435` (`withdrawRefundedIn`) reads a line's live refunded units against its parcels without knowing which unit a refund paid back: on a line with one unit delivered and another refunded while in transit, the refund is read as covering the delivered unit first. `backend/src/modules/fulfilment/return.service.ts:583`: a return's refund is created before `ReturnRequest.refundId` records it, and in that window a void-parcel move counts it as a live refund that is not a return's.
- **Impact.** On such a line a voided parcel can take one unit too few or too many off the shipping (SHIP offered for a unit already refunded, or not offered for one still owed). Rare: a mixed line, or a return's refund in flight during a void move.
- **Fix.** Attribute a refund's units to undelivered units first, and record a return's refund link in the transaction that creates the refund.
- **Test.** A two-unit line, one unit delivered and the other refunded in transit, then its parcel RTO_DELIVERED: SHIP not offered and the refund's `withdrawnQty` is 1; a return's refund created while a parcel voids is not withdrawn.

### A-209

**A refund's booking or failure re-derives the order after its commit, so a crash in between leaves the order where it was.**
P2 · refunds, fulfilment (S2) · LIVE · CONFIRMED (reasoned, not executed) · Phase 5 (Part C) (found by the Phases 4–5 Part B sweep, class 3)

- **Evidence.** `backend/src/modules/payments/refund/refund.service.ts:2102`: the booking of a processed refund commits, and only then `shipmentService.syncOrderStatus` derives the order (A-078: the units it took off the shipping may have been all that was still owed). `:296-302` `releaseWithdrawal` runs the same derivation after a refund FAILED commits (`:815`, `:1015`, `:1154`, `:1540`) and swallows its failure (`.catch(warn)`).
- **Impact.** After a crash between the two (or a swallowed failure), the order is not moved to DELIVERED and its customer is not told "delivered" when the refunded units were the last owed, or its `fulfillmentStatus` still says FULFILLED for units owed again, until a later parcel move. `canShip` reads live units, so SHIP is still offered. A redelivered `refund.processed` webhook or a staff retry re-derives a booking; nothing re-derives a failure.
- **Fix.** Make the derivation durable work of the write: an outbox row (for example `order.followParcels`, handled by `shipmentService.syncOrderStatus`) enqueued in the booking's transaction and in a transaction with the FAILED advance.
- **Test.** Make `syncOrderStatus` throw once after a booking whose units were the last owed: after the outbox drain the order is DELIVERED with one ORDER_DELIVERED row; the same after a failed refund for `fulfillmentStatus`.

### A-210

**Refunds and delivery problems do not say what staff can do now; the admin mirrors the rules.**
P2 · admin API (S9) · LIVE · CONFIRMED · Phase 5 (Part C; a D10 follow-up) (found by the Phases 4–5 Part B sweep, class 1)

- **Evidence.** `shared/src/types/order.ts:358` `RefundDto` and `shared/src/types/fulfilment.ts:270` `NdrRecordDto` carry no `allowedActions`. Approve and execute accept only what `REFUND_PREDECESSORS` (`backend/src/modules/payments/paymentStates.ts:34`) and the execution claim allow, and a refund held for verification must never be executed again (403 `REFUND_AWAITING_VERIFICATION`, A-148); an NDR decision needs the NDR OPEN, ACTION_REQUESTED or RTO and its parcel UNDELIVERED (`backend/src/modules/fulfilment/ndr.service.ts:34`, `:71`), and the parcel's status is not in `NdrRecordDto`. Part B gave orders, parcels and returns `allowedActions` (D10); transfer and reversal retries have the same gap.
- **Impact.** The admin must copy the refund and NDR transition rules, offers buttons the API refuses (409/422/403 after the click), and drifts when a rule changes.
- **Fix.** `allowedActions` on the admin's refund and NDR answers, computed from the same tables the routes enforce (new shared unions, for example `REFUND_ACTIONS` = APPROVE, EXECUTE; NDR: the `NDR_ACTIONS` the decision accepts now), table-driven in `allowed-actions.test.ts`; additive, a CONTRACT_CHANGES row and ADM words.
- **Test.** The allowed-actions walk over every refund and NDR status: each listed action succeeds and each unlisted one is refused.

### A-211

**A new payment attempt's number is counted, then written.**
P2 · payments (S3) · LATENT (online payment) · CONFIRMED (reasoned) · Phase 9 (found by the Phases 4–5 Part B sweep, class 2)

- **Evidence.** `backend/src/repositories/payment.repository.ts:98` (`attemptFor`): `attemptNumber: (await this.countAttempts(orderId)) + 1`; `Payment` has only an index on `(orderId, attemptNumber)` (`backend/prisma/schema.prisma:2069`).
- **Impact.** Two new attempts of one order recorded at once (two events for two payment ids) share a number; the admin's payment list and `findByProviderOrderId`'s order (`attemptNumber desc`) are then ambiguous. Cosmetic: money paths use the payment id.
- **Fix.** Derive the number in the insert (`INSERT … SELECT COALESCE(MAX(attemptNumber), 0) + 1` under the order lock) or stop storing it and order by `createdAt, id`.
- **Test.** Two `attemptFor` calls for one order with different payment ids at once: numbers 2 and 3.

### A-212

**Two proofs of one unproven account at once both claim it.**
P2 · authentication (S3) · LIVE · CONFIRMED (reasoned, not executed) · Phase 5 (Part D) (found by the Phases 4–5 Part B sweep, class 2)

- **Evidence.** `backend/src/modules/auth/customer-auth.service.ts:173-233` (`settleProof`, called at `:447` with the account read at `:441`): the "nothing on the account was ever proven" branch revokes every session (`:213`) and then claims the row with an unpredicated `customerRepository.update` (`:214`), from a reading of `emailVerifiedAt`/`phoneVerifiedAt` taken before; no lock or compare-and-set.
- **Impact.** When the email and the phone of one unproven account are proven at the same moment (A-001's case: the person who registered it and the identifier's real owner), both claims land: the later write owns the row and removes the other identifier, but the earlier prover's session, issued after the later prover's revoke, can survive on an account that is now someone else's.
- **Fix.** Claim by compare-and-set (`updateMany where { id, emailVerifiedAt: null, phoneVerifiedAt: null }`); a loser re-reads and takes the "proven by someone else" branch; revoke the sessions in the claim's transaction and issue the winner's after it.
- **Test.** Two OTP verifications of one unproven account, by email and by phone, at once on real MySQL: exactly one claims it, the other is detached (its own new account), and no session of the loser can read the account.

### A-213

**An import can be committed twice at once, and its outcome is whichever run ends last.**
P2 · catalogue import (S1) · LIVE · CONFIRMED (reasoned) · Phase 8 (found by the Phases 4–5 Part B sweep, class 1)

- **Evidence.** `backend/src/modules/catalog-admin/import-export/import.service.ts:1268-1305` (`commit`): the job is read (VALIDATED, COMPLETED, or IMPORTING on a resume) and set IMPORTING with a plain update (`:1300`); the outcome is a plain update too (`:1242`). Two entries run it: the synchronous route (`backend/src/controllers/catalogAdmin.controller.ts:1091`, an optional `Idempotency-Key`) and the queued `catalog.import.commit` job (`backend/src/modules/jobs/adminJobKinds.ts:126`).
- **Impact.** A commit through the route beside one through the job form (or a double click without a key) runs every row twice at once: unique-key races fail rows in one run, and the job ends COMPLETED or FAILED by whichever run finished last, losing the other's errors. Stock is set absolutely, so no stock doubles.
- **Fix.** Claim the commit by compare-and-set (VALIDATED or COMPLETED → IMPORTING; IMPORTING only for the runner's resume) and answer 409 `IMPORT_IN_PROGRESS` to the loser; write the outcome predicated on IMPORTING.
- **Test.** The route and the job's commit of one validated import at once: one runs, the other answers 409, the job's errors are the one run's.

### A-214

**An Idempotency-Key whose request died stays "in progress" for a day.**
P2 · API (S2) · LIVE · CONFIRMED (reasoned) · Phase 7 (with A-162) (found by the Phases 4–5 Part B sweep, class 3)

- **Evidence.** `backend/src/middleware/idempotency.ts:218-232`: the key's outcome is written on the response's `finish`, after the handler's commit, and a failure is only logged (`void settled.catch`); a process that dies mid-request writes nothing. A retry with the key then waits 2 s and answers 409 `IDEMPOTENCY_IN_PROGRESS` "An identical request is still being processed" (`:160-187`) until `expiresAt`, `IDEMPOTENCY_TTL_HOURS` (24) later. Part B made the key required on parcel drafts (A-042), and file 07 wants it on every POST that moves money or stock.
- **Impact.** A staff retry of a click whose answer was lost is refused for a day with words that are false (nothing is running), and the outcome it should replay is never given.
- **Fix.** A lease on the key (the request deadline plus a margin): past it, IN_PROGRESS answers 409 `IDEMPOTENCY_OUTCOME_UNKNOWN` with staff words ("We could not confirm whether this went through. Check the record before trying again."), never a re-run; where the business write is one transaction, settle the key inside it.
- **Test.** A key left IN_PROGRESS past the lease: the retry answers the new code at once (today 409 IN_PROGRESS for 24 h).

### A-215

**Search analytics' "last N days" starts N × 24 hours ago, so its first IST day is partial.**
P2 · admin reports (S4) · LIVE · CONFIRMED · Phase 8 (found by the Phases 4–5 Part B sweep, class 4; A-193's class)

- **Evidence.** `backend/src/modules/storefront/searchAnalytics.service.ts:78` `since = Date.now() - days * 24 h`; the trend is then grouped by IST day (`istDateString`).
- **Impact.** The trend's first day counts only the searches after the current time of day, and the totals cover a window that matches no calendar day the admin reads.
- **Fix.** Start at 00:00 IST of the (N − 1)th day before today, through `shared/src/time.ts` and the clock; the end exclusive.
- **Test.** At a pinned 18:00 IST with `days = 7`: the window starts at 00:00 IST six days earlier and every trend day is whole.

### A-216

**A notification template is saved without a version: the last save wins.**
P2 · notifications (S3; A-170's sibling) · LIVE · CONFIRMED · Phase 5 (F4, with A-170) (found by the Phases 4–5 Part B sweep, class 2)

- **Evidence.** `backend/src/modules/notifications/notificationAdmin.service.ts:80-95` and `backend/src/repositories/document.repository.ts:115-128` upsert the template by `(event, channel)` and bump `version` without comparing it; the shared input (`NotificationTemplateInput`) carries none. The audit row is written after the write (`:87`).
- **Impact.** Two staff editing one email overwrite each other silently.
- **Fix.** As A-170: an optional `version` (then required once the admin sends it); 409 `STALE_RESOURCE` `{expected, actual}`.
- **Test.** Two saves from one version: one 200, one 409.

### A-217

**Placing an order on a checkout that ended answers "still being placed".**
P2 · checkout (S5) · LIVE · CONFIRMED · Phase 8 (found by the Phases 4–5 Part B sweep, beside class 1)

- **Evidence.** `backend/src/modules/orders/checkout.service.ts:499-552`: `claimForPlacement` takes only an ACTIVE session or a dead claim; an ABANDONED or EXPIRED session falls to `awaitPlacement`, which tries again and answers 409 `CHECKOUT_PLACEMENT_IN_PROGRESS` "Your order is still being placed. Check your orders in a moment before trying again."
- **Impact.** A shopper whose checkout ended is told an order is being placed when none is, and may wait for one.
- **Fix.** Answer 409 `CHECKOUT_SESSION_CLOSED` ("This checkout has ended. Start again from your cart.") for an ended session without an order.
- **Test.** Place on an EXPIRED session: 409 `CHECKOUT_SESSION_CLOSED`, no order.

### A-218

**A new shipping zone saved with the default priority takes over every pincode no row or range covers.**
P1 · shipping, money · LIVE · CONFIRMED · Phase 4 (found by the Phases 4–5 helper for the admin's pass 5 asks, 07C; closed in Part B)

- **Evidence.** `backend/src/modules/pricing/shipping.service.ts:83-87` picked the default zone with `orderBy: { priority: 'desc' }` and no tie-break; a new zone's priority defaults to 100 (`shared/src/schemas/pricing.ts:409`, `ShippingZone.priority @default(100)`), the seeded REST_OF_INDIA's (`backend/prisma/seed/17-shipping.ts:14`). After `POST /api/v1/admin/pricing/shipping-zones` with priority 100, `GET /api/v1/shipping/serviceability/999999` answered the new zone.
- **Impact.** Every pincode with no row and no range of its own was quoted, promised and served by the new zone the moment it was created: its rates (the shipping a shopper pays), its ETA and its serviceability, with nobody choosing it.
- **Fix.** Of equal priorities the oldest zone answers (`createdAt asc`, then `id`); a zone becomes the default only with a higher priority.
- **Test.** `pricing-api.test.ts` "keeps the default zone when a new active zone takes the same priority (zone-fallback)".

### A-219

**A refund by hand could take a unit an open return holds.**
P2 · refunds, returns (S3) · LIVE · CONFIRMED · Phase 5 (Part C) (found by the Phases 4–5 helper fixing the C1 – C3 review, its S-1; closed in Part C)

- **Evidence.** `backend/src/modules/payments/refund/refund.service.ts` `request` (the staff path) and `preview` counted only refunds (`withOpenClaims`); `backend/src/modules/fulfilment/returnStateMachine.ts` `returnableUnits` kept a return off units another refund paid back, but nothing kept a refund by hand off units an open return held.
- **Impact.** Staff refunding by hand a unit an open return held (all three chairs while a return held one) left that return's completion failing 422 "Only 0 unit(s) of {sku} can still be refunded", stuck in COMPLETING with the goods back; a refund by hand of another unit of the line took the line's top share and re-priced the return's refund.
- **Fix.** The raise and its preview refuse a held unit with 409 `REFUND_UNITS_IN_RETURN`, staff words naming the return and `details` (`returnHoldings`, one pure function the return and refund services share); the admin order offers no `REFUND` while every unit left is held. Held units are not counted as gone: a refund by hand fixes its money when it is raised, a return is re-priced at completion.
- **Test.** `returns.test.ts` "refuses the units a return holds by naming it, and refunds the rest as the order stands" and "offers no refund by hand while every unit left is in an open return".

### A-220

**The shopper's return route accepts store credit, which nothing gives.**
P2 · returns · LATENT (`FEATURE_CUSTOMER_RETURNS`) · CONFIRMED (reasoned) · Phase 5 (Part C) (found by the Phases 4–5 helper fixing the C1 – C3 review, its S-2)

- **Evidence.** `shared/src/schemas/fulfilment.ts` `returnCreateSchema.resolution` is `z.enum(RETURN_RESOLUTIONS)`, while the staff schema (`adminReturnCreateSchema`) excludes STORE_CREDIT and lead decision D2 (Phases 4–5) says no store credit; `backend/src/modules/fulfilment/return.service.ts` completes anything but REFUND without a refund, and nothing issues credit.
- **Impact.** Only with `FEATURE_CUSTOMER_RETURNS` on: a shopper's STORE_CREDIT return completes with nothing given back.
- **Fix.** Exclude STORE_CREDIT as the staff schema does (422 `VALIDATION_ERROR` on `resolution`).
- **Test.** The shopper's POST with STORE_CREDIT answers 422 naming `resolution`.

### A-221

**An exchange records no replacement, and its units stay refundable by hand.**
P2 · returns, refunds · LIVE · CONFIRMED · Phase 8 (LEAD INPUT: what an exchange records) (found by the Phases 4–5 C1 – C3 helpers: c123's F4 and the S-1 sibling)

- **Evidence.** `backend/src/modules/fulfilment/return.service.ts`: completion raises no refund for EXCHANGE (or NONE), and nothing sends or records a replacement; staff place one by hand as a new order. A completed return holds nothing for refunds (`returnHoldings` counts open returns only), and the refund calculator does not know that a completed exchange's units came back and were replaced, so a refund by hand can still take them.
- **Impact.** Nothing on the order says which order replaced an exchanged unit, and a refund by hand of a unit already replaced pays for it twice (the goods and the money). The storefront cannot say "We will call you about your replacement" with anything behind it.
- **Fix.** LEAD INPUT first: either an exchange records its replacement order (a nullable `replacementOrderId` on the return, set by staff) and its units count as gone for refunds, or EXCHANGE leaves the staff resolutions until a replacement path exists. A completed NONE return's units stay refundable by hand (staff may still decide to pay).
- **Test.** A completed EXCHANGE return of 1 of 2 units: a refund by hand of 2 answers 409 naming the return; of 1, 201.

### A-222

**A document stored with neither its PDF nor its frozen data would stay "being prepared" forever.**
P2 · documents · LATENT (no such writer today) · CONFIRMED (reasoned) · Phase 10 (with the courier's shipping labels) (found by the Phases 4–5 C4 helper)

- **Evidence.** Since A-079, `OrderDocument.checksum` is nullable (NULL until the PDF is stored after the issue's commit) and `documentRepository.create` accepts a row without `checksum` and without `dataJson`; `invoiceService.ensureStored` throws "has nothing to render" for such a row, so its download answers 503 `DOCUMENT_NOT_READY` on every try.
- **Impact.** None today: tax invoices and credit notes always carry their frozen data, and nothing else creates documents. A future writer (a shipping label, Phase 10) that stores neither would leave a document no one can ever download.
- **Fix.** Every document writer stores its bytes and checksum at creation, or its frozen data; `create` refuses a row with neither.
- **Test.** A label created through its writer downloads 200; `create` with neither throws.

### A-223

**A password change or reset ends the other sessions only after its write commits.**
P2 · authentication (S2) · LIVE · CONFIRMED (reasoned) · Phase 5 (Part D) (found by the Phases 4–5 helper for A-212 and BC-76)

- **Evidence.** `backend/src/modules/auth/customer-auth.service.ts` `changePassword` and `resetPassword`, `backend/src/modules/auth/admin-auth.service.ts` `changePassword` and the reset and invite acceptance: the password write commits, then `signInThrottleService.forgetAccount` and `tokenService.revokeAllForPrincipal` run as separate statements.
- **Impact.** A crash or a failed statement between them leaves every other device signed in after a password change or a reset (the sessions a reset exists to end), while the client is told nothing succeeded or, on a later failure, an error.
- **Fix.** Revoke in the password write's transaction (as `customerRepository.claimUnproven` does for A-212), or enqueue the revocation as an outbox row in it.
- **Test.** Make `revokeAllForPrincipal` throw once after a reset: the other device's refresh still answers 401.

### A-224

**Asking for a reset link twice at once can leave two live links.**
P2 · authentication (S3) · LIVE · CONFIRMED (reasoned) · Phase 8 (found by the Phases 4–5 helper for A-212 and BC-76)

- **Evidence.** `forgotPassword` in both realms (`backend/src/modules/auth/customer-auth.service.ts`, `backend/src/modules/auth/admin-auth.service.ts`) invalidates the account's open links, then creates a new one, as two statements with no lock: two requests at once each invalidate, then each create.
- **Impact.** Two valid links reach the same inbox; "only the latest link works" holds only for requests made one after the other. Each link is single-use since A-212's class fix, and both go to the account's own address.
- **Fix.** Invalidate and create in one transaction under the account's row lock, or create first and invalidate every other open link by id.
- **Test.** Two forgot-password requests for one account at once: one open link remains.

### A-225

**A sign-in by a proven identifier activates the account from a stale reading.**
P2 · authentication (S1) · LIVE (legacy rows only) · CONFIRMED (reasoned) · Phase 8 (found by the Phases 4–5 helper for A-212 and BC-76)

- **Evidence.** `backend/src/modules/auth/customer-auth.service.ts`, the "proven before" branch of `settleProof`: an account read as PENDING_VERIFICATION is written `status: 'ACTIVE'` with a plain update.
- **Impact.** A staff block that lands between the read and the write is undone. Nothing writes PENDING_VERIFICATION for customers today, so only rows from before that change can reach it.
- **Fix.** Predicate the write on `status = 'PENDING_VERIFICATION'` (a compare-and-set); a miss re-reads.
- **Test.** Block a PENDING_VERIFICATION account between the proof's read and its write: it stays BLOCKED.

### A-226

**A storefront cookie domain that covers the admin's host sends the shopper's session there.**
P2 · security (S6) · LIVE (a configuration) · CONFIRMED (reasoned) · Phase 7 (found by the Phases 4–5 D2 helper, A-021's class)

- **Evidence.** `backend/src/config/env.ts`: boot refuses an `ADMIN_COOKIE_DOMAIN` that covers a storefront origin (A-021), but nothing refuses the reverse, a `COOKIE_DOMAIN` (the shopper's `cw_cus_*` and cart cookies) set to a parent domain such as `.clearwood.example`, which also covers `admin.clearwood.example`. Locally, cookies ignore ports, so the admin (:3000) and the storefront (:3001) already share them, and the storefront's `/api/:path*` rewrite forwards `/api/v1/admin` too.
- **Impact.** The shopper's session cookies reach the admin host on every request. The admin realm never accepts them (other secrets, audiences and names), so nothing is granted; the exposure is the cookie itself, to whatever the admin host logs or runs. An apex-and-www storefront may need a parent domain, which is why it was not refused outright.
- **Fix.** `check:production` refuses a `COOKIE_DOMAIN` that covers `ADMIN_ORIGIN`'s host (the mirror of the admin rule); the deploy runbook keeps the admin on its own host and has the storefront's nginx answer 404 for `/api/v1/admin`.
- **Test.** `check:production` with `COOKIE_DOMAIN=.clearwood.example` and `ADMIN_ORIGIN=https://admin.clearwood.example` names `COOKIE_DOMAIN`.

### A-227

**The admin's customer name search reads the whole Customer table, twice.**
P2 · admin search, performance · LIVE · CONFIRMED · Phase 6 (found by the Phases 4–5 D5/D6 helper)

- **Evidence.** `backend/src/repositories/adminCustomer.repository.ts` `customerSearch`: a `q` that is neither an email nor a phone becomes `name LIKE '%q%' OR email LIKE 'q%'` (BC-61). A leading wildcard can use no index and the OR keeps the email range from helping, so the page query and the `count` beside it each read every row (EXPLAIN `type: ALL`). The enquiry list's `q` (`backend/src/repositories/enquiry.repository.ts` `list`, `contains` on name, email, phone and company) scans `Enquiry` the same way.
- **Impact.** Every name search costs two full reads of `Customer`: milliseconds today; at about 250,000 customers (a table near 75 MB) roughly 0.2 – 0.5 s each even from the buffer pool, each concurrent search holding a core, while staff search as they type.
- **Fix.** A search document for customers: a `CustomerSearchToken` table (`customerId`, `token` VARCHAR(32), index (`token`, `customerId`)) holding each name's lower-case word prefixes (or trigrams, for a true infix), written in the transaction that writes the name (register, profile update, the one-time-code sign-up) and deleted at closure; the name branch becomes a token match joined back to `Customer`; or the SEARCH driver's documents. FULLTEXT ngram is out (D4). Cap or estimate `meta.total` for very broad terms.
- **Test.** With 100,000 customers and `ANALYZE TABLE`, EXPLAIN of the name search uses the token index (never `ALL`) for the rows and the count; a middle part of a name still finds the customer (the BC-61 test).

### A-228

**A customer in two active groups of equal priority is priced by whichever group MySQL reads first.**
P2 · pricing (A-218's class) · LIVE · CONFIRMED (reasoned) · Phase 5 (Part F) (found by the Phases 4–5 D5/D6 helper)

- **Evidence.** `backend/src/modules/pricing/pricingContext.loader.ts` `resolveCustomerGroup`: `orderBy: { group: { priority: 'desc' } }` with no tie-break.
- **Impact.** Two quotes of one cart for that customer can carry different group prices and discounts: what the cart shows, the checkout charges and the invoice prints may come from different groups.
- **Fix.** Order ties by the oldest group, then its id, as `55c5aa2` did for shipping zones (A-218).
- **Test.** A customer in two active groups of priority 100: every quote prices them under the older group.

### A-229

**Adding members to a customer group is a read-then-write per id, and takes ids no account has.**
P2 · admin pricing (S3) · LIVE · CONFIRMED (reasoned) · Phase 8 (found by the Phases 4–5 D5/D6 helper)

- **Evidence.** `backend/src/modules/pricing/pricingAdmin.service.ts` `addMembers`: `findUnique`, then `create`, per id, outside a transaction; any string `idSchema` accepts becomes a member.
- **Impact.** Two adds of one member at once make one request 409 `DUPLICATE_RESOURCE` after it already added the ids before it (a partial batch); a mistyped id becomes a member that the members list can only show as "No customer has this id".
- **Fix.** One `createMany({ skipDuplicates: true })` in a transaction, answering the count added; 422 `CUSTOMER_UNKNOWN` with `details.customerIds` for ids no account has.
- **Test.** Two adds of overlapping ids at once: both 200, each member once; an unknown id: 422 naming it, nothing added.

### A-230

**A status the system changes is not in the customer's status history.**
P2 · admin customers (S1) · LIVE · CONFIRMED · Phase 8 (found by the Phases 4–5 D5/D6 helper)

- **Evidence.** `backend/src/modules/auth/customer-auth.service.ts`: the activation of a PENDING_VERIFICATION account in `settleProof` and the email confirmation's `status: 'ACTIVE'` (A-063) write no audit row naming the status, so `GET /api/v1/admin/customers/{id}/status-history` (BC-45) lists staff blocks and unblocks and the closure only.
- **Impact.** Staff reading the history cannot see when, or why, an account became active.
- **Fix.** Write the status-change audit row in the transaction of every status write, the system's included (with A-225's compare-and-set).
- **Test.** Activate a PENDING_VERIFICATION account by a code: the history lists it, `actorType` CUSTOMER.

### A-231

**Personal data written into audit rows survives the account's closure.**
P2 · privacy (BC-29's class) · LIVE · CONFIRMED · Phase 7 (LEAD INPUT: what an audit row may record) (found by the Phases 4–5 D5/D6 helper)

- **Evidence.** `backend/src/modules/auth/customer-auth.service.ts` `updateProfile` writes the old and new name, email and phone into the audit row's `changes`; LOGIN and CREATE rows carry `actorEmail`; `backend/src/controllers/enquiry.controller.ts` records `adminNote` diffs. `AuditLog` is kept 8 years (statutory) and closure does not touch it.
- **Impact.** A closed account's name, email and phone stay readable in the audit log for years, after the person asked for erasure.
- **Fix.** Decide what an audit row may hold (lead input); then record ids and the names of the fields changed, never personal values, in new rows, and keep the statutory ones as they are.
- **Test.** A profile change, then closure: no audit row of that account holds the name, email or phone.

### A-232

**Closing an account leaves its customer-group memberships and the staff's block reason.**
P2 · privacy (BC-29's class) · LIVE · CONFIRMED · Phase 5 (Part D) (found by the Phases 4–5 D5/D6 helper)

- **Evidence.** `backend/src/repositories/customer.repository.ts` `closeAccount` clears the person's details but not `CustomerGroupMember` rows or `Customer.statusReason` (free text staff typed when blocking).
- **Impact.** A closed account stays in its groups (`GET /api/v1/admin/customers/{id}/groups` lists them) and keeps text about the person that staff wrote.
- **Fix.** Delete the memberships and clear `statusReason` in the closure's transaction (the reason stays in its audit row).
- **Test.** Close an account in a group and blocked once with a reason: no membership left, `statusReason` null.

---

## 8. Closure log

An id is closed by the commit that carries a test which fails without the fix (see **Ownership** at
the top). Each failing-first run and its after-fix run are kept with the phase report.

### Phase 1 — the LIVE P0s, A-016 and A-017 (2026-12-05)

| Id    | Closed by | Test that failed without the fix                                                                                                                                                                | Notes                                                                                                                                                                       |
| ----- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A-009 | `5a5c161` | `documents.test.ts`: `GET /media/documents/{orderId}/{number}.pdf` answers 404 in every spelling (was 200 `application/pdf`)                                                                    | Documents live under the private root; existing files move with `npm run documents:privatise` (dry run by default, `-- --apply` to move)                                    |
| A-008 | `da86f44` | `seed-idempotency.test.ts`: edited settings, split rules, shipping zones, rates, pincodes, providers and the pickup location survive a re-seed                                                  | Also makes split accounts and shipping providers create-only, part of A-121 (the rest of A-121 stays in Phase 5)                                                            |
| A-003 | `90c07a5` | `orders-api.test.ts`: 8 parallel places of one session create one order; `admin-inventory-import.test.ts`: 5 keyed twins write one ledger row                                                   | A replay now carries the real provider and `providerOrderId`, the replay half of A-080 (the failed-session half stays in Phase 3)                                           |
| A-001 | `39502bc` | `auth-customer.test.ts`: 5 cases (claim on first proof, split account, contact change needs a code, register needs a password, `CONTACT_CHANGE` cannot sign in)                                 | A-063 (the email-verification token is not bound to the address) stays open, Phase 7                                                                                        |
| A-160 | `ebb04d8` | `pricing-fixture.test.ts` under `PRICING_ENGINE_VERSION` 1 and 2                                                                                                                                | Found during Phase 1; the fixture was re-recorded only after proving byte equality under version 1                                                                          |
| A-002 | `4d447e9` | `auth-customer.test.ts`: 25 parallel wrong guesses spend at most the cap; the right code twice at once signs in once                                                                            | In production with `OTP_DRIVER=log` the OTP routes answer 404 `CAPABILITY_OFF`                                                                                              |
| A-006 | `c57e4f2` | `cart-api.test.ts`: an option id the variant does not carry is 422; an older line's foreign id is neither priced nor ordered                                                                    |                                                                                                                                                                             |
| A-004 | `3b6c0f5` | `orders-api.test.ts`: a coupon below its minimum, switched off or expired is not priced and takes no slot                                                                                       |                                                                                                                                                                             |
| A-005 | `52eee4e` | `pricing-api.test.ts` (parallel releases, confirm racing release, parallel reserves by one customer), `orders-api.test.ts` (returning customer, returning guest), `catalog-correctness.test.ts` | Migration `20261205090000_order_guest_contact_index`. A guest's contact is unverified (A-026): for guests this stops casual reuse; the guarantee is for signed-in customers |
| A-010 | `5b2b8de` | `orders-api.test.ts`: a rival checkout cannot reserve the last piece while its order is confirmed; a failed consume is reported and swept                                                       |                                                                                                                                                                             |
| A-007 | `a523ede` | `fulfilment-api.test.ts`: cancel and re-draft keeps the COD on one live parcel (was 0); two drafts at once collect once (was twice)                                                             | The order lock is now first in every transaction that touches an order's parcels; A-042 (recompute the remaining quantity under it) stays in Phase 4                        |
| A-017 | `5d43088` | `refund-execution.test.ts` (second claim, parallel requests, failed retry), `returns.test.ts` (triple "Complete", resumed completion)                                                           | New return status `COMPLETING` in `shared`                                                                                                                                  |
| A-016 | `c5550f2` | `orders-api.test.ts`: capture after a cancel, late capture after an abandon with a coupon, capture racing an abandon                                                                            | A-014 (Phase 3) stays open: a failed first attempt still fails the order, but its successful retry is now refunded in full instead of kept                                  |
| A-161 | `2d4952d` | full-suite coverage runs failed in `catalog-hardening.test.ts` › the catalog clock: the collection window, then the new-arrival window; all five clock tests pass with 6 s margins              | Found by the Phase 1 coverage gate; test-only: `d267ad5` widened the collection window, `2d4952d` the other four tests                                                      |

### Phase 2 — storefront gaps (02B) and contract hygiene (2026-12-06)

The design every item follows is `docs/SYSTEM_DESIGN.md` (`09734a0`); each contract change is a row in
`docs/CONTRACT_CHANGES.md`; each BC and AG id is in `docs/BC_REGISTER.md`.

| Id            | Closed by                       | Test that failed without the fix                                                                                                                                                                                                                         | Notes                                                                                                                                                                                                      |
| ------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A-104         | `24e83fa`, `5a78af0`, `f7cb1a9` | `catalog.test.ts`: the MAIN menu's category items link where the sitemap lists them (was `/c/sofas`); `storefront-media-contract.test.ts`: tree, detail and landing tiles carry MEDIUM and LARGE (4 failures); `category-listing-count.test.ts` (5 of 6) | BC-4, BC-11, BC-12. Migration `20261206090000_category_listing_count`. `2dd02ae` (test-only, found by the full suite): the BC-11 statement count now waits for listener work an earlier write left running |
| A-103         | `0904305`                       | `sitemap-live.test.ts` (7 of 13): hidden, scheduled and inactive-parent entries were listed; a page past the last was 200 and cached                                                                                                                     | BC-6. Also fixed: `/sitemap-products-0.xml` answered 500 (a negative offset), found on the way                                                                                                             |
| A-102         | `10c3e77`                       | `http-cache-headers.test.ts` (12 of 22): every signed-in read was `public`; no `Vary` when the device came from the User-Agent                                                                                                                           | BC-7                                                                                                                                                                                                       |
| A-058         | `bf6e12c`                       | `rate-limit-bc5.test.ts` (6 of 13): no trusted-render skip, no per-shopper keys                                                                                                                                                                          | BC-5. Production: `INTERNAL_SSR_TOKEN` equals the storefront's `CLEARWOOD_INTERNAL_TOKEN`; nginx strips `X-CW-Internal`                                                                                    |
| A-019         | `c3e6775`                       | `rate-limit-credentials.test.ts`: 36 of 37                                                                                                                                                                                                               | Strict credential bodies (a tightening, logged); change-password failures count toward the lock                                                                                                            |
| BC-8          | `97a75cd`                       | `cms-hydration.test.ts`, `http-cache-headers.test.ts`: 8 cases (`device=ALL` was a 422; the announcement ignored the device)                                                                                                                             | No AUDIT id                                                                                                                                                                                                |
| A-039         | `3fab82c`                       | `orders-api.test.ts`: four cancellation tests (a cancelled order's sold units come back once, in the cancel's transaction)                                                                                                                               | BC-9 and AG-2. Supersedes `db3b51f` (unpushed, `work/phase1-2`); A-030 (`075a02c`, same branch) stays open, Phase 5                                                                                        |
| A-176         | `8ad5b33`                       | `redis-integration.test.ts` on a real Redis: the epoch had no TTL, the ABA case wrote a stale value, the preflight passed `allkeys-lru`                                                                                                                  | Found by the Phase 2 system design. Production Redis: `maxmemory 768mb`, `noeviction`                                                                                                                      |
| A-153         | `ff8e180`                       | `storefront-api.test.ts`: a path no slug can match was 422                                                                                                                                                                                               | A loosening: now 200 `NOT_FOUND` with no statement run                                                                                                                                                     |
| A-147         | `6cb0fc9`                       | `api.test.ts` read the return window as `"7"`; `settings-contract-migration.test.ts` had no migration                                                                                                                                                    | Migration `20261206100000_public_settings_contract` (data only)                                                                                                                                            |
| A-059         | `a6fd326`                       | `catalog-hardening.test.ts`: after PUT A, B, C, D the collection listed A, B, C, D (C, A, B, D expected)                                                                                                                                                 | New `GET …/collections/{id}/products` in position order                                                                                                                                                    |
| A-155         | `585c22d`                       | `api.test.ts`: the documented-path list, the exact debt count and the public-route guard (3 of 10)                                                                                                                                                       | The ratchet is closed: the debt is pinned at 139 (all admin routes but two infrastructure routes); the burn-down to 0 stays in Phase 8                                                                     |
| A-157         | `95ee2bc`                       | `contract-registers.test.ts`: 5 of 6                                                                                                                                                                                                                     | The register and the living handoffs; the clients' re-pins and the handoff's final form stay in Phase 8                                                                                                    |
| BC-19 – BC-25 | `b043fa4`                       | each fix reverted (or broken) on today's code turns its test red; the new BC-24 case covers every guarded cart write                                                                                                                                     | Tests only; nothing was red on today's code                                                                                                                                                                |
| A-159 (gate)  | `e191d58`                       | the Phase 2 coverage run: nine touched files below 85 % of lines (`cms.controller` 37 %, `content.controller` 45 %, `env` 72 %, ...)                                                                                                                     | Test-only: the admin CMS, content and catalog walks and the boot-time env check; every touched file is now 86 % or more                                                                                    |
| A-139 (part)  | `9e04400`                       | the same coverage run: what stayed uncovered in `collection.repository`, `cmsCache.service` and `adminUser.repository` had no caller                                                                                                                     | The helpers nothing calls are removed; the rest of A-139 stays in Phase 8                                                                                                                                  |

**Part C** - the storefront's checkout and account asks and the admin's customers (all additive but
BC-31, the phase's one tightening):

| Id                  | Closed by | Test that failed without the fix                                                                                                                     | Notes                                                                                                                                  |
| ------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| BC-30               | `bc5b092` | `checkout-session.test.ts`: `orderNumber` null before place and the number after; the backfill (no field before)                                     | Migration `20261206110000_checkout_session_order_number`                                                                               |
| BC-36               | `795eb82` | `checkout-session.test.ts`: the note from init, PATCH and place, on the session and the order                                                        |                                                                                                                                        |
| BC-37               | `7cc19f1` | `checkout-session.test.ts`, `checkout-method-codes.test.ts`: `unavailableCode` null, LIMIT, PINCODE, DISABLED, ONLINE_UNAVAILABLE (3 failed)         | Also `contract-registers.test.ts` now asserts six cells per CONTRACT_CHANGES row                                                       |
| BC-31, A-026 (part) | `0f61136` | `checkout-session.test.ts`: a guest init with no contact was 201; now 422 `CONTACT_REQUIRED`                                                         | The one tightening of Phase 2; A-026's remainder (verification and caps for guest COD) stays in Phase 3                                |
| BC-33               | `8e8f0db` | `checkout-session.test.ts`: init validates against the new address's pincode; PATCH to an undelivered pincode is 422 `NOT_SERVICEABLE` (both failed) | Init's statement budget unchanged                                                                                                      |
| BC-32               | `550a715` | `rate-limit-credentials.test.ts`: the AWB route carried no `shipment-track` limiter                                                                  | `AUTH_RATE_LIMIT_MAX` per window per client, the Redis store in production                                                             |
| BC-34               | `29227b1` | `tsc`: with the old shared types the producers and the new contract tests do not compile (8 errors)                                                  | Types follow the responses; no response changed                                                                                        |
| BC-35, BC-38        | `2fb2c74` | `cms-seo-navigation.test.ts`: setting `checkout.assisted_enquiry_form` and `shipping.typical_eta_days` was 422                                       | Present in `/settings/public` only while set; the assisted form counts as an offering surface for `POST /enquiries`                    |
| BC-26               | `1270f13` | `auth-account.test.ts`: the sign-in answers had no `mergeReport` (2 cases)                                                                           | Shared `CustomerSignInResponse`                                                                                                        |
| BC-27               | `ffd202b` | `auth-account.test.ts`: list, revoke one, revoke the others (3 cases; the routes did not exist)                                                      | Ended sessions keep their access token until expiry (A-061, Phase 7); A-178 recorded for the admin's list                              |
| BC-28               | `41903e2` | `dev-outbox.test.ts` (3), `env-validation.test.ts`: no outbox, production accepted the flag                                                          | New env key `DEV_OUTBOX_ENABLED`; never mounted in production; `check:production` fails while it is on                                 |
| BC-29               | `657f09d` | `auth-account.test.ts`: closing with a password and with a code (the route did not exist); a failed audit insert rolls the closure back              | LEAD DECISION (PROJECT_CONTEXT §52): anonymise, never hard-delete orders. A-179 recorded                                               |
| AG-1 (the API)      | `fc5f5e2` | `admin-customers.test.ts`: search, view, block and unblock (3 cases; the routes did not exist); the EXPLAIN case pins the migration's indexes        | Migration `20261206120000_customer_admin_directory`; EXPLAIN in DB_MIGRATION_PLAN §4k. The admin builds the screen in its final prompt |

### Phase 3 — Razorpay behind its flag, the money ledger and the worker (2026-12-07)

The lead's decisions D1 – D6 are recorded where they apply; the payment sequences and the worker's
jobs are in `docs/SYSTEM_DESIGN.md` §1 and §3. Razorpay stays off (`RAZORPAY_ENABLED=false`, D4).
Each failing-first run is a log kept with the phase report; the count is of the tests that failed.

**Step 0 and Part A** - the latent P0s:

| Id           | Closed by            | Test that failed without the fix                                                                                                                        | Notes                                                                                                                    |
| ------------ | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| A-030        | `7f772f7`            | `orders-api.test.ts`: 5 (the status route ended orders, CANCELLED, EXPIRED, PAYMENT_FAILED, REFUNDED, PARTIALLY_REFUNDED, with no money or stock moved) | Carried from `075a02c` (D5); 422 `STATUS_REQUIRES_ACTION` with the admin's words (ADM-08)                                |
| A1 (M7)      | `87c9799`            | `razorpay-contract.test.ts`: 5 (the mock lacked 25 documented keys)                                                                                     | 31 recorded fixtures, each citing its Appendix I source; the fake Razorpay is tests-only and no test reaches the network |
| A-011        | `ca65d7c`            | `razorpay-driver.test.ts`: 12 (a lost answer, a 5xx, a reset after connect and a slow answer were sent again; no `X-Refund-Idempotency`)                | Only pre-connect errors are retried; the invented `X-Razorpay-Idempotency` is gone; a 409 in progress is UNKNOWN         |
| A-012        | `48ab786`            | `razorpay-driver.test.ts`, `razorpay-flows.test.ts`: 2 (two captures in one second were one event; two redeliveries in one millisecond collided)        | `x-razorpay-event-id`, else the raw body's sha256                                                                        |
| A-013        | `3972547`, `1d5f597` | `razorpay-flows.test.ts`: 2 (a pending refund was booked; one failed after booking stayed booked)                                                       | Booked only at PROCESSED; a later failure is un-booked by a predicated update and raises REFUND_FAILED                   |
| A-014        | `58ec7be`            | `razorpay-flows.test.ts`: 2 (a failed first attempt failed the order)                                                                                   | Migration `20261206140000_payment_attempts`                                                                              |
| A-015        | `32113a9`            | `razorpay-flows.test.ts`: 7, then 1 (orders expired without asking Razorpay; no capture policy; a waiting order starved the batch)                      | Migration `20261206150000_order_payment_check`; the capture window is a payment setting                                  |
| A-018, A-163 | `239c49a`            | `razorpay-flows.test.ts`: 8 (legs and reversals settled by guess or sent again; reservations leaked; a leg a refund took back still sent)               | Migration `20261206160000_transfer_intents`; new `POST /admin/reversals/{id}/retry`                                      |

**Part B** - confirmation, webhooks, reconciliation and the worker:

| Id                   | Closed by            | Test that failed without the fix                                                                                                                                                    | Notes                                                                                                                                                                                                                                                        |
| -------------------- | -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A-032                | `b644eb8`            | `razorpay-flows.test.ts`: 1 (the interleaving test: a late authorisation moved a captured payment back)                                                                             |                                                                                                                                                                                                                                                              |
| A-034                | `3b9441e`            | `razorpay-flows.test.ts`: 2 (two overlapping verifications asked Razorpay twice and doubled `refundedPaise`)                                                                        |                                                                                                                                                                                                                                                              |
| A-028 (part)         | `1295ce7`            | `job-runner.test.ts`: 1 (the admin's reconcile ran beside a held lease)                                                                                                             | `clearwood-worker` (PM2 fork ×1, pool 4) and its leased jobs; migration `20261206170000_job_runner`; new env `DATABASE_CONNECTION_LIMIT`, `JOBS_IN_PROCESS` (production refuses it). Remainder: tracking polls (Phase 4), cart clean-up and purges (Phase 5) |
| A-033                | `b4bf1a1`            | `razorpay-flows.test.ts`, `payments-webhooks.test.ts`: 8 (a 6 s transfer held the answer; a dead processor's event stayed PROCESSING; no re-drive; a late delivery was discarded)   | Migration `20261206180000_webhook_redrive`; new env `WEBHOOK_ACK_DEADLINE_MS`; the worst-case delay is in SYSTEM_DESIGN §1                                                                                                                                   |
| A-029                | `aab8dd1`, `7a295bc` | `razorpay-flows.test.ts`: 3 (a confirmation left half done; a crash left a captured order waiting; transfers and the email ran in the request)                                      | Migration `20261206190000_order_follow_up`; `7a295bc` runs the follow-ups of seeded paid orders                                                                                                                                                              |
| A-031                | `d363c78`            | `razorpay-flows.test.ts`: 5 (verify confirmed authorised, unreadable and failed payments)                                                                                           | `VerifyPaymentResultDto.outcome` and `refundPaise` (additive)                                                                                                                                                                                                |
| A-040, BC-40 – BC-42 | `2eda63d`            | `razorpay-flows.test.ts`: 4 (no check for A-040's end states; a capture on a closed order never found; one failing step stopped the run; the queue had no kinds or order ids)       | Shared `PaymentAttentionDto`; `LedgerCheckDto.unit`                                                                                                                                                                                                          |
| BC-43                | `66d7056`            | `auth-account.test.ts`: 1 (no `hasPassword`)                                                                                                                                        | The storefront's D75 called it "BC-40"                                                                                                                                                                                                                       |
| A-027, A-083         | `7801db1`            | `checkout-session.test.ts`: 3 (a failed write left an order, holds or a coupon slot); `placement-concurrency.test.ts`: 16 placements against `connection_limit=8` timed out at 30 s | Placement is one transaction on one connection; a stale DRAFT joins the sweep                                                                                                                                                                                |

**Part C** - settings, cash on delivery, tax documents, lifecycle:

| Id                  | Closed by            | Test that failed without the fix                                                                                                                                                                            | Notes                                                                                                                                                                                                                                                                                                                                        |
| ------------------- | -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A-037               | `d62f98f`            | `checkout-session.test.ts`: 8 (the COD switch, limit and fee, the methods, the hold, the split switch and the cancellation window were not read)                                                            | Migration `20261207090000_drop_env_only_settings`                                                                                                                                                                                                                                                                                            |
| A-026 (part)        | `ec1bd75`, `1220979` | `checkout-session.test.ts`, `checkout-method-codes.test.ts`: 6 (no caps: a race placed 6 of 6; no code check); `collation.test.ts`: 1 (the guard digest and the device id compared without case)            | Migration `20261207110000_guest_cod_limits`, edited in place by `1220979` before any deploy. Remainder, never closed in full: the staff-confirmed COD hold is waived (D2; the owner may revisit); verification is enforced once an SMS driver exists (A-134, Phase 7; the lead picks the provider); the guard rows' purge is A-114 (Phase 5) |
| A-038 (part)        | `b08b7bd`            | `fulfilment-api.test.ts`: 5 (no COD collection, no uncollected-cash entry, no offline refund)                                                                                                               | Migration `20261207120000_cod_money`; permission `payment.cod.collect`. Remainder: courier COD remittance (Phase 4, with Shiprocket)                                                                                                                                                                                                         |
| A-036, A-075, A-076 | `430edee`            | `pricing-engine.test.ts`, `refund-calculator.test.ts`, `refund-execution.test.ts`, `documents.test.ts`: 18; `fulfilment-api.test.ts`: 2 (a preview refusal was a 500; delivery could not be refunded alone) | D1. The pricing fixture was re-recorded only after the 14 drifted cases proved to be exactly those whose heads differ; migration `20261207130000_refund_tax_heads`; both clients re-pin `shared/src/money.ts`                                                                                                                                |
| A-078               | `cc51d87`            | `fulfilment-api.test.ts`, `refund-execution.test.ts`: 8                                                                                                                                                     | Migration `20261207140000_refund_withdrawn_units`; after deploy the owner runs `npm run orders:refund-status`                                                                                                                                                                                                                                |
| A-080               | `14b3878`            | `checkout-session.test.ts`: 3 (a closed order pinned its checkout; a replay asked for payment on it)                                                                                                        |                                                                                                                                                                                                                                                                                                                                              |
| A-164               | `54629f4`            | `predicated-writes.test.ts`: 2 (two edits from one version both answered 200)                                                                                                                               |                                                                                                                                                                                                                                                                                                                                              |
| A-180               | `c16f5d1`            | `cache-driver.test.ts`, `env-validation.test.ts`, `release.test.ts`; on a real Redis `redis-integration.test.ts`: 2                                                                                         | Keys end in `@<release>`; `npm run build` stamps it; `APP_RELEASE` optional                                                                                                                                                                                                                                                                  |
| D4                  | `739acd5`            | `production-secrets.test.ts`: 3 (`RAZORPAY_ENABLED=true` with no keys, or the mock's committed ones, passed the boot check and `check:production`)                                                          | The lead's decision, no AUDIT id: production refuses Razorpay switched on without its key pair and webhook secret                                                                                                                                                                                                                            |

**The bug-class sweep and the clients' contracts** - fixes in the modules this phase touched (the
table of classes is in the phase report; findings outside them are A-181 – A-187, `808f25a`):

| Id                  | Closed by            | Test that failed without the fix                                                                                                                                                         | Notes                                                                                                                                                                |
| ------------------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| class 3 (M2)        | `e586015`            | `predicated-writes.test.ts`: 6 plain money-status writes; `refund-reservation.test.ts`: a FAILED retry came back APPROVED                                                                | The courier event release is A-181                                                                                                                                   |
| class 5             | `91181f8`            | `orders-api.test.ts`: 2 (a crash at the COD confirmation lost a unit)                                                                                                                    |                                                                                                                                                                      |
| class 4 (M3)        | `2b3b4f3`            | `orders-api.test.ts`: 1 (a cancel and a restocking refund put one unit back twice)                                                                                                       |                                                                                                                                                                      |
| class 12            | `3f988e9`            | `fulfilment-api.test.ts`: 1 (a return parcel counted as shipped)                                                                                                                         | Latent until reverse pickups (Phase 4)                                                                                                                               |
| class 5             | `1198325`            | `fulfilment-api.test.ts`: 1 (a failed refund left the order FULFILLED)                                                                                                                   |                                                                                                                                                                      |
| class 5             | `eda8ddb`            | `orders-api.test.ts`: 1 (a cancel that died before its refund left the money held)                                                                                                       |                                                                                                                                                                      |
| class 7 (M4)        | `381cb07`            | `orders-api.test.ts`: 1 (a hold a closed order kept was only counted)                                                                                                                    |                                                                                                                                                                      |
| A-188               | `532bff0`            | `payments-refunds.test.ts`: 2 (no audit row for a failed execute or reversal retry)                                                                                                      |                                                                                                                                                                      |
| Prompt 13           | `db9723e`            | `shopper-refund.test.ts`: 3; `orders-api.test.ts`: 1 (no `OrderDto.refund`)                                                                                                              | Additive `ShopperRefundDto`; no AUDIT id                                                                                                                             |
| M8 (the gate)       | `af2a10f`            | `query-budgets.test.ts`: 2 (the admin order detail issued 49 queries over its ceiling of 48: two reversal aggregates per Route leg; checkout init was measured on a cold settings cache) | Found by the Phase 3 full-suite gate; no AUDIT id                                                                                                                    |
| A-139 (part)        | `097e63a`            | the Phase 3 coverage run: `tax.service.ts` at 60 % of lines; what stayed uncovered had no caller                                                                                         | The place of supply is the engine's; the rest of A-139 stays in Phase 8                                                                                              |
| coverage (the gate) | `9870b75`, `b9ba471` | the Phase 3 coverage run: `server.ts` and `worker.ts` 0 %, `jobs/definitions.ts` 78 %, `drivers/payment/index.ts` 79 %, the mock driver 82 %, `drivers/cache/index.ts` 73 %              | The entry points are booted as processes (`process-entry.test.ts`) and left out of in-process coverage; every other file Phase 3 touched is at 86 % of lines or more |

### Phases 4–5 — the shop that runs today (from 2026-12-08)

The brief is `clearwood-next/07-BACKEND-PHASES-4-5-PROMPT.txt`; the lead's decisions D1 – D12 are in
§3. Work happens on branch `phase45` (worktree `cw-backend-phase45`); a session that resumes reads
this checklist first and continues from the first item that is not "done" (an item "in progress" is
re-checked from its commits).

**Step 0.1 - Phase 3 landed (2026-12-08).** `a143814..4ef517f` (52 commits) pushed to `main` as it
was: no class (a) failure. Migrations `20261206140000` … `20261207140000` (11) applied to
`clearwood_local`; `npm run preflight` 12 of 12 (run with `DEV_OUTBOX_ENABLED` and
`JOBS_IN_PROCESS` false: the check refuses both whatever `NODE_ENV` says, see A4);
`npm run orders:refund-status` corrected one order (`CW/2026-27/000001`, `paymentStatus` CAPTURED →
PARTIALLY_REFUNDED) and a second dry run listed none. Both clients' `e2e:real`, admin at `cd6fc21`
and storefront at `8283cd0`:

| Client     | Baseline (`a143814`) | Phase 3 (`4ef517f`)                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| admin      | 82 passed            | 64 passed, 2 failed, 16 not run (the media file is serial). Both class (c), the machine at 100 % CPU from another session's processes: a draft create answered 201 in 4,977 ms (330 – 825 ms otherwise) and three uploads 201 in 2.6 – 3.1 s each, past the tests' 5 s waits. `catalog.spec.ts` and `media.spec.ts` then passed 27 of 27, the 16 included                                                                              |
| storefront | 51 passed            | 49 passed, 2 failed. `fidelity.spec.ts` is class (b): its fake lacks Phase 3's documented additions (`hasPassword` `66d7056`; `contactPhoneVerified` `ec1bd75`; `methods[].feePaise`, `grandTotalPaise`, `cancellableUntil` `d62f98f`; `refund` `db9723e`). `search.spec.ts` (header suggestion) class (c): the product read answered 200 in 4,699 ms under the same load; `search.spec.ts` and `product.spec.ts` then passed 10 of 10 |

The guest COD caps (2, 2, 3, 5) were raised through the admin API for the Phase 3 run and put back.

**Part A push (2026-12-09).** `4ef517f..` this commit (Part A, the Part A sweep, the early items of
Parts C, D and H, and the coverage gate's tests). Gates at `b77905f`: typecheck, lint, format; the
full suite with coverage and real Redis, 2,217 passed and 8 skipped in 145 files, 94.7 % of lines;
every backend file Phases 4–5 touched at 85 % of lines or more but one, the Shiprocket driver (31.7 %,
inert, its recorded fixtures are Phase 10's: A-091); `npm run check`, `check:stock`,
`check:seed-dates`; `check:production` refusing a missing or development `NODE_ENV`, the development
outbox, `JOBS_IN_PROCESS`, the echoed code, Razorpay without its secrets, a short secret, CSRF off and
the demo seed; no migration drift. Before the push the coverage gate found 24 touched files below
85 %: four helpers raised 23 with test-only commits, and in doing so found 13 bugs, now being fixed in
their Parts (A-139 gained the dead code). Migrations `20261208110000_admin_jobs`,
`20261208125000_cod_confirmation_template`, `20261208130000_outbox`,
`20261208200000_retention_indexes` and `20261208210000_guest_wishlist_age_index` applied to
`clearwood_local`; no post-deploy command; `npm run preflight` 12 of 12. The candidate `b77905f`
served :7181 with its jobs (`check-local-api.ps1`: release and jobs OK). Both clients' `e2e:real`,
the guest COD caps raised through the admin API and put back afterwards:

| Client     | HEAD      | Result                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| admin      | `1518d5c` | passed with 2 classified failures (76 passed, 7 not run: the media file is serial). `cod-money.spec.ts:194` class (b): the attention queue's keys gained A-129's `outbox` (row `b275f69`); fails until the admin adopts it. `media.spec.ts:390` class (c): every answer was right (three 201 in 2.0 – 2.9 s, the fake file 415 in 45 ms) but the page's 5 s wait ended at "2 of 3 uploaded"; `media.spec.ts` then passed 15 of 15 alone |
| storefront | `ced05ae` | passed with 1 classified failure (50 passed). `fidelity.spec.ts` class (b): its fake still lacks Phase 3's documented additions (`hasPassword`, `contactPhoneVerified`, `methods[].feePaise`, `grandTotalPaise`, `cancellableUntil`, `refund`); no Part A key differs                                                                                                                                                                   |

**Resumed 2026-12-09 (file 07B).** The first session (label `backend-p45-20261208-1538-3bb9`) failed at
02:19 with an infrastructure error, after the Part A push; its helpers left their finished work on
ten `p45-*` branches, none of it on `main` (`cov2fix` and `cov4fix` carry fixes for bugs the coverage
work found: Parts F and G). A new session (label `backend-p45-20261209-1430-8e1a`,
`clearwood-next/07B-BACKEND-RESUME-PROMPT.txt`) lands them branch by branch, then continues with
Parts B – H. Owner decision O1 (§3) applies from then on.

**Part B push (2026-12-10).** `07d3c2e..` this commit (Part B: B1 – B7, D1, the Part B sweep, A-200's review
fixes, the admin's pass 5 asks BC-65 and BC-66, A-205, A-206 and A-218; owner decision O1 in the docs). Landed by the
resumed session (file 07B) from the helpers' branches. Gates at `bdb471d`: typecheck, lint, format; the full suite with
coverage and real Redis, 2,409 passed and 8 skipped in 151 files (the 4 skipped files are the opt-in benchmarks), 95.0 %
of lines; every backend file Phases 4–5 touched at 85 % of lines or more but two: the Shiprocket driver (31.7 %, A-091)
and `backend/src/modules/fulfilment/tracking.service.ts` (75.0 %), whose uncovered lines are the courier webhook's
processing and replay, the courier sync and the stale-parcel poller, reachable only through the courier webhook route
(not mounted) and the poller (not scheduled): Phase 10 brings both to 85 % with recorded fixtures (A-089's rest, A-028's
tracking polls). The gate also found `shippingService.estimate` with no caller and removed it (`bdb471d`, A-139).
`npm run check`, `check:stock`, `check:seed-dates`; `check:production` refusing a missing or development `NODE_ENV`,
the development outbox, `JOBS_IN_PROCESS`, the echoed code, Razorpay without its secrets, a short secret, CSRF off, the
demo seed and `SHIPPING_DRIVER=mock` (B5); no migration drift; `npm audit --omit=dev` 10 (2 moderate, 8 high), unchanged
since Part A (A-144). Migrations `20261209151200_retire_site_contact_settings`, `20261209151300_pincode_range_version`,
`20261209211400_sign_in_throttle` and `20261209211500_otp_send_guard` applied to `clearwood_local`; the post-deploy
`npm run ndr:settle` dry run checked 0 (nothing to settle); `npm run preflight` 12 of 12. The candidate `bdb471d` served
:7181 with its jobs (`check-local-api.ps1`: release and jobs OK). The locks were waited for 1 h 40 min (another
session's captures and push). Both clients' `e2e:real`, the guest COD caps raised through the admin API and put back
afterwards:

| Client     | HEAD                                                     | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| admin      | `e0db9d5`                                                | passed with 1 classified failure (84 passed; 1 did not run: the serial file stopped). `cod-money.spec.ts:194` class (b): the attention queue gained D1's `signIns` and `oneTimeCodes` (rows `86dba3f`, `894817c`, `0f01162`); fails until the admin adopts them. The test that did not run (ADM-13, ADM-09, ADM-50) then passed 1 of 1 alone                                                                                                                                                                    |
| storefront | `50b24da` (local `main`, clean; `origin/main` `41332c3`) | passed with 2 classified failures (52 passed). `fidelity.spec.ts` class (b): its fake lacks `noteIsCustomerVisible` on the order timeline and track entries (row `75e0a08`), the only 2 differences in 51 steps. `outbox.spec.ts:95` (forgot and reset) class (c): the reset succeeded (the page reached `/account/login?done=reset`), then the storefront's own `PageNotice` (`src/components/account/page-notice.tsx:23`) removed `?done=reset` before the URL assertion read it; the test passed twice alone |

**Checklist** (status: pending, in progress, or done with its commits):

| Item | What                                                                                                                               | Status                                                                                                                                                                                                                                    |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0.1  | Land Phase 3                                                                                                                       | done (pushed `a143814..4ef517f`)                                                                                                                                                                                                          |
| 0.2  | The `phase45` worktree; baseline gates                                                                                             | done (from `4ef517f`: typecheck, lint, format; 1,814 passed and 8 skipped in 118 files with real Redis; 90.5 % of lines)                                                                                                                  |
| 0.3  | AUDIT §3 re-plan (D1), D2 – D12, this checklist                                                                                    | done `f349e15`                                                                                                                                                                                                                            |
| 0.4  | The register: new BC ids                                                                                                           | done `ed0e0c9` (BC-46 – BC-64)                                                                                                                                                                                                            |
| 0.5  | Handoff pins                                                                                                                       | done; again 2026-12-09 (07B R0.6): both clients' pushed pins are `07d3c2e` (admin `e34fbbf`, storefront `41332c3`), so `pinned-through` is `3a33ffd` in both handoffs; repeated before every push                                         |
| A1   | Time in IST (A-035, A-082)                                                                                                         | done `b285be9`, `c2737cd`, `ea03bcb`, `4b99f4a`, `5f0a854`, `559524b`, `3ee962a`; sweep `0493f94`, `3b88cef`                                                                                                                              |
| A2   | Errors (A-053; UX-58 `details.field`)                                                                                              | done: `774208c` (A-053), `41f2e66` (UX-58, BC-58); sweep `c2ec7b5` … `b6a8017` (UX-58 everywhere)                                                                                                                                         |
| A3   | Request context (A-023)                                                                                                            | done `d5f7411`, `82756e6`, `cc4dc6e`, `98abb2d`; class sibling `a4b1ebb` (notification subject)                                                                                                                                           |
| A4   | Fail-closed environment (A-022)                                                                                                    | done `1e5120b` (A-022)                                                                                                                                                                                                                    |
| A5   | Dependencies (A-024)                                                                                                               | done `d530600`, `032a466`, `7a7498a`, `0272fea`; siblings `d073e84`, `281913a`, `b2d25dd` (Node floor); triage in Appendix G                                                                                                              |
| A6   | The outbox (A-129, D4)                                                                                                             | done `1567106` … `dc7a76f`, `ece6ad7` (8, A-129)                                                                                                                                                                                          |
| A7   | Jobs and deadlines (A-132, D12)                                                                                                    | done `2bf4b3d` … `02d6529` (8, A-132); OpenAPI for the two deprecated routes `2ab0792`                                                                                                                                                    |
| A8   | Lifecycle: purges and reapers (A-114, A-028 purges)                                                                                | done `ed85169` … `97a4ae4` (8, A-114); review fixes `ce8e9e8` (A-114), `3a33ffd` (A-202)                                                                                                                                                  |
| B1   | Transition tables and allowed actions (A-077, D10, UX-03, UX-45)                                                                   | done `b27bd12` (A-077), `594527c` (UX-45), `cee0d24` (D10)                                                                                                                                                                                |
| B2   | Shipment writes (A-041, A-042, A-043)                                                                                              | done `7368b77`, `a3f689c` (A-041), `c262e9b` (A-042), `19ad013`, `76dde62` (A-043)                                                                                                                                                        |
| B3   | Shipment follow-through (A-084, A-085, A-087, A-088, A-090)                                                                        | done `f0fb469`, `ae2153d` (A-084), `e6cc301`, `7adccd7`, `fe151d7` (A-085), `8cc3cc2` (A-087), `55d03fc`, `63c8ac3`, `5cf3f24` (A-088), `267959a` (A-090; its COD sibling `f0aa060` not landed, O1); `78a4b72` (A-205), `7909378` (A-206) |
| B4   | One-dialog manual shipment (UX-46)                                                                                                 | done `8e0b91c` (UX-46)                                                                                                                                                                                                                    |
| B5   | Settings and the courier seed (A-185, A-089 LIVE part)                                                                             | done `1535247`, `ab0d3e5`, `33edfd3`, `d729b6d` (A-185), `332888c` (A-089); migrations renamed `6f0b7d1`                                                                                                                                  |
| B6   | Delivery areas (A-152, BC-44)                                                                                                      | done `9bcd3a5`, `b7d7809` (A-152), `1fd85fd` (BC-44)                                                                                                                                                                                      |
| B7   | Public tracking (`PublicShipmentTrackingDto`); A-200 (no staff identity on shopper timelines)                                      | done `86d0488`, `33d607c`, `a8942e3`, `2a0c78d`, `0a08785`, `1722e60`, `b1000a1`, `bc1a7c9`, `c186efc`, `dc0513a` (BC-47); `75e0a08`, `fed1236`, `8a272ed`, `53b94e5` (A-200)                                                             |
| C1   | Staff-raised returns (A-047, A-081, A-186)                                                                                         | done `ae5375f`, `d9618da` (A-081), `4b446e6`, `be88dd1` (A-186), `ab3cb16`, `0354807` (A-047), `2b26d3e`, `87a8da2` (D2: collection, cancel); `1b65de5` (A-219)                                                                           |
| C2   | A-048, A-165                                                                                                                       | done `7a6b5e8`, `5fde0d8`, `c904e38` (A-048), `e7fd0e0`, `3e9c85c` (A-165)                                                                                                                                                                |
| C3   | The shopper's read-only `returns` summary (D2)                                                                                     | done `9d3cf1e` (D2), `43a4144`, `7d99e79` (A-200), `aabad1c` (BC-65 sibling: `ReturnRequestDto`)                                                                                                                                          |
| C4   | One tax invoice per order (A-079); the COD confirmation email (A-183)                                                              | done: A-183 `6406e17`; A-079 `c3ca36e`, `b5854d0`, `22dddda`, `0fcadd2`, `8a66d95`, `6be776f`, `5b57c54`, `e0f6a44` (`513feeb` reverted by `55a6bdd`); BC-68 `04a5c0b`; migration `20261211163800_tax_invoice_once`                       |
| C5   | The rest of Part C: A-209, A-210, A-220, BC-72; the storefront's asks BC-75 (cancellation window) and BC-77 (credit-note download) | in progress: BC-77 done `748e84c`; A-209, A-210, A-220, BC-72 and BC-75 on `p45-crest` (helper)                                                                                                                                           |
| D1   | Sign-in throttling (A-020, D5)                                                                                                     | done `c5fc753` … `f89802e` (14, A-020); migrations renamed `6a5d3f9`                                                                                                                                                                      |
| D2   | Per-realm origins (A-021)                                                                                                          | in progress: helper done on `p45-d23` (7 commits on `b9a962b`); lands in Part D (07B D.1)                                                                                                                                                 |
| D3   | Generated codes (A-182)                                                                                                            | in progress: helper done on `p45-d23`; lands in Part D (07B D.1)                                                                                                                                                                          |
| D4   | Sessions (A-178, UX-77)                                                                                                            | done `ab9ebcb`                                                                                                                                                                                                                            |
| D5   | Customers in the admin (UX-66, UX-15, BC-45)                                                                                       | in progress: helper on `p45-d456`                                                                                                                                                                                                         |
| D6   | Enquiries and erasure (A-179, D8)                                                                                                  | in progress: helper on `p45-d456`                                                                                                                                                                                                         |
| E1   | A-049, A-050                                                                                                                       | in progress: helper done on `p45-e124` (19 commits, rebased onto `07d3c2e`); lands in Part E (07B E.1)                                                                                                                                    |
| E2   | A-092 – A-097, A-025                                                                                                               | in progress: helper done on `p45-e124`; lands in Part E (07B E.1)                                                                                                                                                                         |
| E3   | Cart clean-up as a job (A-051, A-116, A-172, A-028 cart part, A-168)                                                               | pending                                                                                                                                                                                                                                   |
| E4   | Recently viewed through the API (A-169)                                                                                            | in progress: helper done on `p45-e124`; lands in Part E (07B E.1)                                                                                                                                                                         |
| E5   | The storefront's workshop-line ask BC-78                                                                                           | pending                                                                                                                                                                                                                                   |
| F1   | A-098, A-099, A-100, A-105                                                                                                         | pending                                                                                                                                                                                                                                   |
| F2   | Create-only seeds (A-121)                                                                                                          | in progress: helper done on `p45-f26` (15 commits, rebased onto `07d3c2e`); lands in Part F (07B F.1)                                                                                                                                     |
| F3   | Discount rules (A-167, D6), A-146, A-171                                                                                           | in progress: helper done on `p45-f357` (20 commits on `dc7a76f`); lands in Part F (07B F.1)                                                                                                                                               |
| F4   | Versions (A-170; collection membership)                                                                                            | pending                                                                                                                                                                                                                                   |
| F5   | UX-54, UX-71                                                                                                                       | in progress: helper done on `p45-f357`; lands in Part F (07B F.1)                                                                                                                                                                         |
| F6   | A-055; renditions (D9)                                                                                                             | in progress: helper done on `p45-f26`; lands in Part F (07B F.1)                                                                                                                                                                          |
| F7   | Popularity as a job (A-187)                                                                                                        | in progress: helper done on `p45-f357`; lands in Part F (07B F.1)                                                                                                                                                                         |
| G1   | CMS drafts (A-052, A-074, D3); UX-63, UX-56                                                                                        | in progress: helper done on `p45-g12` (12 commits on `dc7a76f`); lands in Part G (07B G.1)                                                                                                                                                |
| G2   | Publish means live now (A-101, UX-34)                                                                                              | in progress: helper done on `p45-g12`; lands in Part G (07B G.1)                                                                                                                                                                          |
| G3   | The search rebuild as a job (A-054); UX-22                                                                                         | pending                                                                                                                                                                                                                                   |
| G4   | Shared CMS, content and settings DTOs (A-151, BC-39)                                                                               | pending                                                                                                                                                                                                                                   |
| H1   | The audit trail (A-128, UX-76)                                                                                                     | pending                                                                                                                                                                                                                                   |
| H2   | Sort allowlists and paging (A-106, A-115)                                                                                          | pending                                                                                                                                                                                                                                   |
| H3   | Exports (A-175, D7), A-150                                                                                                         | pending                                                                                                                                                                                                                                   |
| H4   | UX-16, UX-75, UX-62                                                                                                                | in progress: UX-16 `867b7cf`; UX-75 `81ba358`, `4231cd2` (class 9 sibling); UX-62 pending                                                                                                                                                 |

**Part A** - foundations (each failing-first run is kept with the phase report; the count is of the
tests that failed without the fix):

| Id               | Closed by                                                                                         | Test that failed without the fix                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A-053            | `774208c`                                                                                         | `error-handler.test.ts`: 19 (unreachable, slow or exhausted databases answered 400 and were logged as warnings; no `Retry-After`; a too-long value, a missing table and an invalid query were 400 or 422)                                                                                                                                                                                                                                                                                                                                                                                                                                   | 503 `SERVICE_UNAVAILABLE` with `Retry-After` on every 503; 422 `VALUE_TOO_LONG` with `details.field`; raw-query deadlocks 409 `WRITE_CONFLICT`; everything else the server's 500; SYSTEM_DESIGN §7 updated                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| BC-58 (UX-58)    | `41f2e66`                                                                                         | `admin-content-walk.test.ts`: 3 (a page created or renamed onto a taken slug, a store's and a help article's clash named no field)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Every `SLUG_TAKEN` carries `details.field: "slug"`, beside the keys it carried before; `DUPLICATE_RESOURCE` names its column (`774208c`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| A-022            | `1e5120b`                                                                                         | `env-validation.test.ts`: 2 (a missing `NODE_ENV` booted as development; production accepted `OTP_DEV_CODE_ENABLED`); `production-secrets.test.ts`: 3 (no check of `NODE_ENV`, no switch for the echoed code, preflight refused the development switches in development)                                                                                                                                                                                                                                                                                                                                                                    | `NODE_ENV` required; `OTP_DEV_CODE_ENABLED` (default false, production refuses it); `check:production` refuses any `NODE_ENV` but production; preflight refuses the development switches only for production (found at Step 0.1: the lead's scripts turn both on); the environment logged at boot. Launchers: `stack.ps1` and `start-local-api.ps1` set development, PM2 production; the storefront's :7187 proof APIs are named in its handoff                                                                                                                                                                                                                                                                                                                                                                                                                              |
| A-023            | `d5f7411`, `82756e6`, `cc4dc6e`, `98abb2d`                                                        | `request-context.test.ts`: 15 (a 600-character User-Agent: admin and customer sign-in, a wrong password, checkout placement and account closure answered 400 `DATABASE_ERROR`, and a brand edit left no audit row for its request id; a forwarded value that is not an address broke admin sign-in and a one-time code, was stored by an enquiry and lost the search log row; an audit field past its column lost the row, and a lost row was logged without its request id; a 196-character sign-in email answered 400, not 401; a 120-character Korean query lost its log row)                                                            | One `requestContext(req)` (`utils/requestContext.ts`); column sizes in `db/columnSizes.ts`, checked against `schema.prisma` by the test; an audit meta too large for TEXT is stored as `{ truncated, bytes }`; `audit write failed` logged at error with the request id. Also closes A-139's "request context extracted four ways" (part); no migration                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| A-023 (class)    | `a4b1ebb`                                                                                         | `notifications.test.ts`: 1 (a rendered subject longer than the log's 255-character column failed the log insert, so the message was never sent)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | The log keeps the subject clipped; the message keeps it whole                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| A-024            | `d530600`, `032a466`, `7a7498a`, `0272fea`                                                        | `dependencies.test.ts`: 3 (the three packages below their patched releases); `app-security.test.ts`: 2 (bytes after a gzip frame threw `incorrect header check` uncaught and hung the socket; garbage after a frame answered 500); `cms-foundation.test.ts`: 1 (a `<noscript>` with an ancestor closing inside it let an `<img>` and a link out); `errors.test.ts`: 4 (refused bodies answered 500, not 400, 415, 415, 413); `media-pipeline.test.ts`: 2 (a TIFF decoded; a video or a document went through the image decoder); `media-api.test.ts`: 2 (a PDF and an MP4 upload answered 500)                                              | express 4.22.3 / body-parser 1.20.9, sharp 0.35.6, sanitize-html 2.18.2; every body-parser refusal its 4xx; libvips loaders an allowlist (JPEG, Ultra HDR, PNG, WebP, GIF, HEIF for AVIF, SVG); videos and documents stored as uploaded. `npm audit --omit=dev` 13 → 10, the rest A-144 (Appendix G)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| A-024 (siblings) | `d073e84`, `281913a`, `b2d25dd`                                                                   | `media-pipeline.test.ts`: 1 (a HEIC photo was filed as a video, an AVIF under `mif1` was not an image); `media-api.test.ts`: 2 (a PDF attached as the primary image; a PDF resolved into an image slot); `dependencies.test.ts`: 1 (`engines.node` `>=20` is below what sharp, htmlparser2 and sanitize-html declare)                                                                                                                                                                                                                                                                                                                       | HEIC/HEIF and unknown ISO-BMFF brands 415; 422 `MEDIA_KIND_NOT_ALLOWED` on attach and re-role; the public image query resolves IMAGE media only; `engines.node` `>=22.12.0` and preflight compares x.y.z (`config/nodeVersion.ts`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| A-035            | `b285be9`, `559524b`                                                                              | `orders-api.test.ts`: 2 (under TZ=UTC `financialYearKey(2027-03-31T19:00Z)` was 2026-27; order, shipment and return numbers allocated at a pinned 00:30 IST on 1 April were keyed 2026-27); `documents.test.ts`: 2 (the invoice and the credit note were numbered 2026-27)                                                                                                                                                                                                                                                                                                                                                                  | One module `shared/src/time.ts` (pure, +05:30 arithmetic, no host zone); one clock `backend/src/utils/clock.ts`; a document's number, printed date, PDF dates and `issuedAt` share one issue instant; issued PDFs are never re-rendered                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| A-035 (class)    | `4b99f4a`, `5f0a854`                                                                              | `notifications.test.ts`, `search.test.ts`, `admin-content-walk.test.ts`, `admin-inventory-import.test.ts`: 1 each (a UTC day where a person reads a date); `pricing-engine.test.ts`, `catalog-management.test.ts`: 1 each (a weekday read in UTC; the listing turned at UTC midnight)                                                                                                                                                                                                                                                                                                                                                       | Email `placedAt`, the search trend, banner day keys, export file names; weekday rules and the reconciler's day turn. `PRICING_ENGINE_VERSION` stays 3: no weekday rule is seeded                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| A-082            | `c2737cd`, `3ee962a`                                                                              | `reports.test.ts`: 6 (an order placed 31 March 14:00 IST missing from the report to `2027-03-31`; `from=to` one instant; a UTC file stamp; `2027-02-30` accepted; the record at an instant `to` kept; the year test found no orders); `shared/tests/time.test.ts`: 1 (`2027-02-30T10:00` accepted)                                                                                                                                                                                                                                                                                                                                          | `[from 00:00 IST, (to + 1 day) 00:00 IST)`, `lt` in the repository; impossible days and times 422; the 366-day cap counts IST days                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| A-082 (class)    | `ea03bcb`                                                                                         | `orders-api.test.ts`: 1, `fulfilment-admin.test.ts`: 2, `auth-admin.test.ts`: 1, `media-api.test.ts`: 1, `catalog-management.test.ts`: 1, `cart-maintenance.test.ts`: 1 (a date-only day matched nothing; an instant `to` was kept)                                                                                                                                                                                                                                                                                                                                                                                                         | Orders, shipments, the audit log, media, products and carts; `shippingReportQuerySchema`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| A-189            | `7b67bd1`                                                                                         | `search.test.ts`: 2 (`normalise('सोफा')` was `'स फ'`; a search for `कुर्सी` was normalised to `'क र स'`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Found by A3's sweep, fixed here rather than in G3 because nothing else touches the tokenizer. Unlike the entry's Fix, no index rebuild is needed: the SQL driver normalises stored text at query time (`prepareField`), and the database pre-filter (`headsWithEveryWord`) matches the tokens against the raw text                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| A-132            | `2bf4b3d`, `045827b`, `a74e59f`, `6005bec`, `4ac4117`, `53fbe47`, `9a3745d`, `02d6529`, `2ab0792` | `middleware-contract.test.ts`: 1 (the request's async scope was lost after multer); `request-deadline.test.ts`: 8 (no deadline); `env-validation.test.ts`: 2 (no deadline or budget keys); `razorpay-driver.test.ts`: 5 (a write with no answer ran 5,005 ms against a 1 s budget; refused connections retried for 30 s; sends after the deadline); `checkout-session.test.ts`: 2 (`place()` with a provider that never answers took 4,328 ms against 1 s); `admin-jobs.test.ts`: 8 (no job form); `api.test.ts`: 1; `search.test.ts`: 2 (the reindex answered COMPLETED after running in the request); `admin-inventory-import.test.ts`: 4 | Every request runs under `REQUEST_DEADLINE_MS` (25 s) and one provider call under `PAYMENT_PROVIDER_BUDGET_MS` (20 s), A-011's classification and statuses kept; the reindex, an import's commit and evaluate-all run in the job runner (`AdminJob`, migration `20261208110000_admin_jobs`, job `admin-jobs`) behind `POST /api/v1/admin/jobs` (D12); the reindex answers 202 PENDING; the two synchronous routes are deprecated and documented (`2ab0792`, debt 139 → 137); multer's lost async scope fixed for every upload. Siblings: S3 calls (A-190, Phase 7), the admin's reconcile in the request (A-191, Phase 5), `Retry-After` on the provider's 502 (A-192, Phase 9), the worker's 30 s exit (added to A-124); A7's permission-denied audit row overflow was already fixed on phase45 by A3's clipping (`82756e6`)                                                |
| A-195 (part)     | `d4b5daa`                                                                                         | `errors.test.ts`: 1 (a 61-character AWB's issue said `too_big` but not 60); `error-handler.test.ts`: 1 (a service's ZodError carried no bounds either)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Every 422 issue now carries `type`, `maximum` or `minimum` and `inclusive` for strings, arrays, numbers and sets; the two `details` shapes stay for Phase 8 (A-195's rest, with A-149)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| A-129            | `1567106`, `cd934bc`, `f0211d9`, `b275f69`, `a6510df`, `1d5ac47`, `dc7a76f`, `ece6ad7`            | `event-outbox.test.ts`: 13 (no outbox), 1 (a page whose search update failed once never became searchable), 1 (no DEAD row on the attention queue), 2 (the API delivered a root move and a large subtree at once), 3 (it re-indexed a brand, an attribute and a price change reaching more than 100 products at once), 1 (a DEAD row's reason promised a retry that never comes); `orders-api`, `cart-api`, `wishlist-api`: 1 each (a counter moved twice); `job-runner.test.ts`: 1 (nothing drained), 1 (an idle run logged at info)                                                                                                       | One migration (`OutboxEvent`, DB_MIGRATION_PLAN 4z). Every catalogue, content, cart, wishlist and order-confirmation side effect is a row in its write's transaction (about 30 services); one leased, fenced delivery path for the API's fast path and `outbox-drain`, raced on one row in a test; counters exactly once, `wishlistCount` recounted from live lists (A-168's counter part); a DEAD row on the attention queue (`OUTBOX_DEAD`); worker-only rows for catalogue-wide topics, category moves, subtrees above 50 categories and writes reaching more than 100 products (S7); idle job runs log at debug. Siblings fixed: move-to-cart, list delete, the sign-in merge and account closure now announce their wishlist change. Remaining elsewhere: multi-step product writes (A-099, F1), the test template's fingerprint (A-184), A-168's admin statistics (E3) |
| A-082 (class)    | `0493f94`, `3b88cef`                                                                              | shared `time.test.ts`: 4 + 2, `entered-instants.test.ts`: 52 + 72 (request dates read by `z.coerce.date()`; non-ISO strings and impossible zoned days accepted); `admin-catalog`, `admin-content-walk`, `pricing-api`, `payments-admin`, `fulfilment-provider`: 1 each (a zone-less admin time read in the server's zone under `TZ=UTC`); `fulfilment-provider`: 1 (Shiprocket `pickup_date` the UTC day)                                                                                                                                                                                                                                   | The Part A sweep, class 4. Every date a request carries is read as ISO 8601 through `shared/src/time.ts`; window ends per field in CONTRACT_CHANGES. `reattemptDate` stays for Phase 10 (`TODO (A-091)`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| UX-58 (sweep)    | `c2ec7b5`, `0ea0960`, `87d80ed`, `b5bd676`, `b6a8017`                                             | `auth-customer`: 5, `auth-account`: 4, `auth-admin`: 1; `admin-catalog`, `media-api`, `admin-inventory-import`, `catalog-management`, `catalog-hardening`, `admin-storefront-sync`: 15; `admin-content-walk`, `pricing-api`, `catalog-management`, `cart-api`, `search`, `cms-seo-navigation`: 6; `checkout-session`, `orders-api`, `fulfilment-admin`, `fulfilment-api`, `fulfilment-provider`, `payments-admin`, `returns`: 13 (+1 proved alone); `fulfilment-provider`, `fulfilment-api`: 1 each (no `details.field`)                                                                                                                    | The Part A sweep, class 5: of 630 refusals, every one about a field the request sent now names it (A2's remainder). Value changes: the password policy names `newPassword` on 5 routes; product-media attach names `items.N.role`. Refusals about state, versions, headers or path parameters carry no field by rule (PROJECT_CONTEXT §53)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| A-023 (class)    | `2a470a8`, `bc09c5f`                                                                              | `request-column-limits.test.ts`: 2 (48 fields looser than their column; `folderPath` 400 > 255) + 1 (a TEXT limit reported in bytes, after A-195); `checkout-session`: 1 (a 65-character state opened the session); `cms-faq-help`: 1 + 1 (Hindi text over 65,535 bytes reached MySQL; `maximum` 65535, not 21845); `admin-inventory-import`: 1 (a 256-character `seoTitle` passed the dry run)                                                                                                                                                                                                                                             | The Part A sweep, overflow class: the guard maps every write schema to its model (300+ fields); a TEXT field fits its bytes; the CSV import is as strict as the admin API                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| A-068 (part)     | `1a22d9e`                                                                                         | `env-validation`: 1, `production-secrets`: 1 (`CSRF_ENABLED=false` and `SEED_DEMO=true` accepted in production)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | The Part A sweep, class 6 (S6): production refuses CSRF switched off and the demo seed. A-068's rest (`/docs` in production, the form parser, CORP, driver disclosure) stays in Phase 7                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| A-114            | `ed85169`, `4e35246`, `b33179d`, `df5d019`                                                        | `retention.test.ts`: 5 + 5 + 3 + 1 (no purge job; no reaper, and a job-form-held import was failed; finished admin jobs kept, no kept-file purge, the kind refused 422; a stale QUEUED notification stayed); `retention-register.test.ts`: 4 + 2 (no register; then the kept files)                                                                                                                                                                                                                                                                                                                                                         | `retention-purge` hourly and `stuck-job-reaper` every 5 minutes, both leased; the purge also runs from the job form (`retention.purge`); the register test fails on any model without a retention entry; one migration (DB_MIGRATION_PLAN 4aa). Refresh tokens 30 days after expiry, a live session keeping its sign-in row; a notification a crash left QUEUED is settled FAILED and never sent again                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| A-114 (guest)    | `3ea8e65`, `6c5d79f`                                                                              | `retention.test.ts`: 4 + 2 (a guest's wishlists and recently viewed products never purged; a visit that slid the cookie left no trace; a shared guest list idle past the window was kept, also after its link was read)                                                                                                                                                                                                                                                                                                                                                                                                                     | A guest's rows go `CART_GUEST_TTL_DAYS` and a day after the guest session last stored anything; shared guest lists too (lead decision); customers untouched; migration DB_MIGRATION_PLAN 4ab. Its findings are A-201 and A-202 (Part E)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| A-114 (outbox)   | `60e2917`                                                                                         | `retention.test.ts`: 1 (3 expired OutboxEvent rows kept)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | DONE by `deliveredAt` (else `updatedAt`), DEAD by `nextAttemptAt`, PENDING never, on the `(status, nextAttemptAt)` index                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| A-114 (quiet)    | `97a4ae4`                                                                                         | `retention.test.ts`: 1 (an idle purge run logged at info)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | The run's flag is `unfinished` (true only when its time ran out), so an idle run reports nothing and logs at debug                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| A-114 (review)   | `ce8e9e8`                                                                                         | `retention.test.ts`: 1 (a purged guest list's product kept its `wishlistCount`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Found by the lead's independent review before the push: the purge enqueues the recount in its READ COMMITTED transaction; a soft-deleted list announces nothing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| A-202            | `3a33ffd`                                                                                         | `retention.test.ts`: 2 (a refused save at day 20 renewed the cookie while the purge at day 31 took the list a valid cookie read; refusals set the cookie); `orders-api.test.ts`: 1 (a refused placement set it)                                                                                                                                                                                                                                                                                                                                                                                                                             | Pulled into Part A because the guest purge lands with it (A8's helper; the review's second finding). The cookie is renewed only after a success (`onSuccess` in `utils/response.ts`, run by `ok`); an item patch that changes nothing and a placement answered again record the visit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| A-028 (purges)   | `ed85169`                                                                                         | as A-114                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Housekeeping runs in the job runner. Remaining: cart clean-up (E3, A-051) and the tracking polls (Phase 10)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| A-026 (guard)    | `ed85169`                                                                                         | `retention.test.ts`: 1 (with the old `ensure`, the guard row a placement had just prepared was purged)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | A COD guard row is kept a day and `RETENTION_COD_GUARD_DAYS` (30) after its last use; `ensure()` marks it used in the same statement                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| A-055 (part)     | `4e35246`                                                                                         | `retention.test.ts`: 1 (uploads left PROCESSING forever)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | The reaper fails an upload a crash left PROCESSING. Remaining for F6: a failed row returned by de-duplication, and the upload's error path                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| A-184 (part)     | `4e35246`                                                                                         | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | The template fingerprint includes `src/jobs/codes.ts`. Remaining (Phase 8): the seed's other `src/` inputs and the build race                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

**Part A sweep** (bug classes 4 – 6 and overflow, across `backend/src` and `shared/src`; the helper's evidence is in the closure rows above):

| Class                   | Places searched                                                                                                                                                                                                                                       | Siblings fixed                                         | Recorded                                                                                                                                                                                                                                                                                                                        |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 4 (S4, time)            | `z.coerce.date`, `z.date`, `.datetime(` in `shared/src` (schemas, `cms/blockRegistry.ts`); `new Date(<string>)`, `toISOString().slice(`, `Date.parse` in `backend/src`; a walker test over every exported request schema (`entered-instants.test.ts`) | `0493f94`, `3b88cef` (also Shiprocket's `pickup_date`) | A-193 (the countdown block's `endsAt`); A-090 (a manual step's date, B3); A-091 gains the Shiprocket driver's zones (Phase 10)                                                                                                                                                                                                  |
| 5 (S5, `details.field`) | all 630 `new AppError` / `AppError.*` calls in `backend/src`; the 250 left without `field` triaged one by one; 400 and 403 statuses for business rules                                                                                                | `c2ec7b5`, `0ea0960`, `87d80ed`, `b5bd676`, `b6a8017`  | A-148 gains the business refusals answered 403 or 400 (Phase 8); A-194 (a conflict names the field but not the record in the way); A-195 (two `details` shapes; its limits part done, `d4b5daa`)                                                                                                                                |
| 6 (S6, fail closed)     | every key and default in `config/env.ts`, its production block, `productionSecrets.ts`, `scripts/check-production.ts`, `scripts/preflight.ts`, `infra/ecosystem.config.cjs`, `infra/README.md`, `.env.example`                                        | `1a22d9e`                                              | A-136 gains `DATABASE_URL`'s committed default, the `.local` support contacts, `http://` provider URLs and unbounded rate limits (Phase 7); already recorded: A-068's rest, A-070, A-021 (Part D), A-123. Values that need the real domain (origins, cookie domains, media and sitemap URLs) can only be refused once it exists |
| Overflow (A-023)        | all 1,307 string fields of the shared schemas against `schema.prisma` (by name and by a write-schema-to-model map); every `.max(`; derived writes (rendered HTML, materialized paths, storage keys, generated variant names and SKUs); the CSV import | `2a470a8`, `bc09c5f`                                   | A-196 (materialized paths), A-197 (generated variant names and SKUs), A-198 (upload `tags` sent as one string). Lookups whose caps exceed a column write nothing, so they are not defects                                                                                                                                       |

**Part B** - manual fulfilment (Phase 4). The B1 – B4 helper's branch `p45-bcore` landed rebased onto `e5e0aa9` (`refs/backup/p45-bcore-pre-resume` keeps its tip before the resume, `d8d3a48`). R1 – R3 are the independent review's findings on its first round, each closed failing-first in the row that names it:

| Id                 | Closed by                       | Test that failed without the fix                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Notes                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------ | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A-077              | `b27bd12`                       | `status-transitions.test.ts`: 1 (a change's `data.status` overrode the table's target)                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `transition()` writes the status last; its extra columns are typed without `status`                                                                                                                                                                                                                                                                                                              |
| UX-45 (BC-54)      | `594527c`                       | `status-transitions.test.ts`: 2 (History said "No recorded activity" for moves the timeline listed; an admin cancel was written twice, as SYSTEM)                                                                                                                                                                                                                                                                                                                                                                                          | every order status change writes its audit row in its own transaction (S1); a cancel is WARNING                                                                                                                                                                                                                                                                                                  |
| D10 (UX-03, BC-49) | `cee0d24`                       | `allowed-actions.test.ts`: 1 (the walk: no `allowedActions`; it then found a repeated return step redone and another AWB answered 200)                                                                                                                                                                                                                                                                                                                                                                                                     | `allowedActions` on the admin order detail, shipments and returns; RETURN_TRANSITION_INVALID; AWB_ALREADY_ASSIGNED; ADMIN_ORDER_DETAIL budget 48 → 54 (six reads: parcelled units, withdrawn units, the refund's refusal and claims in flight, the cancel rule, the COD-collection rule, the invoice rule)                                                                                       |
| A-041              | `7368b77`, `a3f689c`            | `7368b77`: `predicated-writes.test.ts` 1 (plain parcel/return status writes) + `status-transitions.test.ts` 3 (two moves from one IN_TRANSIT reading both landed; approve and reject from one REQUESTED reading both landed; the parcel's History lacked its moves). `a3f689c` (R1): 8 = `status-transitions` 5 + `fulfilment-provider` 2 + `allowed-actions` 1 (AWB_ASSIGNED set with no AWB, then `/awb` 200 storing nothing; two dockets at once both 200; the courier's AWB, cost and ETA dropped; a rescheduled pickup's day dropped) | one writer `shipmentService.move` (compare-and-set + timeline + audit + NDR + COD + order, one transaction under the order lock); return steps by compare-and-set (RETURN_CHANGED); AWB_ASSIGNED and PICKUP_SCHEDULED route-only (STATUS_REQUIRES_ACTION); a same-status move carrying data writes it by compare-and-set; a lost race answers the parcel only when it holds what the move wanted |
| A-042              | `c262e9b`                       | `status-transitions.test.ts`: 2 (a parcel drafted for an order cancelled meanwhile; a retried click drafted a second parcel). The two-drafts test pins A-007's lock and passed before                                                                                                                                                                                                                                                                                                                                                      | Idempotency-Key required (behaviour change; the admin already sends one per click); the order re-read under its lock                                                                                                                                                                                                                                                                             |
| A-043              | `19ad013`, `76dde62`            | `19ad013`: `status-transitions.test.ts` 5 (a parcel back with us, lost or cancelled held its units and kept the order SHIPPED or READY_TO_SHIP for good; a failed attempt did not take the order back to SHIPPED). `76dde62` (R2): `status-transitions.test.ts` 5 (after RTO_DELIVERED, LOST and CANCELLED a unit refunded on its way was offered to SHIP and accepted; a two-unit line with one unit refunded and both back owed 2; a failed or cancelled refund's units are owed again)                                                  | void parcels free their units; the order is derived from live forward parcels, and only the sync may move it back (PARCEL_ONLY_EDGES); refunded units on a voided parcel become `withdrawnQty` in the void move (one writer; the derived alternative re-attributed refunds to replacement parcels)                                                                                               |
| A-084              | `f0fb469`, `ae2153d`            | `f0fb469`: `status-transitions.test.ts` 2 (a failed sync left a DELIVERED parcel on a SHIPPED order; the courier repeating DELIVERED did not repair it). `ae2153d`: `status-transitions.test.ts` 1 (refunding the first of two open returns moved the order to DELIVERED)                                                                                                                                                                                                                                                                  | the order follows its parcels in the parcel's transaction (`followParcelsIn`) and on every repeat; RETURN_REQUESTED and RETURNED belong to `return.service` (the return step's own order move is Part C's)                                                                                                                                                                                       |
| A-085              | `e6cc301`, `7adccd7`, `fe151d7` | `e6cc301`: `status-transitions.test.ts` 3 (two "delivered" for one order; the message named a parcel cancelled before it had an AWB; a cancel's message not written with the cancel). `7adccd7`: `status-transitions.test.ts` 3 (no second "shipped" with the new AWB after RTO or LOST and a re-sent parcel; no second "out for delivery" on a reattempt). `fe151d7`: `checkout-session.test.ts` 1 (no outbox rows for "order placed" and "payment failed"; a failure reported again sent twice)                                          | `notification.order` outbox rows of the change (S2); keys in SYSTEM_DESIGN "Fulfilment model"; INVOICE_ISSUED left to C4, the follow-up messages to D4                                                                                                                                                                                                                                           |
| A-087              | `8cc3cc2`                       | `status-transitions.test.ts`: 2 (cancelling a parcel OUT_FOR_DELIVERY or UNDELIVERED answered 409 SHIPMENT_TRANSITION_INVALID)                                                                                                                                                                                                                                                                                                                                                                                                             | both edges to CANCELLATION_REQUESTED; `allowedActions` offers CANCEL                                                                                                                                                                                                                                                                                                                             |
| A-088              | `55d03fc`, `63c8ac3`, `5cf3f24` | `55d03fc`: `status-transitions.test.ts` 3 (the NDR stayed OPEN after the reattempt delivered and after RTO_DELIVERED; RETURN on a delivered parcel was recorded and asked of the courier). `63c8ac3` (R3): 3 = `status-transitions` 2 + `fulfilment-provider` 1 (a parcel delivered or lost during the decision had its settled NDR overwritten, and the courier was asked). `5cf3f24`: `status-transitions.test.ts` 1 (settling an NDR left no History row) + `ndr-settle.test.ts` (did not load: no settlement service)                  | settled by the parcel's final move (`ndrSettlementService.settleIn`: compare-and-set + audit row); the decision is made by compare-and-set under the order lock, and the courier is asked after the commit; `npm run ndr:settle` is a post-deploy command (its paging bug was found by its own test and fixed in that commit)                                                                    |
| A-090 (LIVE part)  | `267959a`                       | `267959a`: `status-transitions.test.ts` 3 (a delivery dated 2027-03-30 stored as the processing time; delivered 10 March IST with 7 days, the window did not end with 17 March IST; a future-dated step moved the parcel)                                                                                                                                                                                                                                                                                                                  | `occurredAt` dates the parcel's step; the IST-day window is one helper (`returnWindowClosesAt` / `withinReturnWindow`) that B5's setting feeds. Its sibling, uncollected cash on delivery dated by the parcel's delivery, was written as `f0aa060` and is not landed: owner decision O1                                                                                                          |
| UX-46 (BC-55)      | `8e0b91c`                       | `status-transitions.test.ts`: 4 (no one-call booking; booking fields not refused field by field; a docket another parcel of the courier carries was accepted; two orders booking one docket at once both got it)                                                                                                                                                                                                                                                                                                                           | `bookManuallyIn`; `awbNumberSchema`; AWB_TAKEN under the provider's row lock; `trackingUrl` on both DTOs; the database unique key stays A-117 (Phase 6)                                                                                                                                                                                                                                          |
| A-205              | `78a4b72`                       | `status-transitions.test.ts`: 1 (a second ORDER_DELIVERED outbox row for a legacy PARTIALLY_REFUNDED order re-derived to DELIVERED)                                                                                                                                                                                                                                                                                                                                                                                                        | Found by the B1 – B4 helper (its F1); the first arrival at DELIVERED is read from the order's history under its lock                                                                                                                                                                                                                                                                             |
| A-206              | `7909378`                       | `fulfilment-api.test.ts`: 1 (with `batch: 1`, the second of three orders to correct was skipped)                                                                                                                                                                                                                                                                                                                                                                                                                                           | Found by the B1 – B4 helper; keyset pages. The search rebuild's sibling (`findIndexable`) goes to G3 (A-054)                                                                                                                                                                                                                                                                                     |

Recorded, not fixed in Part B: A-207 (two pickup reschedules at once) and A-208 (a refund's units on a mixed line; a return's refund before the return records it), both Phase 6. Left where they were: the docket's database key (A-117, Phase 6), the invoice email (C4). Written as `f0aa060` and not landed (owner decision O1): uncollected cash on delivery dated by the parcel's delivery (A-090's sibling); it stays reachable at `refs/backup/p45-bcore-pre-resume`.

**Parts B5 – B7** - settings, the courier seed, delivery areas, public tracking. The B5 – B7 helper's branch `p45-b567` landed rebased onto Part B (`refs/backup/p45-b567-pre-resume` keeps its tip before the resume, `0a08785`); the rebase kept both sides of five conflicts (the return window is the admin's setting fed to Part B's IST-day window; production refuses CSRF off, the demo seed and the mock courier; the `.http` steps renumbered), renamed its migrations (`6f0b7d1`) and moved one test to two couriers, because Part B refuses one courier carrying a number twice (`1722e60`):

| Id                            | Closed by                                  | Test that failed without the fix                                                                                                                                                                                                                                                                                                                                                                   | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A-185                         | `1535247`, `ab0d3e5`, `33edfd3`, `d729b6d` | `returns.test.ts`: 1 (the env's window beat the setting); `fulfilment-admin.test.ts`: 7 (no settings route, 404); `cms-seo-navigation.test.ts`: 2 (old key stored, and still shown when the CMS key was emptied); `settings-contract-migration.test.ts`: 1 (no migration); `settings-register.test.ts`: 1 (7 unread seeded keys)                                                                   | The shipping schema keeps the 3 fields the server reads; the courier keys are allow-listed with A-166, A-091 and A-089 (Phase 10); the old contact keys are answered as copies until Phase 8; migration `20261209151200`; siblings `site.currency`, `site.gst_percent`, `address.indian_states` no longer created                                                                                                                                                                                                                                                                  |
| A-089 (LIVE part)             | `332888c`                                  | `env-validation.test.ts`: 1, `production-secrets.test.ts`: 1 (production accepted `SHIPPING_DRIVER=mock`); `shipping-production.test.ts`: 2 (seeded active; resolved in production)                                                                                                                                                                                                                | The webhook route, the poller and provider-scoped matching stay in Phase 10                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| A-152                         | `9bcd3a5`                                  | `pricing-api.test.ts`: 3 (no list, PATCH or DELETE; a narrow range lost to the wide one around it)                                                                                                                                                                                                                                                                                                 | Migration `20261209151300` (`version`); narrowest range first, then newest                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| BC-44                         | `1fd85fd`                                  | `pricing-engine.test.ts`: 1 (free delivery said nothing)                                                                                                                                                                                                                                                                                                                                           | 133 of 200 fixture cases moved, money identical in all 200; `PRICING_ENGINE_VERSION` unchanged. A free-delivery discount rule's reason (`meta.free` RULE) lands with F3                                                                                                                                                                                                                                                                                                                                                                                                            |
| BC-47                         | `86d0488`, `33d607c`                       | `fulfilment-admin.test.ts`: 1 (OpenAPI said any object); `errors.test.ts`: 1 (a malformed `%` escape answered 500)                                                                                                                                                                                                                                                                                 | The shape and the 422 were already right                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| BC-47 (siblings)              | `a8942e3`, `2a0c78d`, `0a08785`            | `fulfilment-admin.test.ts`: 2 (staff-typed text on the public page; the older of two parcels sharing an AWB answered); `fulfilment-api.test.ts`: 1 (the owner's page held the staff's description, place and cancel reason)                                                                                                                                                                        | Staff and system entries answer standard words for their status on both shopper timelines                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| A-200                         | `75e0a08`, `fed1236`, `8a272ed`, `53b94e5` | fulfilment-admin.test.ts: 3 (75e0a08: the shopper's timeline and track answer held the admin's email after a status change and after a staff cancel; a note staff wrote before was shown) + 3 (review: a staff cancel written as SYSTEM before A-200 showed its note and `cancelReason`; a paid refund's CANCELLED → CANCELLED entry revealed `cancelReason`; the track answer named the customer) | Choice kept in `OrderStatusHistory.metaJson` (`noteIsCustomerVisible`, no migration); unmarked staff entries, and unmarked cancellations not by the customer (main's SYSTEM staff cancels), show no note; `cancelReason` follows the entry that moved the order into CANCELLED; `POST /orders/track` names nobody (lead decision); status route `isCustomerVisible` optional; `adminOrderCancelSchema.isCustomerVisible`; staff timelines answer `noteIsCustomerVisible`; the customer return answer's staff text (latent while the customer routes are off) is fixed with C1 – C3 |
| BC-47 (siblings, B7 finished) | `b1000a1`, `bc1a7c9`, `c186efc`, `dc0513a` | `fulfilment-admin.test.ts`: 2 + 1 + 1 (no `trackingUrl`; `" dl 123 "` answered 404 for the parcel stored as "DL 123"; the admin queue listed nothing for `dl 123`)                                                                                                                                                                                                                                 | `awbSpellings`: the stored spelling and the as-typed one, the newest parcel first; legacy lower-case dockets against `AWB_TAKEN` are recorded under A-117                                                                                                                                                                                                                                                                                                                                                                                                                          |
| A-152 (OpenAPI)               | `b7d7809`                                  | `api.test.ts`: 1 (the POST undocumented once struck from the debt)                                                                                                                                                                                                                                                                                                                                 | `docs/openapi-debt.json` 137 → 136                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

**Part B sweep** (bug classes 1 – 7 of the Part B sweep, across `backend/src` and `shared/src`; the helper's branch `p45-sweepb` landed rebased onto `phase45`):

| Id            | Closed by            | Test that failed without the fix                                                                                                                                                                                         | Notes                                                                                                                                                                                       |
| ------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A-206 (class) | `7ccc7e2`            | `search.test.ts`: 1 (with 2 per page, a product unpublished while the rebuild ran made the next page's first product be skipped: 70 of 71 built)                                                                         | The Part B sweep, class 6: `storefrontRepository.findIndexable` pages on `id >` the last id. A-206's row gave this sibling to G3; it is done here                                           |
| A-205 (class) | `f1d4597`, `c21c96e` | `payments-reconciliation.test.ts`: 2 (an order placed with the split off was made due on every run and emailed its confirmation again once its log was purged; an order whose legs this server cannot make was made due) | The Part B sweep, class 5: the transfer repair lists only payments whose split owes a leg they do not have, and makes them due only when Route is on here and the driver splits             |
| A-041 (class) | `d545157`            | `checkout-session.test.ts`: 2 (an abandon during a placement answered 200 and failed the order being placed; an expired session was rewritten ABANDONED)                                                                 | The Part B sweep, class 1 (checkout sessions): abandon is a compare-and-set from ACTIVE or a claim past its lease; 409 `CHECKOUT_PLACEMENT_IN_PROGRESS` while a placement holds the session |
| A-029 (class) | `5532182`            | `checkout-session.test.ts`: 1 (both writes refused twice: the follow-up was done, the coupon RESERVED and the cart ACTIVE)                                                                                               | The Part B sweep, class 3 (S2): the coupon and the cart are the follow-up's until they are settled                                                                                          |
| A-029 (class) | `1b11c10`            | `checkout-session.test.ts`: 1 (an abandoned order whose release was refused kept its coupon slot after reconciliation)                                                                                                   | The Part B sweep, class 3 (S2, L5): reconciliation's orphan step releases the coupon slots of orders closed in RELEASING_STATUSES                                                           |

| Class                                   | Places searched                                                                                                                                                                                                                                                                                                                                                                                                           | Siblings fixed                       | Recorded                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 (S1 status predicate; S9)             | Every Prisma `update`/`updateMany`/`upsert` whose data sets a status (133 writes, found with a TypeScript AST scan) and every raw `UPDATE`; the callers of the generic writers (`orderRepository.update`, `checkoutSessionRepository.update`, `webhookEventRepository.update`, `cartRepository.setStatus`, `pageRepository.update`, `mediaRepository.update`, …); the admin DTOs of Part B's modules for `allowedActions` | `d545157` (checkout session abandon) | New: N2 (refunds and NDRs answer no `allowedActions`), N5 (import commit), N9 (placing on an ended session, S5, found beside it). Already recorded: A-181 (courier event replay), A-098 (product publish), A-093 (cart merge), A-051 (cart clean-up). Fixed on helper branches not yet on `phase45`: the return steps' order moves (p45-c123 `4b7e2cb`, `18d6803`, `a8756de`), CMS page publication (p45-g12 `492353e`). O1: `completeSessionFor` (COD only). Checked, not defects: NotificationLog SENT/FAILED (the reaper's settle is predicated on QUEUED), the provider operation journal (only the claimer finishes), `paymentStatus` writes under the order lock (A-016, A-078), `fulfillmentStatus` under the order lock |
| 2 (S3 read-then-write)                  | `count + 1` counters, `_max` positions, claims (account ownership, import commit, follow-up and execution claims), quantities (returns, parcels, refunds, carts), versions (admin writes in Part B's modules)                                                                                                                                                                                                             | —                                    | New: N4 (account ownership claim), N3 (payment attempt numbers), N8 (notification template has no version, A-170's sibling). Already recorded: A-081 (return create, fixed on p45-c123), A-092, A-093, A-098, A-207, A-208                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 3 (S2 side effect after commit)         | `notificationService.dispatch` (3 call sites), every `.catch(` (≈ 60) and `void` call (≈ 150) in `backend/src`, the after-commit calls of Part B's modules (`commitHolds`, `releaseHolds`, `restoreOrderStatus`, the refund paths' `syncOrderStatus`), the idempotency settle, cache drops and storefront revalidation                                                                                                    | `5532182`, `1b11c10`                 | New: N1 (a refund's booking or failure re-derives the order after its commit), N6 (an Idempotency-Key whose request died stays IN_PROGRESS for a day). C4 owns INVOICE_ISSUED after the issue's commit (A-079). By design (TTL-bounded or analytics): storefront revalidation, cache drops, banner, article and redirect counters; the NDR decision's courier call after the commit (A-088)                                                                                                                                                                                                                                                                                                                                     |
| 4 (S4 time)                             | `86_400_000`, `24 * 60 * 60`, `DAY_MS`, `setHours`, `getDate`, `toISOString().slice`, `toLocale*` in `backend/src`; every "N days after" window and what dates it                                                                                                                                                                                                                                                         | —                                    | New: N7 (search analytics' first day is partial). O1: the uncollected-cash alert (`paymentAdmin.service.ts:277`, `:416-417`: 24-hour periods from the DELIVERED history row's `createdAt`) is not needed: owner decision O1 (A-090's sibling `f0aa060` stays unlanded). Checked: the return window (A-090's helper), "new arrival" (a rolling badge window from `publishedAt`), retention cut-offs (machine windows)                                                                                                                                                                                                                                                                                                            |
| 5 (A-205: a message sent twice)         | Every outbox `dedupeKey` (ORDER_PLACED, PAYMENT_FAILED, ORDER_SHIPPED, OUT_FOR_DELIVERY, ORDER_DELIVERED, ORDER_CANCELLED, `order.confirmed`, `cart.item.added`) and every other "once" check (`notificationRepository.hasLogFor`); what re-enters each                                                                                                                                                                   | `f1d4597`                            | — (PLACED and CANCELLED happen once, PAYMENT_FAILED is keyed by version, SHIPPED and OUT_FOR_DELIVERY by the parcel's step, DELIVERED by A-205's history read, CONFIRMED is never re-entered)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 6 (A-206: paging that skips or repeats) | Every Prisma `cursor`/`skip` and SQL `OFFSET` in `backend/src`; every batch loop (`for (;;)`, `while`): `findIndexable`, `listPriceableIds`, `ndrRepository.listUnsettled`, `correctPaymentStatuses`, the retention purges' `(age, id)` keysets, the reaper, the listing reconciler, the sitemap                                                                                                                          | `7ccc7e2`                            | — (the sitemap's offset pages are one request each, not a batch job; the guest purges' compound keyset, `gte` plus the OR, is correct)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 7 (A-128: audit rows)                   | All ≈ 190 `auditService` call sites by file; Appendix E's 22 routes against today's code                                                                                                                                                                                                                                                                                                                                  | list only (Part H)                   | §7 below                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

**Part B, the admin's pass 5 asks** (07C; the helper's branch `p45-basks` landed rebased onto `phase45`):

| Id    | Closed by | Test that failed without the fix                                                                                                                                                                                                                                                                                                           | Notes                                                                                                                                                                              |
| ----- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| BC-65 | `f7874ec` | tests/fulfilment-provider.test.ts: 2 (the draft's answer missed 17 `ShipmentDto` fields: `orderNumber`, `package`, `version`, the courier ids and status code, the pickup point's code and token, label and manifest ids, `lastSyncedAt`, the items' and events' `id`, the events' courier words; OpenAPI `Shipment` named 9 of 41 fields) | admin ask shipment-dto. Every admin parcel answer parsed by the strict shared schema: list, read, draft, one-dialog booking, AWB, pickup, status, sync, cancel, an order's parcels |
| BC-66 | `b91311e` | tests/fulfilment-provider.test.ts: 2 (rows lacked `shipmentNumber`, `orderNumber`, `awbNumber`, `orderId`; no `NdrRecord` in OpenAPI)                                                                                                                                                                                                      | admin ask ndr-dto; A-151's rule in the NDR module (no raw row leaves it); `orderId` added beside the deprecated `shipment`                                                         |
| A-218 | `55c5aa2` | `pricing-api.test.ts`: 1 (an uncovered pincode answered the new zone instead of REST_OF_INDIA)                                                                                                                                                                                                                                             | Found while fixing the zone-fallback comment (`a339d06`: the default zone is the active zone with the highest priority; no document stated the old comment's rule)                 |

The other small fixes of 07C: TRANSFER_FAILED's attention reason ends its sentence once (`a07a967`; `payments-admin.test.ts`: 1), and so do REVERSAL_FAILED, WEBHOOK_FAILED and FOLLOW_UP_FAILING (`455b97c`; the same file: 1); the pincode-range order is proven by A-152's test (`pricing-api.test.ts`, "resolves overlapping ranges deterministically: the narrowest, then the newest"), nothing added.

**Part C** - returns, refunds, documents (items done early, while Part A's helpers ran, are listed
here first):

| Id                                | Closed by                                             | Test that failed without the fix                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------------------- | ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A-183                             | `6406e17`                                             | `orders-api.test.ts`: 1 (a COD placement logged only ORDER_PLACED, which says the order will be confirmed once the payment is settled, and no confirmation)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Sibling fixed with it: a COD placement no longer sends ORDER_PLACED. The template ships create-only in migration `20261208125000_cod_confirmation_template` (DB_MIGRATION_PLAN 4y), because a deploy never runs the seed; `{{amountDue}}` joins the order tokens                                                                                                                                                                                                                                                                                                                 |
| A-047                             | `ab3cb16`, `0354807`                                  | returns-admin.test.ts: 4 (no route: 404), returns.test.ts: 1 (staff raised a late return without saying so), allowed-actions.test.ts: 15 (RAISE_RETURN never listed), orders-api.test.ts: 1 (RETURN_REQUESTED set by hand)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | raise route keyed, audited in the transaction, works with customer returns off; the window binds staff unless `outsideWindow` (lead decision 1); pickup (`2b26d3e`) and cancel (`87a8da2`) complete the staff process (D2)                                                                                                                                                                                                                                                                                                                                                       |
| A-081                             | `ae5375f`, `d9618da`                                  | returns.test.ts: 3 (no lock: two raises both took the last unit; order move outside the step) + 5 (undelivered units, refunded units, fresh window, CONFIRMED with a partial refund, unapproved units held)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | the order row is locked first in every return step; previews come from the refund calculator (`4b446e6`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| A-186                             | `4b446e6`                                             | returns.test.ts: 4 (per-unit rounding: 1,725,036 vs 1,716,672; seeded generator `mulberry32(0xa186)` over lines whose totals do not divide)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `priceRefund` is the one pricing function for the return's raise, approval and refund                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| A-048                             | `7a6b5e8`                                             | returns.test.ts: 5 (order stayed RETURN_REQUESTED/DELIVERED after completion; completion committed without the order's move)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | RETURNED edge in the order table, compare-and-set with history and audit in the completion's transaction; `paymentStatus` moves with the refunds; RETURNED → RETURN_REQUESTED for a further return                                                                                                                                                                                                                                                                                                                                                                               |
| A-165                             | `e7fd0e0`, `3e9c85c`                                  | refund-execution.test.ts: 1 (restockedAt set though a line failed) + 1 (restocked units read 0 for a refund the previous release marked)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `RefundItem.restockedQty` (migration with backfill); `REFUND_NOT_RESTOCKED` attention kind; reconciliation `restocks` step                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| A-186                             | `be88dd1`                                             | returns.test.ts: 2 (two and three open returns each priced alone: case 0 asked 2,123,764 and was refunded 2,123,772; a refund for 2 of 3 approved units said nothing)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | review R-1 of p45-c123: `withHeldReturns` in the raise, the approval and the completion's refund; a refund that cannot be what was approved is re-priced with words, never refused (decision 1); property test refund-calculator.test.ts over 400 seeded engine-priced orders                                                                                                                                                                                                                                                                                                    |
| A-048                             | `5fde0d8`, `c904e38`                                  | orders-api.test.ts: 2 (DELIVERED listed and accepted by hand with a return open; a raise racing the change on MySQL left the order DELIVERED with a return open), returns-admin.test.ts: 3 ("{B} completed" shown to the shopper after B was rejected / cancelled; "No returns outstanding")                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | review F1 and R-2 of p45-c123: 409 RETURN_OPEN checked after the change's compare-and-set took the order's row; the timeline entry names what the step did, shown only for raised and completed                                                                                                                                                                                                                                                                                                                                                                                  |
| A-200 (class, D2)                 | `43a4144`                                             | customer-returns.test.ts: 1 (the flag-gated POST answered the 22-key staff DTO with pickupBy, rejectedReason, inspectionNote)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | review R-3 of p45-c123: the shopper's own return routes answer `ShopperReturnDto`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| BC-65 (sibling: ReturnRequestDto) | `aabad1c`                                             | returns-admin.test.ts: 2 (OpenAPI documented 6 of the type's 31 fields; the raise's answer failed the strict schema with 9 issues)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | every admin return answer is the shared `ReturnRequestDto`, `returnRequestDtoSchema` its strict twin; closes the c123 report's F3; the admin order detail has no returns (decision 2)                                                                                                                                                                                                                                                                                                                                                                                            |
| A-219                             | `1b65de5`                                             | `returns.test.ts`: 2 (a refund by hand of a unit an open return held was accepted; `REFUND` was offered while every unit left was held)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | found by the helper fixing the C1 – C3 review (S-1); the lead's call: refuse, never count held units as gone (`returnHoldings`, shared by the return and refund services; the preview answers the same). Two A-186 tests read their price oracle before raising the return; their assertions are unchanged                                                                                                                                                                                                                                                                       |
| A-200 (landing)                   | `7d99e79`                                             | `orders-api.test.ts`: 1 (the shopper's "raised" and "completed" timeline entries came back without their notes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | c123 replaced the raise's own transition, which A-200 marked, with `followReturnsIn`: the entries a shopper is shown carry the shop's words                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| A-079                             | `c3ca36e`, `b5854d0`, `22dddda`, `0fcadd2`, `8a66d95` | `c3ca36e`: `documents.test.ts` 8 (two issues at once made two tax invoices, with and without the order lock; a failed insert burnt a number; a storage failure after the allocation lost the issue and its number, so the pending-document download, its 503, the render race and the frozen seller could not run) and `concurrency-numbering.test.ts` 1 (no allocation inside a caller's transaction: 10 of 10 failed). `b5854d0`: `documents.test.ts` 3 (two credit notes at once: the loser failed after taking a number; a failed insert burnt one; a storage failure lost the issue). `22dddda`: `documents.test.ts` 1 (the invoice service opened its own Prisma client). `0fcadd2`: `documents.test.ts` 1 (no backfill). `8a66d95`: `documents.test.ts` 1 (three CREATE audit rows for one invoice) | `OrderDocument.taxInvoiceOrderId` unique; number by one atomic increment in the issuing transaction; PDF from `dataJson` after the commit (`document.render`), email `notification.invoice`; migration `20261209213200_tax_invoice_once` (renamed at landing) with post-deploy `npm run documents:backfill-invoice-keys`; sibling R1 reads and the issue's audit row fixed; order-number CAS, shipment/return numbers and the ledger's direct reads listed, not fixed                                                                                                            |
| BC-68                             | `04a5c0b`                                             | `documents.test.ts`: 2 (the invoice's answer had no `refundId`; the shopper's document rows lacked the key the shared type declares)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | admin ask order-document-refundId; `refundId` on every answer that maps a document (the issue and credit-note answers, the admin and shopper lists), the refund's id on a credit note and null otherwise; OpenAPI `OrderDocument.refundId`                                                                                                                                                                                                                                                                                                                                       |
| A-079 (c4-fix)                    | `6be776f`, `5b57c54`, `e0f6a44`                       | `6be776f`: `documents.test.ts` 3 (with two legacy tax invoices, a repeat of the issue, the shopper's download and a credit note's invoice took the later); `5b57c54`: `concurrency-numbering.test.ts` 1 (a waiting issue died with MySQL 1213 when the issue holding a new series' first number rolled back, 2 of 2 runs; the existing in-transaction test flaked on it, 8 of 10 operations once)                                                                                                                                                                                                                                                                                                                                                                                                          | c4's decision 6 made consistent: the order's invoice is its keyed one, else its earliest, in every read (`ITS_INVOICE_FIRST`); a new series is created before the issuing transaction (`documentSequenceRepository.ensure`, as `codGuardRepository.ensure`); the ledger's pick (orders module) listed, not fixed; `513feeb` (the backfill listed an order's keyed later invoice first) reverted by `55a6bdd`: the lead chose c4's decision 2 (b) instead, `e0f6a44`: the backfill moves a key on a later invoice to the earliest (`documents.test.ts`: 2, `moved` and the fence) |
| BC-77                             | `748e84c`                                             | `documents.test.ts`: 1 (the shopper's own credit note answered 404: no route)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | the storefront's credit-note ask (its D97), placed with C4 by the lead: `GET /api/v1/me/orders/{orderNumber}/documents/{documentId}`, any document of the shopper's own order by the id its list answers; 404 for anything else, 401 signed out, 503 `DOCUMENT_NOT_READY` as the invoice download                                                                                                                                                                                                                                                                                |

C1 – C3 landed from the helpers' branch `p45-c123` (`refs/backup/p45-c123-pre-resume` keeps its tip before the landing, `3dbca5f`; `refs/backup/p45-c123-pre-rebase` its tip before its first rebase, `c3da08a`), rebased onto `phase45` with a typecheck on every commit. Part B's S1 for return steps (the B1 – B4 report: the order's move ran in a transaction of its own) is closed by `ae5375f` and `7a6b5e8`. Owner decision O1: the brief's offline COD refund test was not needed; `cda42ab` proves an online order taken back and refunded to source, end to end (test only), and `839f274` gives two generated-order property tests 120 s under a loaded suite (test only). The lead's calls: the window binds staff too, unless they raise a late return on purpose (`outsideWindow: true`, audited as a WARNING); a return's refund that cannot be what was approved is re-priced with words, never refused; a refund by hand refuses a held unit rather than counting it as gone (A-219); the admin order detail carries no returns (`GET /api/v1/admin/returns?orderNumber=` lists them; three more reads on `ADMIN_ORDER_DETAIL` were not worth it). c123's F2 is A-208 (Phase 6); its F5 (a refund's restock of an archived variant stays on the attention queue until the variant is restored) is intended, and the attention entry's words say so; its F4 and the S-1 sibling are A-221.

C4 landed from the helpers' branch `p45-c4-2` (`refs/backup/p45-c4-2-pre-resume` keeps its tip before the landing, `acc4aab`), rebased onto `phase45` with a typecheck on every commit; its migration is renamed `20261211163800_tax_invoice_once` (`1fada2b`) and its `.http` steps follow the shipping settings' (`c7200e5`). The lead's calls on c4's decisions: a nullable `checksum` with the rollback drain, the issue storing the PDF itself after the commit, and the CREATE audit row in the issue's transaction (`8a66d95`) are accepted; the deadlock fix `5b57c54` is accepted (a real production deadlock, proven failing-first, in the shape `codGuardRepository.ensure` already uses); for an order whose key sits on its later invoice, (b): the backfill moves the key to the earliest (`e0f6a44`) and `513feeb` is reverted (`55a6bdd`), so the keyed invoice is the earliest everywhere once the backfill has run, which is what the admin's words ("cancel the later one") and the ledger's check (`ledgerIntegrity.service.ts`, the earliest) already say. Listed by the helpers, not fixed: order numbers are taken outside the placement's transaction (a failed placement leaves a gap; not a statutory series, PROJECT_CONTEXT §34 guarantee 6); parcel and return numbers likewise, by design; the ledger's direct Prisma reads (R1, read-only, the orders module, A-139's class); upserts inside transactions that can roll back while others wait (`product.admin.service.ts`, `bulkAction.service.ts`, `attribute.admin.service.ts`, `role.repository.ts`, `slugRedirect.service.ts`, `cart.repository.ts`, `searchAnalytics.repository.ts`: rare pairs, a deadlock answers 409 `WRITE_CONFLICT` to retry); the shopper's and the admin's document lists show both of a legacy order's invoices (an `isOrderInvoice` flag would tell them apart: not asked for); audit rows written after their write's transaction (A-128, Part H). A-222 is the helper's latent finding.

**Part D** - security and accounts (items done early, while Part A's helpers ran, are listed here
first):

| Id                           | Closed by                                                                                                                                                | Test that failed without the fix                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A-020 (D5, ADM-45)           | `c5fc753`, `86dba3f`, `894817c`, `77be6e0`, `6060b26`, `6420ba3`, `91d57a7`, `ea5d8a8`, `d124779`, `0b15209`, `0f01162`, `338ecdf`, `bc2efde`, `f89802e` | `sign-in-throttle.test.ts`: 13 + 3 + 3 + 2 + 3 + 3 + 1 + 1 + 5 (an account locked for everyone by one stranger's failures, and its sessions refused; no alarm; codes budgeted per destination; no staff view or clear; no operator command; codes counted, not claimed: 10 parallel sends for one number sent 10; the resend cooldown passed 10 at once; an ORDER_MANAGER saw an admin's alarm; two spellings of one number told whether an account existed); `retention.test.ts`: 1 + 1 (OtpSendGuard and SignInThrottle never purged); `auth-admin.test.ts` 1, `rate-limit-credentials.test.ts` 4 + 2, `auth-customer.test.ts` 1, `env-validation.test.ts` 2, `error-handler.test.ts` 1 (a 429 without `Retry-After`) | Lead decision D5 in full: per account and client, the decision and the count one predicated UPDATE (50 at once: 5 OK / 45 REFUSED); no account-wide lock and no identifier-only sign-in bucket; the many-clients alarm; per-requester code budgets claimed under `OtpSendGuard` row locks, READ COMMITTED (S3; REPEATABLE READ deadlocked 16 of 20 unrelated sends, A-204); attention entries by permission; the purge (A-114); identifiers normalised once (the review's V1). Migrations `20261209211400`, `20261209211500`. Not fixed: A-203 (Phase 7), A-060 (Phase 7)                                                                                              |
| A-178 (UX-77)                | `ab9ebcb`                                                                                                                                                | `auth-admin.test.ts`: 1 (a session that renewed was dated from its renewal and had no last use and no device; logout-all answered 3 for two sessions, counting token rows)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Both realms name a device from the User-Agent when the client sends none (`backend/src/utils/deviceLabel.ts`, table-tested in `device-label.test.ts`); the admin list's dead `listFamilies` is gone                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| A-212                        | `e4995e1`, `e063ed0`                                                                                                                                     | `auth-customer.test.ts`: 1 (an email and a phone proof of one unproven account at once both answered `claimed: true` on it)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `customerRepository.claimUnproven`: compare-and-set on the row's own columns, the sessions' revocation and the audit row in its transaction, the winner's session issued after it; the loser re-reads and gets its own account; 409 `WRITE_CONFLICT` after three changed readings (`e063ed0` pins it)                                                                                                                                                                                                                                                                                                                                                                  |
| A-212 (class)                | `d5dbce0`, `2c170f5`                                                                                                                                     | `auth-customer.test.ts`: 1 (the detach wiped the holder's new proven number); `auth-account.test.ts`: 1 + `auth-admin.test.ts`: 2 (one reset link and one invite each set two passwords; an invitee disabled while accepting became ACTIVE)                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | The detach predicated (`releaseUnproven`); links spent by compare-and-set before they set anything (`verificationTokenRepository.claim` replaces `consume`), both realms and the email confirmation; an invite activates only from INVITED (`activateInvited`)                                                                                                                                                                                                                                                                                                                                                                                                         |
| BC-76                        | `c8ad8c9`, `4fc2566`                                                                                                                                     | `auth-account.test.ts`: 2 (422 `currentPassword` Required for a first password and for a change without one) + 1 (two first passwords at once: `[200, 200]`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | The storefront's D96. `customerChangePasswordSchema` additive, `changePasswordSchema` unchanged; the 401 for a missing current password is not counted by the sign-in throttle; the first password predicated on `passwordHash IS NULL`                                                                                                                                                                                                                                                                                                                                                                                                                                |
| BC-76 (class)                | `509f080`, `40bb912`                                                                                                                                     | `auth-account.test.ts`: 1, `auth-admin.test.ts`: 1 (two changes proving one password at once: `[200, 200]`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Both realms write a changed password only over the hash just proven; the loser's 401 on `currentPassword` is not counted                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| A-021                        | `737f3f7`, `cb04868`, `96e4520`, `1ab5ca7`                                                                                                               | `app-security.test.ts`: 3 (admin route answered `WEB_ORIGIN` with ACAO, preflight 204, admin origin on `/auth/login`); `env-validation.test.ts`: 3 (.env.example one origin per realm, :3101 answered on `/admin` under the stack's `CORS_ORIGINS`, contradictions booted); `auth-admin.test.ts`: 1 (CSRF cookie took the domain); `production-secrets.test.ts`: 1 (local, http, `*`, unset origin accepted)                                                                                                                                                                                                                                                                                                            | Per-realm lists; the admin's four storefront reads allowed; `CORS_ORIGINS` narrows; contradictions refused at boot, local/http only by check:production; no migration; AG item: dev-data.mjs                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| A-021 (class)                | `f9ef5dd`                                                                                                                                                | `env-validation.test.ts`: 1 (parent-domain `ADMIN_COOKIE_DOMAIN` booted)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | A same-origin request through a host's own `/api` proxy carries no Origin header, so only the cookie's scope protects it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| A-182                        | `4d3c12b`, `8798769`                                                                                                                                     | `pricing-api.test.ts`: 4 (`Math.random` codes, no redraw or atomicity); `auth-customer.test.ts`: 2 (4-byte code, no redraw)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | One transaction per batch, written in index order (unordered writes deadlocked 2/3); 5 draws per coupon code; referral codes 3 draws; VARCHAR(191) column fits, no migration                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| A-223                        | `af99eaf`                                                                                                                                                | `auth-account.test.ts`: 2, `auth-admin.test.ts`: 2, `admin-backend-findings.test.ts`: 1 (with the sessions' end failing once, a change, a reset and an admin's set password kept the new password: the old one answered 401)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Found by the helper for A-212 and BC-76 (dmisc); fixed by the lead: the customer's and the admin's change and reset, an invite's acceptance and the admin's set password end the sessions in the password write's own transaction (`refreshTokenRepository.revokeAllForPrincipal` takes it); the sign-in throttle's clean-up stays after the commit                                                                                                                                                                                                                                                                                                                    |
| A-179 (D6, lead decision D8) | `085f28d`, `9dfe63f`, `efe45e1`                                                                                                                          | `enquiry-erasure.test.ts`: 1 + 1 + 3 (a CLOSED and a SPAM enquiry kept the person after the account closed; closing an enquiry of a closed account kept them; enquiries closed 24 months ago kept them - the purge had no enquiry step); the S3 interleaving test fails with the account-row lock removed (the enquiry closed during the closure keeps the person)                                                                                                                                                                                                                                                                                                                                                      | Anonymised, never deleted: `[removed]` in name, email, phone, company, message and note; details, account link, IP and browser cleared; product, status and dates kept. Closure deletes the search history (a typed query may name the person). The close path locks the account row (FOR SHARE) before the enquiry, as closure locks it first (S3). The purge step reports `anonymised`, never `deleted`; one enquiry's failure never fails its batch (`PartialBatchError`). Migration `20261211174900_enquiry_erasure`. Left as they are: earlier AuditLog `actorEmail` and profile diffs (statutory, sibling S-9), NotificationLog and LoginAttempt (A-114's purge) |
| BC-61 (UX-66)                | `3db5fae`                                                                                                                                                | `admin-customers.test.ts`: 1 (a middle part of a name found nobody)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | A leading-wildcard scan bounded by the page; the index is Phase 6's (new finding, §10)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| BC-50 (UX-15)                | `d35ff5a`                                                                                                                                                | `pricing-admin-coverage.test.ts`: 1 (members answered no name, email, phone or status)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | One query for the names of the page (equal query counts for 1 and 5 members); route documented, OpenAPI debt 136 → 135                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| BC-45 (ADM-38)               | `06a69de`, `6f8a9e7`, `93278cd`                                                                                                                          | `admin-customers.test.ts`: 1 + 1 + 1 (a block committed although its audit row could not be stored; no status-history route; no addresses, groups or wishlists routes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | S1: the status audit row commits with the change; the closure row names the status it left. Activation of a PENDING_VERIFICATION account (`settleProof`, p45-dmisc's file) writes no status-change row (S-8)                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

A-212 and BC-76 landed from the helper's branch `p45-dmisc` (`refs/backup/p45-dmisc-pre-resume` keeps its tip before the landing, `b9fff16`), rebased onto `phase45` with a typecheck on every commit. The races are forced, not left to timing: each test holds both requests after the read they decide from, on real MySQL (PROJECT_CONTEXT §34). The lead's calls: `WRITE_CONFLICT` joins the contention register (`backend/src/utils/conflictCodes.ts`: a proof whose account changed under it three times lost a race); a reset or invite link is spent before the password is written, as two statements (a crash between them leaves the link spent and the password unchanged: it fails closed, and the user asks for another link); the claim's re-read bound of 3 stands (`e063ed0` pins it, test only). Siblings looked at and left: the email or phone change (the unique indexes arbitrate; a claimed holder's live access token is A-061), the email confirmation's binding and its unblocking of a BLOCKED account (A-063, Phase 7), the admin setting another admin's password (already under the super-admin lock). New findings: A-223 (Part D), A-224 and A-225 (Phase 8).

D2 and D3 landed from the helper's branch `p45-d23` (`refs/backup/p45-d23-pre-resume` keeps its tip before the landing, `10502b4`), rebased onto `phase45` with a typecheck on every commit (conflicts in README, `productionSecrets.ts`, two `.http` files and an import: both sides kept). The lead's calls: an origin in both realms, a `CORS_ORIGINS` entry no realm lists and an origin with a path or a trailing slash refuse to boot in every environment; localhost, `http:` and `*` are refused by `check:production` only, because the VPS runs loopback-only until the domain exists; a coupon batch is one transaction, all codes or none. Every existing `backend/.env` stays valid (its `CORS_ORIGINS` lists only `WEB_ORIGIN` and `ADMIN_ORIGIN`), and so do the local stack's (`stack.ps1` lists :3000, :7183, :7184, :3001 and :3101; the rate-limit stack :7186 alone), all inside the realm lists `.env.example` now carries; `env-validation.test.ts` proves both. The admin's `dev-data.mjs` sends an `Origin` on `POST /api/v1/enquiries` and is refused on a fresh stack: AG-5 (admin pass 6). The class-13 sweep (`Math.random`) found the coupon codes and the 32-bit referral codes, both fixed; retry and schedule jitter, number-allocation retry sleeps and the media revision salt are fine. Not fixed: an admin-chosen code (coupon, group, price list, rule, zone) is read before it is inserted, so a race ends in an honest 409 `DUPLICATE_RESOURCE` with `details.field`; a parent-domain `COOKIE_DOMAIN` is A-226.

D5 and D6 landed from the helper's branch `p45-d456` (`refs/backup/p45-d456-pre-resume` keeps its tip before the landing, `b1cdb35`), rebased onto `phase45` with a typecheck on every commit; its migration is renamed `20261211174900_enquiry_erasure`. The lead's calls, all the helper's: the enquiry retention is a step of `retention-purge` (the run reports `anonymised`, never in `deleted`), not a job kind of its own; anonymising writes one constant shape (`[removed]` in the name, email, phone, company, message and the staff note, also where they were empty; `anonymisedAt` says when); "closed" means CLOSED and SPAM; closure deletes the search history (a typed query can name the person); the status history is the audit log's rows, the block's now written in its transaction. No operator script for accounts closed before this release: production holds no customers yet. The members list stays the newest 500, unpaged, until H2 pages it (A-115). Siblings recorded: A-227 – A-232; the enquiry list's scan is in A-227; the members and redemptions caps in A-115 and A-151; the pricing controller's audit rows in A-128; `docs/api/11-admin-jobs.http`'s `complete` (the run says `unfinished`) is corrected here.

**Part H** - admin completeness and list quality (items done early, while Part A's helpers ran,
are listed here first):

| Id              | Closed by | Test that failed without the fix                                                                         | Notes                                                                                                                                                              |
| --------------- | --------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| BC-63 (UX-75)   | `81ba358` | `auth-admin.test.ts`: 1 (roles answered no `adminCount`)                                                 | Counted as the delete refusal counts holders                                                                                                                       |
| UX-75 (class 9) | `4231cd2` | `auth-admin.test.ts`: 1 (a role whose only holder was a deleted admin answered 409 `holders: 1` forever) | A soft-deleted admin keeps its role rows; holders are now the admins who still exist, and the role's delete cascades to the deleted admins' rows                   |
| BC-51 (UX-16)   | `867b7cf` | `notifications.test.ts`: 1 (log rows carried no `orderNumber`)                                           | Also sends `shipmentId`, which the shared DTO declared and the API never sent; the controller's direct repository calls (R1) moved into `notificationAdminService` |

---

## Appendix A — coverage of the requested audit areas

| Area asked for                                                                                                      | Where it is answered                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Layering, circular imports, god services, dead code, duplicated logic, unused exports and dependencies              | A-137, A-140, A-138, A-139, A-112; unused npm dependencies: none (every runtime dependency is imported; `@clearwood/shared` is used through the build's import rewrite) |
| State machines (order, payment, refund, fulfilment, shipment, cart, checkout, CMS publish, product publish)         | A-003, A-010, A-013 – A-017, A-029 – A-033, A-039, A-041 – A-044, A-048, A-052, A-077, A-078, A-087, A-092, A-093, A-098, A-101                                         |
| Illegal transitions, missing guards, non-atomic writes, races, idempotency, UTC, money rounding, GST and split math | A-003 – A-007, A-010, A-011, A-016 – A-018, A-027, A-034 – A-036, A-075, A-076, A-079, A-082, A-090                                                                     |
| Authentication: argon2, lockout, OTP brute force, refresh rotation and reuse, revocation                            | A-001, A-002, A-019, A-020, A-060 – A-063, A-072; verified controls in Appendix H                                                                                       |
| Authorization: RBAC on every admin route, IDOR on customer routes                                                   | A-009, A-021; RBAC and object-level checks verified route by route (Appendix H)                                                                                         |
| CSRF, cookies, CORS, helmet/CSP, rate limits                                                                        | A-019, A-021, A-058, A-066, A-068; verified controls in Appendix H                                                                                                      |
| Input size limits, uploads (magic bytes, size, image bombs), SSRF                                                   | A-024, A-025, A-064, A-065, A-073, A-097; SSRF: no user- or admin-supplied URL is fetched server-side (Appendix H)                                                      |
| Mass assignment, SQL safety, secrets in logs, error leakage, dependency vulnerabilities                             | A-006, A-069, A-070, A-024, A-143, A-144; no `$queryRawUnsafe`, every raw statement is a tagged template, `Prisma.raw` only receives literals (Appendix H)              |
| Indexes vs queries (EXPLAIN of the top 30), N+1, unbounded queries, pagination limits                               | Appendix B; A-107 – A-113, A-115, A-122                                                                                                                                 |
| Missing FKs and unique constraints, soft-delete leaks, migration safety, seed idempotency                           | A-117, A-118, A-105, A-119, A-008, A-121                                                                                                                                |
| Timeouts and retries on outbound calls, background jobs, graceful shutdown, Redis/MySQL failure                     | Appendices C and D; A-011, A-028, A-045, A-053, A-054, A-114, A-124, A-129 – A-133                                                                                      |
| Structured logs with traceId, PII-free request logging, metrics, health vs readiness, admin audit log               | A-070, A-125, A-126, A-127, A-128, Appendix E                                                                                                                           |
| Envelope, error codes, pagination meta, OpenAPI coverage, `.http` docs                                              | A-115, A-148 – A-150, A-154 – A-156                                                                                                                                     |
| Client integration: every endpoint both clients call; missing, mis-shaped or undocumented routes                    | Appendix F; A-058, A-059, A-102 – A-104, A-147, A-151, A-153, A-157                                                                                                     |

---

## Appendix B — the 30 hottest statements (EXPLAIN, MySQL 8.0.46, seeded data)

Rows are the optimizer's estimates on the seeded database (377 products, 288 variants, 5,747 audit rows,
1,781 refresh tokens). Small tables often get a full scan by choice; a "missing index" verdict is given
only where no index is usable at any size (`possible_keys` NULL) or an A/B `EXPLAIN ANALYZE` proves it.

| #   | Purpose                                                        | Code                                                                                         | Plan                                                                                                                                                     | Verdict                                                                               |
| --- | -------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| 1   | Storefront listing page                                        | `repositories/listing.repository.ts:243-252`                                                 | range on `Product(status, publishedAt)`, FirstMatch semi-join to ProductCategory, eq_ref to the index and stat tables, filesort on the computed sort key | OK — the sort key is an expression over joins (§44, measured to 50k)                  |
| 2   | Listing facets                                                 | `listing.repository.ts:319-337`, `:299-305`                                                  | same filter, temporary table for the GROUP BY                                                                                                            | OK                                                                                    |
| 3   | Card by slug (PDP, batch)                                      | `repositories/storefront.repository.ts:355-360`                                              | const on `Product_slug_key`                                                                                                                              | OK per statement; 11 statements per call (A-110)                                      |
| 4   | PDP detail                                                     | `storefront.repository.ts:242-244`                                                           | ref on variant and option-value indexes                                                                                                                  | OK                                                                                    |
| 5   | Cards for a page of ids                                        | `storefront.repository.ts:343-348`                                                           | range on PRIMARY, ProductMedia via `productId_primaryMark`                                                                                               | OK                                                                                    |
| 6   | Cart by owner key                                              | `repositories/cart.repository.ts:27-29`                                                      | const on `Cart_activeOwnerKey_key`                                                                                                                       | OK                                                                                    |
| 7   | Pricing context products                                       | `modules/pricing/pricingContext.loader.ts:302-330`                                           | range on PRIMARY and the category/variant keys                                                                                                           | OK                                                                                    |
| 8   | Candidate price adjustments                                    | `pricingContext.loader.ts:566-591`                                                           | ALL (34 rows): the `categoryId IN` and `variantId IN` arms have no index                                                                                 | small admin table; add `PriceAdjustment[categoryId]`, `[variantId]` when it grows     |
| 9   | `isFirstOrder`                                                 | `pricingContext.loader.ts:680-686`                                                           | ref on `CouponRedemption_status_idx` only                                                                                                                | add `CouponRedemption[customerId, status]` (A-108); predicate wrong (A-005)           |
| 10  | Search candidate window                                        | `repositories/searchDocument.repository.ts:76-83`                                            | ALL + filesort (LIMIT 2000 above the table size)                                                                                                         | OK at this size (§46)                                                                 |
| 11  | Suggest: popular past queries                                  | `repositories/searchAnalytics.repository.ts:104-115`                                         | range on `(normalizedQuery, createdAt)`, temporary + filesort                                                                                            | covering `SearchQueryLog[hasResults, normalizedQuery, createdAt]` + retention (A-114) |
| 12  | Category tree and subtree                                      | `repositories/category.repository.ts:55-60`; `storefront.repository.ts:363-373`              | ref / range on `Category_path_idx`                                                                                                                       | OK (cached)                                                                           |
| 13  | Category product counts                                        | `repositories/product.repository.ts:195-203`                                                 | range on `Product_status_publishedAt_idx`                                                                                                                | OK                                                                                    |
| 14  | Refresh token by hash; admin session load                      | `repositories/refreshToken.repository.ts:9-11`; `repositories/adminUser.repository.ts:18-20` | const                                                                                                                                                    | OK                                                                                    |
| 15  | Customer by email/phone; active OTP challenge                  | `repositories/customer.repository.ts:12-18`; `repositories/otpChallenge.repository.ts:8-13`  | const / ref                                                                                                                                              | OK                                                                                    |
| 16  | Order by number                                                | `repositories/order.repository.ts:26-28`                                                     | const on `Order_orderNumber_key` (the duplicate `Order_orderNumber_idx` is also listed)                                                                  | OK; drop the duplicate (A-109)                                                        |
| 17  | **Payment by provider order id** (verify, three webhook paths) | `repositories/payment.repository.ts:23-29`                                                   | **ALL, `possible_keys` NULL**, filesort                                                                                                                  | **missing index** `Payment[providerOrderId]` (A-108)                                  |
| 18  | Payments by order                                              | `payment.repository.ts:31-37`                                                                | ref on `(orderId, attemptNumber)`                                                                                                                        | OK                                                                                    |
| 19  | Shipments by order                                             | `repositories/shipment.repository.ts:59-65`                                                  | ref on `Shipment_orderId_idx`                                                                                                                            | OK                                                                                    |
| 20  | Inventory ledger by variant                                    | `modules/catalog-admin/inventory.service.ts:385-389`                                         | ref, backward index scan, no sort                                                                                                                        | OK                                                                                    |
| 21  | Admin orders list                                              | `order.repository.ts:148-156`                                                                | index scan + filesort (`createdAt DESC, id ASC`)                                                                                                         | `Order[createdAt]` + same-direction tie-break (A-107, A-109); N+1 (A-111)             |
| 22  | Admin products list                                            | `product.repository.ts:316-326`                                                              | ALL + filesort                                                                                                                                           | `Product[deletedAt, updatedAt]` (A-109)                                               |
| 23  | Admin audit log                                                | `repositories/auditLog.repository.ts:35-42`                                                  | **ALL, 5,750 rows, filesort, 5.3 ms**; with `id DESC`: reverse index scan, 25 rows, 0.05 ms                                                              | fix the tie-break (A-107)                                                             |
| 24  | Admin webhook events                                           | `payment.repository.ts:427-434`                                                              | ALL + filesort                                                                                                                                           | `WebhookEvent[receivedAt]` (A-109)                                                    |
| 25  | Admin notification log                                         | `repositories/document.repository.ts:141-148`                                                | ALL + filesort                                                                                                                                           | `NotificationLog[createdAt]`, `[status, createdAt]` (A-109)                           |
| 26  | Admin enquiries                                                | `repositories/enquiry.repository.ts:61-68`                                                   | ALL + filesort                                                                                                                                           | `Enquiry[deletedAt, createdAt]` (A-109)                                               |
| 27  | Hold sweep and orphan count                                    | `order.repository.ts:162-169`, `:277-279`, `:298-305`                                        | range on `(status, expiresAt)`, using index                                                                                                              | OK — but nothing schedules it (A-028)                                                 |
| 28  | Checkout-session and cart sweeps                               | `order.repository.ts:333-338`; `cart.repository.ts:200-206`                                  | range, using index                                                                                                                                       | OK; unscheduled (A-028), starvation (A-116)                                           |
| 29  | Idempotency key; maintenance lease                             | `middleware/idempotency.ts:66-68`; `repositories/maintenanceTask.repository.ts:52-58`        | const                                                                                                                                                    | OK (race A-003, retention A-114)                                                      |
| 30  | **Slug redirect lookup** (public resolve, up to 3 hops)        | `searchAnalytics.repository.ts:218-220`                                                      | **ALL, `possible_keys` NULL**                                                                                                                            | **missing index** `SlugRedirect[fromSlug]` (A-108)                                    |

Also examined: report queries (full scans of OrderItem, PaymentTransfer, TransferReversal and Refund by
`createdAt`, A-109); the listing reconciler's per-pass scans (A-122); the admin session list (ALL over
1,383 rows because one admin owns 1,620 tokens, A-113, A-114); the tracking poller (ALL, A-109).
Schema, migrations and `information_schema` agree exactly: 0 index and 0 column differences across
1,690 scalar fields; 7 migrations applied; the three CHECK constraints present; 46 `utf8mb4_bin` columns.

---

## Appendix C — outbound calls

| Call                       | Code                                                                            | Timeout                                                                                                                     | Retries                                                                                                                    | Safe retries only? | Circuit breaker         | A hang does                                                                                                            |
| -------------------------- | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------ | ----------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| MySQL (Prisma)             | `config/prisma.ts:19-25`; pool in `DATABASE_URL`                                | connect ~5 s, pool wait 20 s, no statement timeout; interactive transactions 2 s/5 s except `listingIndex.repository.ts:67` | none (P2034 → 409)                                                                                                         | n/a                | none                    | waits up to 20 s, then 400 (A-053); `/ready` has no deadline (A-127)                                                   |
| Redis (cache and limiters) | `drivers/cache/redis.connection.ts:31-37`                                       | connect 2 s, command 500 ms                                                                                                 | no per-command retry; linear reconnect back-off, no jitter                                                                 | n/a                | while disconnected only | up to 500 ms per command, 1.5 s per `wrap` miss (A-130)                                                                |
| Razorpay (LATENT)          | `drivers/payment/razorpay.payment.driver.ts`                                    | 15 s per attempt incl. body                                                                                                 | **(Phase 3)** only an error before the request reached Razorpay is retried; anything else is UNKNOWN and read back (A-011) | yes                | none                    | one bounded call in a request (place, verify); the rest runs in the worker (A-033, A-029); the request budget is A-132 |
| Shiprocket (LATENT)        | `drivers/shipping/shiprocket.shipping.driver.UNVERIFIED.ts:106-125`, `:306-384` | 20 s per attempt                                                                                                            | 2 retries + one re-login, no jitter, no `Retry-After`                                                                      | **no** (A-045)     | none                    | ~81 s inside an admin request                                                                                          |
| Storefront revalidation    | `services/storefrontRevalidation.service.ts:42-58`                              | 3 s                                                                                                                         | none (logged and dropped)                                                                                                  | n/a                | none                    | nothing for the request; pending tags lost at shutdown (A-124)                                                         |
| AWS S3 (LATENT)            | `drivers/storage/s3.storage.ts:54-71`                                           | **none configured**                                                                                                         | SDK standard, 3 attempts                                                                                                   | yes                | none                    | an upload can hang indefinitely (A-133)                                                                                |
| Local disk                 | `drivers/storage/local.storage.ts:45`                                           | none                                                                                                                        | none                                                                                                                       | n/a                | n/a                     | a failure leaves a ghost row (A-055)                                                                                   |
| SMTP / SMS (stubs)         | `drivers/mail/index.ts:13-14`, `drivers/otp/index.ts:13-15`                     | n/a — selecting them throws at boot (A-134)                                                                                 |                                                                                                                            |                    |                         | sends are awaited inline, so the real drivers need timeouts                                                            |
| Meilisearch (stub)         | `drivers/search/index.ts:23-25`                                                 | no network call                                                                                                             |                                                                                                                            |                    |                         | boots, then every search answers 503 (A-134)                                                                           |

No `$transaction` callback (22 interactive, 44 in total) makes an outbound call, emits an event, drops a
cache or dispatches a notification: every side effect runs after the commit.

---

## Appendix D — background work

As audited (2026-12-04), with the rows Phase 3 changed brought up to date and marked **(Phase 3)**:
every scheduled job now runs in `clearwood-worker` on its `MaintenanceTask` lease, and web workers
run no timers (A-028; the job table is in `docs/SYSTEM_DESIGN.md` §1).

| Job                                                                        | Trigger                                                                                                                                                             | Coordination across PM2 workers                                         | Crash safety                                                                                                         | Retry / dead letter                                                                               |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Listing reconciler                                                         | **(Phase 3)** the `listing-index` job in the worker, or `npm run listing:reconcile`                                                                                 | MySQL lease by compare-and-set                                          | 300 s lease; watermark moves only on completion                                                                      | next run; the run's result and error on its job row                                               |
| Catalog event listeners                                                    | in-process bus (`events/catalogEvents.ts:53-64`)                                                                                                                    | none                                                                    | lost on crash or deploy; not drained at shutdown (A-124, A-129)                                                      | none                                                                                              |
| Category recount                                                           | coalesced per process                                                                                                                                               | none (reconciler is the backstop)                                       | n/a                                                                                                                  | via the reconciler                                                                                |
| Storefront revalidation                                                    | per-process debounce                                                                                                                                                | none                                                                    | pending tags lost at shutdown                                                                                        | none                                                                                              |
| Redis invalidation replay                                                  | per process                                                                                                                                                         | none (in-memory set, A-131)                                             | lost on restart                                                                                                      | yes                                                                                               |
| Payment reconciliation and refund verification                             | **(Phase 3)** the `payment-reconciliation` (5 min) and `refund-verification` (2 min) jobs; the admin's reconcile takes the same lease                               | the job lease; each refund claimed (A-034)                              | the lease expires; every step predicated                                                                             | next run; what a run cannot settle is on the attention queue (A-040)                              |
| Hold expiry                                                                | **(Phase 3)** the `checkout-session-expiry` job; an unpaid order expires only through reconciliation, after Razorpay was asked (A-015); `expireStaleOrders` is gone | the job lease                                                           | one bounded UPDATE                                                                                                   | next run                                                                                          |
| Cart abandon/expire                                                        | **manual** `POST /admin/carts/cleanup`                                                                                                                              | none                                                                    | n/a                                                                                                                  | none (A-051, Phase 5)                                                                             |
| Popularity recompute                                                       | manual                                                                                                                                                              | none                                                                    | n/a                                                                                                                  | none (A-187, Phase 5)                                                                             |
| Full search reindex                                                        | manual, inline in the request                                                                                                                                       | **no lease**                                                            | clears first; a crash leaves search empty (A-054)                                                                    | none                                                                                              |
| Catalog import commit                                                      | manual, inline                                                                                                                                                      | none                                                                    | chunked; a crash leaves the job IMPORTING forever (A-114)                                                            | none                                                                                              |
| Razorpay webhook processing                                                | **(Phase 3)** stored and answered by the route; the `webhook-processing` job (10 s) processes it                                                                    | a lease per event (`processingLockedAt`), the same claim a replay makes | a dead processor's event is taken over after 5 minutes (A-033)                                                       | backoff 1, 4, 16 … min up to `WEBHOOK_MAX_ATTEMPTS`, then on the attention queue (WEBHOOK_FAILED) |
| Confirmation follow-ups: the sale, Route transfers, the confirmation email | **(Phase 3)** the `order-follow-up` job (15 s), and at once from the worker's own callers                                                                           | a lease per order (`followUpAt`)                                        | each step keyed on the order's state and re-runnable (A-029); transfers are intents read back by their notes (A-018) | backoff up to 6 h, then FOLLOW_UP_FAILING on the attention queue                                  |
| Notification dispatch                                                      | inline after commit; the confirmation email is a follow-up step **(Phase 3)**                                                                                       | n/a                                                                     | a QUEUED row is never re-sent                                                                                        | none                                                                                              |
| Stock consumption after confirmation                                       | **(Phase 3)** a follow-up step; reconciliation's `holds` step retries it                                                                                            | the follow-up lease                                                     | re-run until done (A-010, A-029)                                                                                     | STOCK_NOT_TAKEN on the attention queue                                                            |
| Housekeeping (idempotency keys, refresh tokens)                            | **never wired** (A-114)                                                                                                                                             | n/a                                                                     | n/a                                                                                                                  | n/a                                                                                               |
| Shipment tracking poll (`syncStale`)                                       | **never wired** (A-089)                                                                                                                                             | n/a                                                                     | n/a                                                                                                                  | n/a                                                                                               |

---

## Appendix E — admin writes with no audit row

All 211 admin `POST`/`PUT`/`PATCH`/`DELETE` routes were traced to their handlers (and up to three
service levels); 181 write an audit row, 7 are read-only POSTs (simulate, evaluate, split-simulate,
refund preview, matrix preview, page preview, collection-rule preview), 1 is token refresh (reuse is
audited). These 22 change data and write nothing (A-128):

| Route                                                                | Source                        | Changes                                                         |
| -------------------------------------------------------------------- | ----------------------------- | --------------------------------------------------------------- |
| `DELETE /admin/pricing/customer-groups/{id}/members`                 | `pricing.routes.ts:384`       | group membership (add is audited)                               |
| `POST /admin/pricing/shipping-pincodes`                              | `pricing.routes.ts:656`       | shipping charge mapping                                         |
| `DELETE /admin/pricing/shipping-pincodes/{id}`                       | `pricing.routes.ts:664`       | shipping charge mapping                                         |
| `POST /admin/pricing/shipping-pincode-ranges`                        | `pricing.routes.ts:672`       | shipping charge mapping                                         |
| `DELETE /admin/pricing/shipping-rates/{id}`                          | `pricing.routes.ts:641`       | shipping rate (money)                                           |
| `DELETE /admin/pricing/shipping-zones/{id}`                          | `pricing.routes.ts:600`       | shipping zone (money)                                           |
| `POST /admin/returns/{returnNumber}/reject`                          | `fulfilment.routes.ts:691`    | return and order status                                         |
| `POST /admin/returns/{returnNumber}/receive`                         | `fulfilment.routes.ts:699`    | return status (the actor is discarded, `return.service.ts:389`) |
| `POST /admin/shipments/{shipmentNumber}/pickup`                      | `fulfilment.routes.ts:619`    | courier pickup booking                                          |
| `POST /admin/shipments/{shipmentNumber}/sync`                        | `fulfilment.routes.ts:635`    | shipment and order status                                       |
| `POST /admin/catalog/products/{id}/variants/{variantId}/set-default` | `adminCatalog.routes.ts:1099` | default variant (card price)                                    |
| `POST /admin/catalog/products/{id}/variants/reorder`                 | `adminCatalog.routes.ts:1063` | variant order                                                   |
| `POST /admin/catalog/attributes/reorder`                             | `adminCatalog.routes.ts:791`  | attribute order                                                 |
| `POST /admin/carts/cleanup`                                          | `cart.routes.ts:629`          | bulk cart status                                                |
| `POST /admin/search/reindex`                                         | `storefront.routes.ts:704`    | clears the search index                                         |
| `POST /admin/search/popularity/recompute`                            | `storefront.routes.ts:735`    | sort order                                                      |
| `POST /admin/search/synonyms`                                        | `storefront.routes.ts:680`    | search behaviour                                                |
| `PATCH /admin/search/synonyms/{term}`                                | `storefront.routes.ts:688`    | search behaviour                                                |
| `DELETE /admin/search/synonyms/{term}`                               | `storefront.routes.ts:696`    | search behaviour                                                |
| `POST /admin/collections/{id}/evaluate`                              | `storefront.routes.ts:765`    | collection membership                                           |
| `POST /admin/collections/evaluate-all`                               | `storefront.routes.ts:758`    | every automatic collection                                      |
| `POST /admin/media/presign`                                          | `media.routes.ts:332`         | a credential to write to the bucket                             |

---

## Appendix F — client integration

**Route inventory.** 438 mounted routes (319 admin), no route registered twice; 266 documented in
OpenAPI + 172 in `docs/openapi-debt.json` = 438; no stale debt entry; 221 routes have a `.http` request.

| Client                                                                            | Routes called | OK  | Undocumented (in debt)          | Mis-shaped       | Missing |
| --------------------------------------------------------------------------------- | ------------- | --- | ------------------------------- | ---------------- | ------- |
| Storefront (`frontend_clearwood`, `src/lib/api/endpoints.ts` and call sites)      | 73            | 54  | 19                              | 0                | 0       |
| Admin (`admin_clearwood`, `src/lib/api/routes/*.ts` and `src/features/**/api.ts`) | 289           | 150 | 139 (the 2 mis-shaped included) | 2 (A-059, A-106) | 0       |

Every storefront registry entry's auth realm, CSRF and `Idempotency-Key` flags equal the inventory's.
The storefront's undocumented calls: `/auth/change-password`, `/auth/forgot-password`, `/auth/logout`,
`PATCH /auth/me`, `/auth/reset-password`, `DELETE /cart/coupon`, three `/cart/items/{lineId}/*` moves,
`/me/addresses` (create, read one, update, delete, default), wishlist item add, remove and
move-to-cart, wishlist share and unshare. The admin's undocumented calls are every catalog-admin and
pricing-admin route.

**Contract pins** (at audit time). Storefront pinned to `bf82c0b` (in sync). Admin pinned to `e37609f`: only
`shared/src/types/cart.ts` differs (`droppedCoupon`, additive, unused by the admin); route inventory and
debt list unchanged apart from source lines. The current pins, the re-pin steps and every contract
change since each pin: `docs/handoff/STOREFRONT.md` and `docs/handoff/ADMIN.md`.

**Cross-repo asks (BC, AG).** The one register is `docs/BC_REGISTER.md` (A-157): every ask with a
unique id, its owner repo, status, closing commit and phase. The storefront's D13 "BC-11" (export
the CMS DTOs) is BC-39 there. The table that stood here at audit time is in `dcd74fa:docs/AUDIT.md`.

---

## Appendix G — dependency advisories (`npm audit`, 2026-12-04)

| Package                                                                             | Severity                   | Path                                | Reachable from                                          | Item                                  |
| ----------------------------------------------------------------------------------- | -------------------------- | ----------------------------------- | ------------------------------------------------------- | ------------------------------------- |
| body-parser 1.20.8                                                                  | high                       | express                             | every JSON request, unauthenticated                     | A-024                                 |
| sharp 0.33.5                                                                        | high                       | direct                              | admin image uploads (GIF, SVG, AVIF accepted)           | A-024                                 |
| sanitize-html 2.17.7                                                                | moderate                   | direct                              | admin-authored CMS HTML                                 | A-024                                 |
| zod 3.25.76 (+ zod-to-openapi)                                                      | high                       | direct                              | every validated request; bounded by the 2 MB body limit | A-144                                 |
| markdown-it 15.0.2                                                                  | high                       | direct                              | admin-authored content                                  | A-144                                 |
| csv-parse 5.6.0                                                                     | moderate                   | direct                              | admin CSV import                                        | A-144                                 |
| qs 6.16.0                                                                           | moderate                   | express                             | `stringify` only — not reachable                        | A-144                                 |
| react-router(-dom) 6.30.6, axios → follow-redirects 1.16.0, postcss-selector-parser | high / moderate            | stale `frontend/*` lockfile entries | nothing in this repository                              | A-143                                 |
| vitest, vite, vite-node, @vitest/mocker, tinypool, esbuild                          | critical / high / moderate | development                         | test tooling                                            | A-144                                 |
| concurrently → shell-quote                                                          | critical                   | development                         | the root `dev` script                                   | A-056 (the script no longer needs it) |
| cross-spawn, source-map-js, typescript-eslint → minimatch                           | critical / high / moderate | development                         | lint and build tooling                                  | A-144                                 |
| prisma → @prisma/config → effect, deepmerge-ts                                      | high                       | development / deploy                | the Prisma CLI                                          | A-144                                 |

**Phases 4–5 triage (`npm audit --omit=dev`, 2026-12-08), before and after A-024.** 13 runtime
advisories before the upgrade, 10 after; none of the 10 is reachable through a path A-024 covers,
and each is A-144's (Phase 7).

| Package                                      | Installed → now                                                                        | Advisories                                                    | Severity | Reachable from a request                                                                                                      | Action                                                                                             |
| -------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| body-parser (via express 4.22.3)             | 1.20.8 → 1.20.9                                                                        | GHSA-27r3-jxmh-p828                                           | high     | yes: every route, before routing, unauthenticated (a gzip frame, a zero byte and trailing bytes crashed a worker; reproduced) | upgraded (A-024); its other refusals answer their 4xx (`032a466`)                                  |
| sharp (libvips, libheif, librsvg, libtiff)   | 0.33.5 → 0.35.6 (8.15.3 / 1.18.2 / 2.58.93 / 4.6.0 → 8.18.8 / 1.23.7 / 2.63.4 / 4.7.2) | GHSA-f88m-g3jw-g9cj, GHSA-rgj7-g3m4-5g8c, GHSA-wq5f-xc86-pv6w | high     | yes: admin uploads (AVIF through libheif, SVG through librsvg)                                                                | upgraded; libvips loaders an allowlist (`7a7498a`); videos and documents never decoded (`0272fea`) |
| sanitize-html                                | 2.17.7 → 2.18.2                                                                        | GHSA-x3q4-9hxx-gx8m; GHSA-374f-7chj-9948, GHSA-cv27-6wvh-8x7j | moderate | x3q4 yes (admin CMS and help HTML shown to shoppers); the other two need svg/animate or meta tags, outside our allowlist      | upgraded                                                                                           |
| zod (+ zod-to-openapi 7.3.4)                 | 3.25.76                                                                                | GHSA-mrhx-c7xc-m3w5                                           | high     | yes: every validated body, bounded by the 2 MB limit                                                                          | no fix in 3.x (zod 4): A-144; A-025's smaller public body limit narrows it sooner                  |
| markdown-it                                  | 15.0.2                                                                                 | GHSA-gfr2-rv44-r23c, GHSA-vfgh-jcmw-g37q                      | high     | admin only: help-article writes (`faq.service.ts`, `html: true`)                                                              | 15.0.3 is in range: A-144                                                                          |
| csv-parse                                    | 5.6.0                                                                                  | GHSA-8cw4-87c7-c6xx                                           | moderate | admin import, through the advisory's `columns` path (`import.service.ts`)                                                     | needs 7.0.2: A-144                                                                                 |
| qs (via express)                             | 6.16.0                                                                                 | GHSA-6pq8-jhm2-2vcw                                           | moderate | no (`stringify` only)                                                                                                         | A-144                                                                                              |
| source-map-js (via postcss ← sanitize-html)  | 1.2.1                                                                                  | GHSA-68fv-2mgg-jv7q                                           | high     | no (postcss runs only on allowed `style` attributes; none are, and `map: false`)                                              | A-144                                                                                              |
| prisma, @prisma/config, effect, deepmerge-ts | 6.19.3 / 6.19.3 / 3.21.0 / 7.1.5                                                       | GHSA-7589-6fvf-x4pw, GHSA-ggr8-5vv4-36mx                      | high     | no (the Prisma CLI)                                                                                                           | A-144                                                                                              |

---

## Appendix H — controls verified as correct

These were checked end to end and are **not** findings; they are listed so the audit's coverage can be
judged.

- **Passwords and tokens.** argon2id m=19456 t=2 p=1 outside tests, a dummy verify on every failure path (`modules/auth/password.service.ts:25`, `:44`, `:91`). JWT HS256 pinned on sign and verify, audience, issuer and expiry enforced, claim shapes validated, separate secrets and audiences per realm (`token.service.ts:49`, `:126-131`). Refresh rotation is an atomic claim with family revocation on reuse (`refreshToken.repository.ts:29`; `token.service.ts:202`, `:212`); refresh tokens in a body are refused in production. Reset and invite tokens are 256-bit, stored as SHA-256, purpose-, realm-, expiry- and single-use-checked, and revoke sessions. `mustChangePassword` is enforced in `authenticate`; production refuses the published placeholder password; role changes kill live admin tokens through `permissionVersion`.
- **Authorization.** Every admin route except the five sign-in routes runs `authenticate('ADMIN')`; every admin write has `csrfProtection`; import and bulk enforce per-entity and per-action permissions before doing any work (`catalogAdmin.controller.ts:671-672`, `:1040`, `:1068-1070`); no-amplification RBAC and the last-SUPER_ADMIN rule hold (`rbac.service.ts:147`, `admin-user.service.ts:222`, `:267`, `:307`, `:346`, `role.service.ts:66`). Object-level checks hold on checkout sessions, wishlists and shared lists, cart lines, addresses, orders, documents, shipments, returns and recently viewed; `/orders/track` requires a matching contact and returns a narrow DTO; other customers' data answers 404, not 403.
- **CSRF, cookies, CORS, headers.** Double-submit CSRF with a constant-time compare (only `Bearer` exempts); auth cookies httpOnly, Secure forced in production; the cart cookie is a 128-bit random id with an HMAC compared in constant time; foreign and `null` origins receive 403 with the R3 envelope before any route runs (verified live), which also blocks login CSRF by form post; `x-powered-by` off; helmet's CSP, HSTS, nosniff, frame and referrer policies present live, including on `/media`; `TRUST_PROXY` refuses `true`, `*`, hop counts and `/0`; `DEBUG_QUERY_COUNT` is forced off in production; production refuses placeholder secrets.
- **Payments.** Payment signature = HMAC-SHA256(order_id | payment_id, key secret) with a length check and `timingSafeEqual`; webhook HMAC over the raw bytes, mounted before the JSON parser; unsigned bodies are refused before parsing and never stored; persist-then-act with a compare-and-set claim; the mock refuses every signature in production; provider payloads are redacted before storage. Placement takes no provider call inside a transaction; refund capacity is reserved and committed before the provider call; H1, H2, H4 and H7 hold at the service level (the defects are in the driver, A-011, and in concurrency, A-034). Money is integer paise throughout; `splitPaise` and `allocateProportionally` are lossless; the split sum is asserted; `amountInWords` refuses non-integers; the order state table matches §18 row by row and `transition()` is the only writer of `Order.status`.
- **Stock and cart.** reserve, release and adjust each run under `SELECT … FOR UPDATE`; reservation settle is a status compare-and-set; one ACTIVE cart per owner is a unique index; the same-line quantity race is a compare-and-set; reads never mint a cart cookie; BC-24 moves the version on every change; BC-25 names the dropped coupon.
- **Media and storage.** Magic-byte sniffing; size and count caps; derived storage keys with traversal refused on every driver; signed URLs with HMAC, expiry and a constant-time compare; `/media` has no directory index and denies dotfiles.
- **Injection, SSRF, mass assignment, output.** No `$queryRawUnsafe` or `$executeRawUnsafe`; every raw statement is a tagged template; `Prisma.raw(alias)` only receives the literals `'fc'`/`'rc'` (`listing.repository.ts:110`, `:118`); sort keys are allowlisted; `limit` is capped at 100. Outbound URLs come only from configuration; no user- or admin-supplied URL is fetched. Request bodies pass Zod objects that strip unknown keys; customer-writable schemas carry no privileged fields; placement is `.strict()` (L1). CMS HTML goes through a `sanitize-html` allowlist; notification templates are key lookups; CSV exports neutralise formulas; price-rule conditions are a whitelist, no `eval`.
- **Logging, errors, health.** Production logs are JSON; access logs carry id, method, URL and status only, never bodies or headers; an incoming `X-Request-Id` is validated and echoed and is the error envelope's `traceId`; stack traces never leave the process; `/health` touches nothing; `/ready` is 503 only for MySQL and 200 `degraded` for Redis, both in the envelope; Redis failure semantics match §42 (no offline queue, back-off, per-process limiter fallback, epoch-guarded `wrap`).
- **Fulfilment and CMS.** ProviderOperation keys are deterministic and claimed by a unique insert; provider calls run outside transactions; unrecognised courier statuses change nothing; derived order status for multi-parcel orders is "least advanced wins"; returns restock only RESELLABLE units through `inventoryService.adjust`; CMS publish and schedule run the full gate, HTML is sanitised at write time, slug renames write redirects after the update, every CMS write drops the page cache; notifications never throw into business flows and are dispatched after the commit.
- **Data.** Schema = migrations = database (0 differences); hot lookups are const or eq_ref; the listing read path matches §44; lock discipline holds (`inventory.service.ts:165-166`, `listingIndex.repository.ts:58-68`, `product.repository.ts:341-349`).

---

## Appendix I — external references used

Razorpay (behaviour checked 2026-12-04):

- Webhook validation, `X-Razorpay-Signature` over the raw body, `x-razorpay-event-id` for de-duplication, no ordering guarantee — https://razorpay.com/docs/webhooks/validate-test/
- At-least-once delivery, 5-second response budget, retries — https://razorpay.com/docs/webhooks/best-practices/
- Payment event payloads (no top-level `id`; `payment.authorized` may arrive after capture) — https://razorpay.com/docs/webhooks/payments/
- Refund event payloads carry both `refund` and `payment` entities — https://razorpay.com/docs/webhooks/refunds.md
- Route and settlement payloads — https://razorpay.com/docs/webhooks/route.md · https://razorpay.com/docs/webhooks/settlements.md
- Orders API: many payment attempts per order, `receipt` ≤ 40 characters, `notes` ≤ 15 keys × 256 characters — https://razorpay.com/docs/api/orders/create/
- Payment signature `hmac_sha256(order_id + "|" + razorpay_payment_id, secret)` — https://razorpay.com/docs/payments/payment-gateway/web-integration/standard/integration-steps.md
- Refunds, `X-Refund-Idempotency` (≥ 10 characters of `[A-Za-z0-9_-]`, 409 while in progress), statuses `pending`/`processed`/`failed` — https://razorpay.com/docs/api/refunds/create-normal/
- Route transfers from captured payments — https://razorpay.com/docs/api/payments/route/create-transfers-payments/
- `X-Transfer-Idempotency` only on Direct Transfers — https://razorpay.com/docs/api/payments/route/direct-transfers-idempotent-request.md
- Reversals (several per transfer) and their prerequisites — https://razorpay.com/docs/api/payments/route/reverse-a-transfer.md · https://razorpay.com/docs/payments/route/reversal.md
- Capture settings, late authorisation up to 3 days, auto-refund of uncaptured payments — https://razorpay.com/docs/payments/payments/capture-settings/ · https://razorpay.com/docs/payments/payments/late-authorisation/handle.md

Shiprocket (behaviour checked against the published Postman collection):

- API documentation (token validity 10 days, error codes, webhooks with `x-api-key`, "do not use keywords like shiprocket, kartrocket, sr, or kr in your webhook URL") — https://apidocs.shiprocket.in/
- Collection JSON used for every request body, status table and example — https://apidocs.shiprocket.in/api/collections/8407119/SzYW1zB2?environment=8407119-3ebd70ec-0118-4aa7-a886-4802616014f5&segregateAuth=true&versionTag=latest

Other: Prisma database upserts (emulated on MySQL) — https://www.prisma.io/docs/orm/reference/prisma-client-reference#database-upserts and https://github.com/prisma/prisma/issues/25081; sharp advisory GHSA-f88m-g3jw-g9cj — https://github.com/advisories/GHSA-f88m-g3jw-g9cj.
