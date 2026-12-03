# ClearWood Furnitures — Copilot / AI agent instructions (backend repository)

**Read `docs/PROJECT_CONTEXT.md`, `docs/ROADMAP.md` and `docs/AUDIT.md` before writing any code.**
This file is the short, always-on version of the constitution. It outranks convenience. Where it and
an older section of `PROJECT_CONTEXT.md` disagree about the _current state_ (database, folder layout,
scope), this file is the up-to-date one; the engineering rules themselves are unchanged.

---

## Product in one paragraph

ClearWood Furnitures is a premium Indian furniture e-commerce platform. USP: **100% in-house
manufacturing, zero outsourcing, every product manufactured individually.** It supports
made-to-order / customization ("Make your own &lt;X&gt;"). Three surfaces: a public storefront, a
separate admin panel, and this REST API, which both of them consume.

## The three repositories

| Repository                              | What it is                                                                                                                                                                 |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **this one** (`clearwood-backend-repo`) | `backend/` (Node 20+ · Express 4 · TypeScript strict · Prisma 6 · MySQL 8 · optional Redis) and `shared/` (Zod schemas, enums, DTO types, money utils, CMS block registry) |
| `frontend_clearwood` (storefront)       | Next.js 16. Vendors `shared/src` as pinned contracts (`npm run contracts:check` / `contracts:sync`) and calls the API through a same-origin `/api/v1` rewrite              |
| `admin_clearwood` (admin panel)         | Next.js static export. Pins `contracts/manifest.json`, `contracts/route-inventory.json` and `contracts/openapi-debt.json`; owns the local stack (`local-stack/stack.ps1`)  |

Work in **this** repository only. Never edit the client repositories from a backend session;
coordinate through `shared/`, `docs/CONTRACT_CHANGES.md` and the written handoffs
(`docs/handoff/STOREFRONT.md`, `docs/handoff/ADMIN.md`, from Phase 8 of the program).

## Environment

Local-only Windows development with **Node 20+ and npm**. The database is **MySQL 8** (since Prompt
17A; SQLite is gone). Day to day it comes from the admin repository's local stack (Docker MySQL
`127.0.0.1:3317`, Redis `127.0.0.1:6381`). Every external system sits behind a driver chosen by an
env var, so going live is a **config change, never a code change**:

```
DB        mysql 8 (Prisma)
CACHE     memory | redis
STORAGE   local | s3
MAIL      log | smtp                   smtp is a stub until a provider is approved
OTP       log | sms | whatsapp         sms and whatsapp are stubs
SEARCH    sql | meili                  meili is a stub
PAYMENT   mock | razorpay              razorpay also needs RAZORPAY_ENABLED=true (ON HOLD)
SHIPPING  manual | mock | shiprocket   shiprocket also needs SHIPROCKET_ENABLED=true and, in
                                       production, SHIPPING_PROVIDER_VERIFIED=true (ON HOLD)
```

**Razorpay and Shiprocket keys do not exist yet.** Build and test both against recorded fixtures
(`backend/tests/fixtures/{razorpay,shiprocket}/`, each citing the official doc URL it came from) and
local fake servers; keep them inert until their flags are set deliberately. Never call a real third
party from a test. Never invent or commit keys.

## Folder structure

```
clearwood-backend-repo/
  backend/    src/{config,controllers,db,docs,drivers,events,middleware,modules,perf,repositories,
              routes,schemas,services,types,utils}, prisma/ (schema, migrations, seed), tests/,
              scripts/ (preflight, check-production, maintenance scripts)
  shared/     the contract both clients vendor: schemas/, types/, enums.ts, constants.ts, money.ts,
              cms/blockRegistry.ts; tailwind-preset.cjs (design tokens, PROJECT_CONTEXT §7)
  infra/      PM2 ecosystem + the deploy runbook (nginx arrives with the domain)
  docs/       constitution, roadmap, AUDIT.md, CONTRACT_CHANGES.md, DB_MIGRATION_PLAN.md,
              openapi-debt.json, api/*.http
  scripts/    repository guards (check-secrets, check-stock-writes, check-seed-dates) and
              database diagnostics
```

Root npm workspaces: `backend` and `shared`. TS path alias `@shared/*` → `shared/src/*`; the backend
build rewrites it to `@clearwood/shared/*`.

## Ports

| What                                   | Port(s)                                                                                                                     |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| API default (`.env.example`, PM2, VPS) | `7180`, bound to `127.0.0.1` (`HOST`)                                                                                       |
| Local stack (`admin_clearwood`)        | MySQL `3317` · Redis `6381` · API `7181` · admin `3000` · storefront `3001` · admin preview `7183` · e2e `7184`–`7186`      |
| Production host                        | MySQL `127.0.0.1:3306` · Redis `127.0.0.1:6380` · `3307` is only the SSH tunnel a laptop uses for admin work, never the app |

## Database discipline

- **D1** `schema.prisma` targets MySQL. `backend/scripts/sync-prisma-provider.cjs` writes
  `DATABASE_PROVIDER` into the schema before every generate/migrate; only `mysql` is supported (the
  stale `sqlite` default is AUDIT A-123). Never edit that line by hand.
- **D2** No Prisma `enum`. Use `String` columns + TS const unions from `shared/src/enums.ts`.
- **D3** No `Json` scalar. Use `String` holding JSON + `jsonColumn<T>()`
  (`backend/src/utils/jsonColumn.ts`).
- **D4** (revised in 17A) Explicit `@db.*` types are the column contract. No FULLTEXT and no
  generated columns. Case-sensitive columns are `utf8mb4_bin` in the migration SQL and listed in
  `backend/src/db/caseSensitiveColumns.ts`, because Prisma cannot express collation
  (PROJECT_CONTEXT §38; `npm run preflight` and `tests/collation.test.ts` enforce it).
- **D5** **Money is INTEGER PAISE**; rates and percentages are integer basis points. Never float.
  Rupees only at the UI edge (`shared/src/money.ts`).
- **D6** Every model has `id` (cuid), `createdAt`, `updatedAt`; user-data models also get
  `deletedAt` (soft delete).
- **D7** Keep `docs/DB_MIGRATION_PLAN.md` accurate; every migration gets a section (what, online
  safety, rollback).
- Data changes only through services or the API (the storefront's decision D49,
  `frontend_clearwood/docs/DECISIONS.md`): tests and scripts never write with raw SQL against a
  shared database; databases the test harness creates are fine.
- Timestamps are UTC; a MySQL `DATETIME` is never interpreted in a local zone (PROJECT_CONTEXT §35).

## Non-negotiable engineering rules

- **R1** Layering: `routes → controller → service → repository (Prisma)`. Never touch Prisma in a
  controller. New data access goes in a repository.
- **R2** Validate every body / query / param with Zod. Invalid input ⇒ **422**.
- **R3** One response envelope, no exceptions:
  - success `{ "success": true, "data": <any>, "meta": <object|null> }`
  - error `{ "success": false, "error": { "code":"SNAKE_CASE", "message":"...", "details":<any|null>, "traceId":"<uuid>" } }`
- **R4** Single central error middleware + typed `AppError`. No stack traces in production responses.
- **R5** List endpoints accept `page`, `limit` (max 100), `sort`, `order` and return
  `meta {page,limit,total,totalPages,hasNext}`.
- **R6** All routes under `/api/v1` (webhooks included). The only exceptions are `/health`, `/ready`,
  `/sitemap.xml`, `/sitemap-{section}.xml`, `/robots.txt`, `/media`, `/media-signed/*`, `/docs` and
  `/openapi.json`; the JSON ones still use the envelope.
- **R7** Every endpoint registered in the OpenAPI registry and browsable at `/docs`.
  `docs/openapi-debt.json` may only shrink (ratchet in `backend/tests/api.test.ts`).
- **R8** No hardcoded business values — anything an admin might change lives in DB settings.
- **R9** Everything customer-facing is dynamic: an admin change appears on the storefront with zero
  code change.
- **R10** Security: `helmet`, CORS **allowlist (never `*`)**, rate limits, `hpp`, `compression`,
  `httpOnly` + `sameSite` cookies, **argon2id**, secrets redacted from logs, parameterised SQL only
  (tagged `$queryRaw`; never `$queryRawUnsafe` with input), never commit secrets.
- **R11** Every change ships code + migration (if any) + `docs/api/*.http` + OpenAPI + README
  verification steps + tests, and a `docs/CONTRACT_CHANGES.md` entry when a contract moves.
- **R12** Never break earlier work — run the full suite before declaring done.
- **R13** Conventional commits (`feat:`, `fix:`, `chore:`, `docs:`, `test:`, `refactor:`), small,
  each one typechecks and lints. Never `push --force`, never amend a published commit, never skip
  hooks.

## Contracts with the two clients

- Changes to `shared/` and to response shapes are **additive only** (new optional fields, new
  endpoints). A breaking change needs a new versioned field or endpoint plus a written migration
  note for both clients.
- Record every contract change in `docs/CONTRACT_CHANGES.md` (date, commit, additive or breaking,
  client action needed).
- Both clients hash `shared/src` with CRLF normalised to LF; any byte change to a contract file,
  formatting included, is a re-pin for them.

## Code conventions

- TypeScript `strict` everywhere. No `any` in exported signatures.
- `process.env` is read **only** in `backend/src/config/env.ts`; everything else imports `env`.
- Controllers are thin: parse → call service → `ok(res, data)` / `paginated(res, ...)`.
- Throw `AppError` (or a `ZodError`) — never `res.status(500).json(...)` by hand.
- Async route handlers are wrapped with `asyncHandler`; middleware factories are never mounted bare
  (PROJECT_CONTEXT §28).
- New env keys go into `backend/.env.example` **and** `env.ts` in the same change.
- New endpoints go into the OpenAPI registry **and** a `docs/api/*.http` file.
- Shared enums/const-unions live in `shared/src/enums.ts`, never duplicated per app.
- `stockQty` moves only through `inventory.service` (`npm run check:stock`).
- Seeds are create-only and time-anchored to `SEED_EPOCH` (`npm run check:seed-dates`).
- Evidence over claims: every fix has a test that fails without it; no tautological assertions
  (PROJECT_CONTEXT §23); every TODO names its AUDIT id, `TODO (A-nnn): …`
  (`tests/repo-hygiene.test.ts` fails otherwise).
- Design: the storefront and admin own their design systems. The brand tokens stay recorded in
  PROJECT_CONTEXT §7 and `shared/tailwind-preset.cjs`; the backend only uses the palette to style
  `/docs`.

## Running and verifying

```powershell
# the local stack lives in the admin repository
cd C:\Users\mansuri.268\Desktop\admin_clearwood
.\local-stack\stack.ps1 up                       # MySQL :3317 + Redis :6381 (Docker)
.\local-stack\stack.ps1 backend                  # API on :7181 (tsx watch)
.\local-stack\stack.ps1 backend-test             # the whole vitest suite, a throwaway database per file
.\local-stack\stack.ps1 backend-test --coverage  # the same, with coverage into backend/coverage/
```

- From `backend/`, a subset runs with `CLEARWOOD_TEST_DATABASE_URL` and
  `CLEARWOOD_TEST_ALLOWED_HOSTS` taken from the local-stack secrets, then `npx vitest run <files>`.
  The Redis suites also need `CLEARWOOD_TEST_REDIS_URL` (localhost only).
- Corporate TLS: `$env:NODE_OPTIONS="--use-system-ca"`. This checkout is CRLF, so run Prettier with
  `--end-of-line auto`.
- **Never print secrets, connection strings or tokens** — not in logs, test output or reports.
- Quality gates for every change: `npm run typecheck`, `npm run lint`,
  `npm run format:check -- --end-of-line auto`, the full suite, at least 85 % line coverage in the
  modules a change touches, `npm run check`, `npm run check:production` (against a production-like
  environment with no real secrets), `npm run preflight` (against the local-stack database), and the
  clients' `npm run e2e:real` in `admin_clearwood` and `frontend_clearwood` (run them, never edit them).

## Current state

Shipped: Prompts 1–8, 9A, 9B, 10A, B1, B2 and 17A (MySQL 8), the dynamic catalog and catalog
hardening phases, the storefront media contract (02A: BC-1, BC-2, BC-2b, BC-3, BC-10) and the
storefront gap fixes BC-13 and BC-19 to BC-25. The storefront gaps in
`frontend_clearwood/docs/prompts/02B-backend-urls-seo-limits.md` (BC-4, BC-5, BC-6, BC-7, BC-11,
BC-12, optional BC-8, BC-9) are still open.

**Current scope: the production-grade program tracked in `docs/AUDIT.md`.** Phase 0 (audit and gate
repairs) is done; Phase 1 (every P0: security, data integrity, money) is next, then the storefront
gaps and contract hygiene, Razorpay, Shiprocket, P1 correctness and reliability, performance,
observability and hardening, and finally API completeness and the client handoff. Work phase by
phase; each phase ends green on every gate.
