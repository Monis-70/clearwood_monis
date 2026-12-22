# ClearWood Furnitures — Project Context (The Constitution)

> This file is the single source of truth for the whole build.
> Every prompt (1 → 17) must be read against this document.
> **Nothing in this file may be dropped, weakened or "simplified" by a later prompt.**

---

## 1. Product

**ClearWood Furnitures** — a premium Indian furniture e-commerce platform.

- **USP:** 100% in-house manufacturing, **zero outsourcing**, every product manufactured individually.
- Supports **made-to-order / customization** — "Make your own &lt;X&gt;" flows.
- **Three surfaces:**
  1. Public storefront (React SPA)
  2. Separate admin panel (moves to its own domain later)
  3. REST API (shared by both)

---

## 2. Current environment — LOCAL ONLY

There is **no domain, no hosted database, no S3 bucket and no Razorpay account yet.**

Therefore **every external dependency sits behind a driver interface selected by an env var**, so
switching later is a **config change, never a code change**:

| Concern | Abstraction       | Now             | Later                 |
| ------- | ----------------- | --------------- | --------------------- |
| DB      | Prisma datasource | `sqlite` file   | `mysql` 8             |
| Cache   | `CacheDriver`     | `memory`        | `redis`               |
| Storage | `StorageDriver`   | `local` disk    | `s3`                  |
| Mail    | `MailDriver`      | `log` (console) | `smtp`                |
| Payment | `PaymentDriver`   | `mock`          | `razorpay` (Prompt 9) |

**Hard constraint:** do **not** install or require Docker, MySQL or Redis. Everything must run with
only **Node 20 + npm** on a clean Windows machine, offline.

---

## 3. Folder structure (never change)

```
clearwood/
  backend/            Node 20 + Express 4 + TypeScript + Prisma
  frontend/web/       React 18 + Vite + TS + Tailwind   (storefront)
  frontend/admin/     React 18 + Vite + TS + Tailwind   (admin panel)
  shared/             shared types, Zod schemas, enums, constants, money utils
  infra/              nginx + pm2 configs (Prompt 17)
  docs/               constitution, roadmap, api/*.http files
```

- Root npm workspaces: `["backend", "frontend/web", "frontend/admin", "shared"]`
- TS path alias `@shared/*` → `shared/src/*` in **every** app.

---

## 4. Reserved ports (never change)

| Service              | Port     |
| -------------------- | -------- |
| Backend API          | **7180** |
| Storefront web       | **7181** |
| Admin web            | **7182** |
| _(reserved)_ Adminer | 7183     |
| _(reserved)_ MySQL   | 3380     |
| _(reserved)_ Redis   | 6380     |

---

## 5. Database discipline (critical — keeps SQLite → MySQL painless)

| #      | Rule                                                                                                                                                                                                                                                                                      |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **D1** | The Prisma provider is read from env so it can be switched in one place. Prisma forbids `env()` in the `provider` argument, so `backend/scripts/sync-prisma-provider.cjs` applies `DATABASE_PROVIDER` to `schema.prisma` before every generate/migrate. **Never edit that line by hand.** |
| **D2** | Do **NOT** use Prisma `enum`. Use `String` columns + TS const unions exported from `shared/`.                                                                                                                                                                                             |
| **D3** | Do **NOT** use the `Json` scalar. Use `String` columns holding JSON, with typed `jsonColumn<T>()` parse/serialize helpers in `backend/src/utils/jsonColumn.ts`.                                                                                                                           |
| **D4** | Do **NOT** use `@db.*` native type attributes or MySQL-only features (fulltext, generated columns).                                                                                                                                                                                       |
| **D5** | **Money is stored as INTEGER PAISE.** Never float. Format to rupees only at the UI edge.                                                                                                                                                                                                  |
| **D6** | Every model has `id` (cuid), `createdAt`, `updatedAt`; user-data models also have `deletedAt` (soft delete).                                                                                                                                                                              |
| **D7** | `docs/DB_MIGRATION_PLAN.md` documents the exact steps to move to MySQL 8 later: change `DATABASE_PROVIDER` + `DATABASE_URL`, regenerate migrations, run the data export/import script.                                                                                                    |

---

## 6. Non-negotiable engineering rules

| #       | Rule                                                                                                                                                                                                                                                 |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **R1**  | Backend layering: **routes → controller → service → repository (Prisma)**. No Prisma inside controllers.                                                                                                                                             |
| **R2**  | Every body / query / param validated with **Zod**. Invalid input ⇒ **422**.                                                                                                                                                                          |
| **R3**  | **One response envelope, no exceptions** (see below).                                                                                                                                                                                                |
| **R4**  | Single central error middleware + typed `AppError` class. **No stack traces in production responses.**                                                                                                                                               |
| **R5**  | All list endpoints accept `page`, `limit` (max 100), `sort`, `order` and return `meta {page,limit,total,totalPages,hasNext}`.                                                                                                                        |
| **R6**  | All routes under `/api/v1`.                                                                                                                                                                                                                          |
| **R7**  | Every endpoint auto-documented in OpenAPI, browsable at `/docs`.                                                                                                                                                                                     |
| **R8**  | **No hardcoded business values.** Anything an admin might change lives in DB settings/config tables.                                                                                                                                                 |
| **R9**  | Everything customer-facing is **DYNAMIC**: adding a category / product / attribute / banner / FAQ in admin must appear on the storefront with **zero code change**.                                                                                  |
| **R10** | Security: `helmet`, CORS **allowlist (never `*`)**, `express-rate-limit`, `hpp`, `compression`, `httpOnly`+`sameSite` cookies, **argon2** password hashing, secrets redacted from logs, Prisma parameterised queries only, **no secrets committed**. |
| **R11** | Every prompt ships: code + migration (if any) + `docs/api/*.http` test file + updated OpenAPI + README verification steps + passing tests.                                                                                                           |
| **R12** | **Never break earlier prompts.** Run the full test suite before declaring done.                                                                                                                                                                      |
| **R13** | Conventional commits.                                                                                                                                                                                                                                |

### R3 — the response envelope

```jsonc
// success
{ "success": true, "data": <any>, "meta": <object|null> }

// error
{
  "success": false,
  "error": {
    "code": "SNAKE_CASE",
    "message": "...",
    "details": <any|null>,
    "traceId": "<uuid>"
  }
}
```

---

## 7. Design system tokens (used from Prompt 12 — recorded now)

**Vibe:** warm, editorial, premium; generous whitespace, soft rounded cards, large serif headlines.

| Token            | Value     | Meaning                         |
| ---------------- | --------- | ------------------------------- |
| `--cw-bg`        | `#FAF7F2` | warm ivory page background      |
| `--cw-surface`   | `#FFFFFF` | card / surface                  |
| `--cw-surface-2` | `#F2ECE3` | section band                    |
| `--cw-ink`       | `#1E1A16` | primary text                    |
| `--cw-ink-soft`  | `#6B6058` | secondary text                  |
| `--cw-clay`      | `#B4613A` | primary CTA accent (terracotta) |
| `--cw-clay-dark` | `#8F4A2B` | CTA hover / pressed             |
| `--cw-walnut`    | `#8A5A3B` | wood accent                     |
| `--cw-sage`      | `#7E8C77` | secondary accent                |
| `--cw-line`      | `#E3DACE` | hairline / border               |
| `--cw-success`   | `#2E7D5B` | success                         |
| `--cw-danger`    | `#B23B3B` | danger                          |

- **Radii:** sm `8`, md `14`, lg `22`, pill `999`
- **Shadow:** `0 10px 30px rgba(30,26,22,.08)`
- **Fonts:** display `"Fraunces"` / `"Playfair Display"` (serif headings), body `"Inter"`
- **Container:** `1280px`
- **Section padding:** `96px` desktop / `56px` mobile
- **Breakpoints:** `360 / 640 / 768 / 1024 / 1280 / 1536` — mobile-first, fully responsive, **AA contrast**
- **Motion:** `framer-motion` 200–400ms ease-out, respect `prefers-reduced-motion`

> These tokens are implemented once in `shared/tailwind-preset.cjs` and consumed as a Tailwind
> **preset** by both frontends, so the two apps can never drift.

---

## 8. Site map / menu (built later — recorded now so nothing is lost)

Top nav **"Furnitures"** (clicking it goes to Home) → **All Products**. Mega-menu groups:

- **Sofas:** All Sofas, Fabric, Wooden Frame, U-Shaped, Curved, Contemporary, Minimalist, 3-Seater,
  2-Seater, Single-Seater, 3+1+1 Sofa Sets, Sofa-cum-Beds, L-Shaped, Leather, Chaise Loungers,
  Outdoor Sofas, Diwans, Office Sofas, Swing Sofas, Special Collection, Make your own Sofas
- **Chairs:** All Chairs, Lounge, Armchairs, Wingback, Swing, Rocking, Office, Study, Gaming,
  Executive & Director, Cafeteria & Visitor, Special Collection Chairs, Make your own Chairs
- **Seating:** All Seating, Stools, Benches, Loveseats, Ottomans & Pouffes, Special Collection, Make your own
- **Sofa Chairs:** All, Single-Seater, Dual-Seater, Special Collection, Make your own
- **Tables:** All Tables, Coffee Tables, Coffee Table Sets, Side Tables, Nesting Tables,
  Sofa Side Tables, Special Collection, Make your own
- **Recliners:** All, Single-Seater, Dual-Seater, Triple-Seater, Special Collection
- **Dining:** All Dining Sets, 9/8/7/6/5/4/3/2/1-Seater Dining Sets, Special Collection, Make your own
- **Balcony Furniture:** Balcony Sets, Balcony Chairs, Balcony Tables, Swings, Special Collection, Make your own
- **Outdoor Furniture:** All Outdoor Sets, Table & Chair Sets, Sofa Sets, Loungers, Special Collection, Make your own
- **Mattresses:** All, King, Queen, Double Bed, Ortho-Zen, Foam, Special Collection, Make your own
- **Bedroom Headboard:** All Bedroom Headboard, Bedroom Headboard, Bedroom Legboard, Headboard
  Cushion, Special Collection Bedroom HeadBoard, Make your own Bedroom Headboard
- **Furniture Pillows:** All Pillows, Set of 6/5/4/3/2 Pillows, Cylinder, Spherical, Body, Big
  Floor, Rectangular, Square, Triangle, Knot Ball, Leather, Chair/Floor Pillows, Special
  Collection Pillows, Make your own Pillows
- **Furniture Accessories:** All Accessories, Sofa Legs, Sofa Diamonds, Screws / Nails, Table
  Legs, Chair Legs, Swing Cable / Rope, Hooks, Sofa Sponge Cushion, Foam, Exclusive Accessories,
  Make your own Accessories
- **Complete Interior Solutions:** Living Room, Bedroom, Kitchen, Hall, Lobby, Office,
  Special Collection, Make your own
- **New Arrivals**

**Contract Based Work** is its own top-level entry (a service line, kind `SERVICE`, enquiry form
`contract-work`): Custom Furnitures, Custom Hotel / Cafe / Restaurant / Lobby / Office / Home
Furniture, Customized Interior Designer Furniture, Customized Bank Furnitures. Fresh installs seed
the full names ("Fabric Sofas"); the seed is create-only, so an existing database keeps the names
its admin has (see §47).

**Lead-capture items** opening a modal form (Name, Phone, Pincode, Email, Message; extra fields
admin-configurable): **Home Interiors**, **Bulk Order**, **Become a Partner**.

**Global UI:** fully functional search with suggestions, wishlist, cart, profile, track order,
help center, FAQ, phone number, price-range filters, floating WhatsApp button bottom-right.

---

## 9. Payments (Prompt 9 — recorded now)

- **Razorpay with Route split payments** to **2 linked accounts**.
- Example: order ₹6000 ⇒ ₹5000 to Account A, ₹1000 to Account B.
- Split rules are **DB-driven and admin-editable**:
  - `mode`: `FIXED | PERCENT | REMAINDER`
  - `scope`: `GLOBAL | CATEGORY | PRODUCT`
  - `priority` ordered
- **Webhook signature verification mandatory**, idempotent payment handling, refunds reverse transfers.
- Until credentials exist, `PAYMENT_DRIVER=mock` simulates the whole flow **including the split breakdown**.
- Razorpay is **ON HOLD**: the live driver needs `PAYMENT_DRIVER=razorpay` **and** `RAZORPAY_ENABLED=true`
  (startup refuses the first without the second). In production the mock refuses every signature
  and checkout offers cash on delivery only (`ONLINE_PAYMENT_UNAVAILABLE`): its signing secrets are
  public constants in this repository, so it cannot vouch for a payment.
- Exact integer splitting lives in `shared/src/money.ts` → `splitPaise()` (no rounding loss).
- **Owner decision O1 (2026-12-09): no cash on delivery.** The shop takes online payment only and
  opens for orders once Razorpay is live (backend Phase 9, the storefront's Prompt 15). The
  cash-on-delivery code Phase 3 built stays exactly as it is, switched on on the local stack, where
  both clients' `e2e:real` place their orders through it until Phase 9; nothing new is built for it
  (AUDIT §3). Before opening, `payment.cod.enabled` is switched off (admin → Payment settings); a
  fresh install sets `COD_ENABLED=false` in `backend/.env`, which seeds that setting.

---

## 10. Env contract

`backend/.env.example` holds **all** keys (local defaults filled, future keys blank):

```dotenv
NODE_ENV=development
APP_NAME=ClearWood Furnitures
API_PORT=7180
API_PREFIX=/api/v1
WEB_ORIGIN=http://localhost:3001
WEB_ORIGINS=http://localhost:3001,http://localhost:3101,http://localhost:3102
ADMIN_ORIGIN=http://localhost:3000
ADMIN_ORIGINS=http://localhost:3000,http://localhost:7183,http://localhost:7184,http://localhost:7186
CORS_ORIGINS=
DATABASE_PROVIDER=sqlite
DATABASE_URL="file:./dev.db"
# later: DATABASE_PROVIDER=mysql  DATABASE_URL="mysql://user:pass@host:3306/clearwood"
CACHE_DRIVER=memory
# later: CACHE_DRIVER=redis  REDIS_URL=redis://localhost:6380
REDIS_URL=
JWT_ACCESS_SECRET=dev_access_secret_change_me
JWT_REFRESH_SECRET=dev_refresh_secret_change_me
ACCESS_TOKEN_TTL=15m
REFRESH_TOKEN_TTL=30d
COOKIE_DOMAIN=localhost
STORAGE_DRIVER=local
LOCAL_UPLOAD_DIR=./storage/uploads
PUBLIC_MEDIA_BASE_URL=http://localhost:7180/media
AWS_REGION=
AWS_ACCESS_KEY_ID=
AWS_SECRET_ACCESS_KEY=
S3_BUCKET=
S3_PUBLIC_BASE_URL=
MAIL_DRIVER=log
SMTP_HOST=
SMTP_PORT=
SMTP_USER=
SMTP_PASS=
MAIL_FROM=no-reply@clearwood.local
PAYMENT_DRIVER=mock
RAZORPAY_KEY_ID=
RAZORPAY_KEY_SECRET=
RAZORPAY_WEBHOOK_SECRET=
RAZORPAY_ACCOUNT_PRIMARY=
RAZORPAY_ACCOUNT_SECONDARY=
WHATSAPP_NUMBER=919999999999
SUPPORT_PHONE=+91 99999 99999
SUPPORT_EMAIL=care@clearwood.local
RATE_LIMIT_WINDOW_MS=60000
RATE_LIMIT_MAX=120
LOG_LEVEL=debug
# blank => on in development, off everywhere else (Prompt 2 demo catalog)
SEED_DEMO=

# --- auth realms (Prompt 3) ---
ADMIN_JWT_ACCESS_SECRET=dev_admin_access_secret_change_me
ADMIN_JWT_REFRESH_SECRET=dev_admin_refresh_secret_change_me
ADMIN_ACCESS_TOKEN_TTL=15m
ADMIN_REFRESH_TOKEN_TTL=7d
ADMIN_COOKIE_DOMAIN=localhost
CUSTOMER_ACCESS_TOKEN_TTL=15m
CUSTOMER_REFRESH_TOKEN_TTL=30d
AUTH_COOKIE_SECURE=false
AUTH_COOKIE_SAMESITE=lax
CSRF_ENABLED=true
PASSWORD_MIN_LENGTH=10
LOGIN_MAX_ATTEMPTS=5
LOGIN_LOCK_MINUTES=15
AUTH_RATE_LIMIT_MAX=10
AUTH_RATE_LIMIT_WINDOW_MS=60000
OTP_DRIVER=log
OTP_LENGTH=6
OTP_TTL_SECONDS=300
OTP_RESEND_COOLDOWN_SECONDS=45
OTP_MAX_PER_HOUR=5
OTP_MAX_ATTEMPTS=5
SMS_API_KEY=
SMS_SENDER_ID=
ADMIN_SEED_EMAIL=admin@clearwood.local
ADMIN_SEED_PASSWORD=ChangeMe@12345
ADMIN_SEED_NAME=Platform Owner
```

**Production guard:** startup fails if `NODE_ENV=production` and any JWT/admin secret is still a
dev default, shorter than 32 characters or shared between realms, if `ADMIN_SEED_PASSWORD` or
`ADMIN_SEED_EMAIL` is unchanged, or if `AUTH_COOKIE_SECURE` is not `true`. In every environment it
fails on `PAYMENT_DRIVER=razorpay` without `RAZORPAY_ENABLED=true`. `HOST` (bind address) defaults
to `127.0.0.1` and is passed to `listen`.

**Env validation rule:** keys are required **only when their driver is selected**
(e.g. `S3_BUCKET` is required only if `STORAGE_DRIVER=s3`).
**Blank future keys must NOT block startup.**

Frontends:

- `frontend/web/.env.example` → `VITE_API_BASE_URL=http://localhost:7180/api/v1`,
  `VITE_WHATSAPP_NUMBER`, `VITE_RAZORPAY_KEY_ID=`
- `frontend/admin/.env.example` → `VITE_API_BASE_URL=http://localhost:7180/api/v1`

`process.env` is read in exactly one place: `backend/src/config/env.ts`.

---

## 11. Roadmap

See [ROADMAP.md](./ROADMAP.md). Shipped: **1 — Foundation & config**, **2 — Catalog domain schema,
seed & repository layer**, **3 — Auth, RBAC, sessions & audit**. Current prompt: **4 — Media service**.

### Catalog conventions added in Prompt 2

- `Category.path` is a materialised slug path (`sofas/fabric-sofas`) owned by `CategoryPathService`.
  Depth is capped at **4**; a parent that is already a descendant raises `CATEGORY_CYCLE` (409).
- Category attributes are **inherited down the path**; a row on a child overrides its ancestor's
  flags. Resolution lives in `CategoryAttributeService.resolveForCategory()` and is cached under
  `cat:attrs:{id}`.
- Every catalog write path must call `invalidateCatalogCache(scope)` so R9 keeps holding.
- Rates and percentages are **integer basis points** (18% = 1800), the same discipline D5 applies to
  money.
- The mega-menu, footer and top bar are rows in `NavigationMenu`/`NavigationItem`. Menu items are
  matched on what they point at (category/collection/lead form/url), never on their label, so
  renaming a category cannot duplicate a menu entry.

---

## 12. Auth realms, cookies and permissions (Prompt 3)

**Two INDEPENDENT realms, ONE shared implementation.** Different secrets, audiences and cookie names
mean an admin token can never authenticate a storefront request (and vice-versa), even once the
admin panel moves to `admin.<domain>`. Storage is shared — one `RefreshToken` table with a
`principalType` discriminator — because duplicating rotation and reuse detection would violate
rules 3/5. What stays separate is guards, secrets, cookies and TTLs.

**Realms are isolated at the origin layer too (A-021, Phases 4–5).** `/api/v1/admin/**` answers
only `ADMIN_ORIGIN` and `ADMIN_ORIGINS`; every other `/api/v1` route answers only `WEB_ORIGIN` and
`WEB_ORIGINS`, plus the admin's origins on the four storefront reads the admin makes (`GET /version`,
`/search`, `/catalog/resolve`, `/catalog/products/{slug}/gallery`). Another realm's origin gets 403
`CORS_ORIGIN_NOT_ALLOWED` with no `Access-Control-Allow-Origin`, preflights included; a request with
no Origin (a server-side render) passes. `CORS_ORIGINS` only narrows. The admin's readable CSRF
cookie is host-only, and boot refuses an `ADMIN_COOKIE_DOMAIN` that covers a storefront origin.

|                           | **ADMIN**                      | **CUSTOMER**                       |
| ------------------------- | ------------------------------ | ---------------------------------- |
| Principal                 | `AdminUser`                    | `Customer`                         |
| Access cookie             | `cw_adm_at` (httpOnly)         | `cw_cus_at` (httpOnly)             |
| Refresh cookie            | `cw_adm_rt` (httpOnly)         | `cw_cus_rt` (httpOnly)             |
| CSRF cookie               | `cw_adm_csrf` (readable)       | `cw_cus_csrf` (readable)           |
| Cookie path               | `/api/v1/admin`                | `/`                                |
| Audience                  | `clearwood-admin`              | `clearwood-web`                    |
| Access TTL                | `ADMIN_ACCESS_TOKEN_TTL` (15m) | `CUSTOMER_ACCESS_TOKEN_TTL` (15m)  |
| Refresh TTL               | `ADMIN_REFRESH_TOKEN_TTL` (7d) | `CUSTOMER_REFRESH_TOKEN_TTL` (30d) |
| Token carries permissions | yes (`perms`)                  | **never**                          |

### Session rules

- **Refresh tokens are cookie-only in the browser.** They are never returned in a response body and
  must never be written to `localStorage`, `sessionStorage`, React state, Zustand state or any other
  browser-readable storage. The **production Admin and Storefront frontends always use
  cookie-based refresh** — `POST …/refresh` with an empty body, the httpOnly cookie _is_ the
  credential.
- `POST …/refresh` accepts a `refreshToken` body field **only** for development/testing clients
  (REST Client, the Vitest suite). That path is rejected outright when `NODE_ENV=production`
  (`REFRESH_TOKEN_IN_BODY_NOT_ALLOWED`) and is never used by a browser.
- Rotation: every refresh issues a new token in the same **family** and marks the old one used.
  Presenting an already-used token revokes the entire family, writes `TOKEN_REUSE_DETECTED` and
  returns `401 TOKEN_REUSE`. Marking it used is an atomic claim (`refreshTokenRepository.claim`):
  two concurrent refreshes with one token cannot both win - the loser is treated as a replay - and
  a revocation that races the winner's insert is re-checked, so a family can never fork.
- Access tokens are signed and verified with **HS256 only** (`algorithms` is pinned on verify). A
  validly signed token whose claims have the wrong shape (`sub`/`sid` strings, integer `ver`) is
  still `TOKEN_INVALID`.
- Only an **ACTIVE** admin holds a usable session: sign-in, refresh and every authenticated request
  refuse DISABLED, SUSPENDED and not-yet-accepted INVITED accounts; a refresh for one also revokes
  its family. Disabling, suspending or deleting an admin ends their refresh tokens and bumps
  `permissionVersion` in the same transaction (the Part D sweep).
- `mustChangePassword` is **enforced by `authenticate('ADMIN')`**, not by the UI: until it is
  cleared every admin route answers `403 PASSWORD_CHANGE_REQUIRED`, except the self-service routes
  that opt in (`/auth/me`, `/auth/change-password`, `/auth/logout`, `/auth/logout-all`,
  `/auth/sessions`). The new password must differ from the current one and can never be the
  published development placeholder; production also refuses to sign in with that placeholder.
- Invites: an `ADMIN_INVITE` token is redeemed at `POST /admin/auth/reset-password` while the
  account is still INVITED, which sets the password and activates it.
- Access tokens carry `ver` (the admin's `permissionVersion`). Any role or permission change bumps
  it, so live tokens are rejected immediately rather than at expiry.
- CSRF is double-submit: a cookie-authenticated `POST/PUT/PATCH/DELETE` must echo the readable CSRF
  cookie in `X-CSRF-Token`. Only a `Bearer` Authorization header exempts a request, because only
  Bearer replaces the cookie in `authenticate`; any other scheme (say `Basic` credentials a browser
  attaches by itself) leaves the cookie authenticating, so the CSRF header is still required.
  `…/refresh` is deliberately exempt (SameSite=Lax blocks the cross-site POST, the response is
  unreadable cross-origin, and a replayed token kills the family).
- Passwords are **argon2id** (m=19456, t=2, p=1). Failed logins are constant-ish time — a missing
  account still runs a dummy verify — and login/forgot-password responses are byte-identical for
  known and unknown addresses.
- Progressive lockout: `LOGIN_MAX_ATTEMPTS` consecutive failures lock the account for
  `LOGIN_LOCK_MINUTES`; every attempt is written to `LoginAttempt`.

### Customer identifiers belong to whoever proves them (AUDIT A-001)

Registering an email or phone number proves nothing, so the proof - a one-time code - decides who
owns it (`settleProof` in `customer-auth.service.ts`):

- `POST /auth/register` needs a password (email + password, phone optional) and signs in at once;
  the identifiers stay unproven. Without a password it is `422 PASSWORD_REQUIRED`: an account whose
  only key is an unproven identifier is squatting, so password-less sign-up goes through
  `POST /auth/otp/verify`.
- `POST /auth/otp/verify` on an identifier the account already proved is an ordinary sign-in. If the
  account never proved anything, the prover **claims** it (`claimed: true`): every refresh family is
  revoked and the password and the other, unproven, contact detail are removed - whoever set them
  may not be the prover. If the account has a different **proven** identifier, the unproven one is
  detached and the prover gets a new account (`isNewAccount: true`). Both are CRITICAL audit rows.
  The claim also spends every reset and confirmation link mailed before it, and a detached or
  changed email spends the links mailed to it (the Part D sweep).
- A reset link is a proof of its address too (A-246, the lead's decision 2026-12-11).
  `POST /auth/forgot-password` mails one only to a proven email, or to an account on which nothing is
  proven; an account with a proven number and an unproven email gets nothing, with the same answer.
  Redeeming it on an account with nothing proven proves the email and removes the unproven number (a
  CRITICAL audit row), as a claim by a code does; on a proven email it is an ordinary reset. A link
  whose account has proven its number while the email was unproven sets nothing (400
  `RESET_TOKEN_INVALID`): the reset decides under `SELECT … FOR UPDATE`, and a number proven on the
  profile spends the reset links mailed to an unproven email. Such a customer signs in with a code
  and sets a password there (BC-76), or confirms the email first.
- The confirmation link is a proof too, so on an account whose number is proven while its email is
  not it counts only from that account's own signed-in session (a Bearer token, or the cookie with
  its `X-CSRF-Token` echo; a cookie without the echo is signed out): otherwise
  `401 EMAIL_VERIFY_SIGN_IN_REQUIRED`, nothing set, and the link stays usable until it expires so the
  owner can sign in and open it again (the lead's decision, 2026-12-11). An account with nothing else
  proven confirms by the link alone. The decision is taken under `SELECT … FOR UPDATE`, and the link
  is spent in that transaction only when the address is proven.
- `PATCH /auth/me` stores a NEW email or phone only with `emailCode` / `phoneCode`: a code from
  `POST /auth/otp/request` with `purpose: CONTACT_CHANGE` sent to the new value (else
  `422 CONTACT_VERIFICATION_REQUIRED`). Sending back the stored value is not a change. A
  `CONTACT_CHANGE` code never signs anybody in.
- Guessing a code (AUDIT A-002): `otpChallengeRepository.claimAttempt` spends the attempt with one
  conditional increment (`attempts < maxAttempts`, same-row field comparison) BEFORE the code is
  compared, and success consumes with `updateMany({ consumedAt: null })`, so concurrent guesses
  never share an attempt and the right code sent twice signs in once. A destination gets two codes'
  worth of guesses an hour however many codes it asks for (`429 OTP_RATE_LIMITED`). In production
  with `OTP_DRIVER=log` nothing is delivered, so both code endpoints answer `404 CAPABILITY_OFF`.

### Permissions

86 codes shaped `group.resource.action`, seeded into the `Permission` table from
`PERMISSION_CODES` in `shared/src/enums.ts`. **Guards reference codes, never role names.**

| Role              | Permissions | Notes                                                                                     |
| ----------------- | ----------- | ----------------------------------------------------------------------------------------- |
| `SUPER_ADMIN`     | 86          | `isSystem`; also bypasses checks, so new codes work without a re-grant                    |
| `ADMIN`           | 79          | minus `system.role.*`, `system.user.delete`, `payment.*.update`                           |
| `CATALOG_MANAGER` | 36          | `catalog.*`, `pricing.adjustment.*`, `pricing.tax.read`, `media.*`, `cms.navigation.read` |
| `ORDER_MANAGER`   | 15          | orders, customers, refund read/create, product read, inventory                            |
| `CONTENT_MANAGER` | 24          | `cms.*`, `media.*`, `lead.enquiry.*`, catalog reads                                       |

15 codes are marked **dangerous** (`system.role.*`, `system.user.delete`, `payment.*`, `*.export`,
`order.refund.approve`) and raise the audit severity when they are exercised or denied.

Effective permissions are cached under `rbac:perms:{adminUserId}:v{permissionVersion}` (TTL 300 s).
Every role or grant change bumps `permissionVersion` (inside the same transaction for user-role
writes and for an edit to a role's grants), which moves the key, so one PM2 worker can never serve another worker's stale grants; a
cache error falls back to MySQL.

**No amplification.** `system.user.*` and `system.role.*` let an admin manage what is at or below
their own level and never lift anybody - themselves included - above it. A role may be granted only
if the actor already holds every permission it confers (`403 ROLE_NOT_GRANTABLE`); an account may be
changed only by an actor holding everything it holds (`403 ADMIN_USER_NOT_MANAGEABLE`); a role
definition may be edited, widened or deleted only within the actor's own permissions
(`403 ROLE_NOT_MANAGEABLE`). SUPER_ADMIN is allow-all, so only a SUPER_ADMIN can grant, change or
edit SUPER_ADMIN. Both sides are read from MySQL, never the cache, and every refusal is audited as a
CRITICAL `PERMISSION_DENIED`.

**The last active SUPER_ADMIN** cannot be disabled, suspended, deleted or demoted, by anybody
including themselves (`403 LAST_SUPER_ADMIN`). Every admin-user write runs under
`SELECT ... FOR UPDATE` on the SUPER_ADMIN role row, so two SUPER_ADMINs retiring each other at the
same moment cannot both succeed.

**Bootstrap admin.** The seed creates one account from `ADMIN_SEED_EMAIL` / `ADMIN_SEED_PASSWORD` /
`ADMIN_SEED_NAME` with the ordinary **ADMIN** role and `mustChangePassword=true`, keyed on the email
and never touched again (no password reset, no role re-grant). A fresh install therefore has no
SUPER_ADMIN; there is no API path to one except from a SUPER_ADMIN, so it is provisioned
deliberately, out of band. `npm run admin:reset-password [-- --email <address>]` resets an existing
account to `ADMIN_SEED_PASSWORD`, forces a change at the next sign-in and revokes its sessions.

### Audit

`AuditLog` is the single trail (extended, never forked).

- **An admin write commits with its row (A-128, S1).** The write's own transaction writes it,
  through `auditLogRepository.create(row, tx)`: `auditService.recordActionIn(tx, entry)` (its
  actor from `staffActor(req)`, or `SYSTEM_ACTOR` for a job or a script), or
  `recordIn(tx, req, entry)` in a service that holds the request. A row that cannot be written
  rolls the write back, and a write that fails leaves no row. An admin write never writes its row
  after its commit (`recordFromRequest`); `tests/audit-trail.test.ts` fails a route that does, and
  any admin route with neither a case nor a reason.
- **An update carries `changes`.** `auditService.recordChanges(before, after)` diffs the record as
  the transaction read it and as it left it, keeping only the changed fields and leaving out
  `createdAt`, `updatedAt` and `version`. The "before" is read under the row's lock
  (`rowLockRepository.lock(tx, table, id)`) or by a versioned compare-and-set. A settings row
  names the fields as the settings screen does, with typed values (`SettingsAudit.fields`).
- **The CMS** writes its rows through its own actor (`actorFromRequest(req)`, `pageAudit.ts`):
  `auditIn(tx, actor, entry)` for a create or delete, `auditEdit` for an edit (the record as the
  transaction found it and left it, `leaveOut` naming the counters shoppers move and what is
  rendered from another column), `auditReorder` for a reorder (one row per record moved). A
  block write is a row on its page. The rows have the same shape as `recordActionIn`'s.
- **A run no transaction can hold** (a provider call, a job run inside a request, a courier poll)
  uses `auditService.attempt(req, entry, work, metaOf)`. It writes and awaits a `STARTED` row
  before the work (no row, no run), then the outcome row: `FAILED` with the error's status and
  code, or the result. The three record exports (D7) run
  through it too: no record, no export. A presigned URL's row is written before the URL is handed
  out (`recordActionBefore`).
- **A request's own rows** stay fire-and-forget (`record`, `recordFromRequest`): sign-in,
  LOGIN_FAILED, token reuse, throttles, PERMISSION_DENIED, the catalog export's and the reports'
  EXPORT rows (A-346), a job already queued. A lost
  one is logged as `audit write failed` with its request id (A-023) and never breaks the request.
- **The record's name (UX-76).** `entityLabel` (VARCHAR(191)) is the record's name or human label
  when the row is written: a name, a SKU, an order, refund, return, parcel or document number, a
  coupon code, or an email masked by `maskRecipient`. A deleted record still reads by name.
- **What a row may hold (A-231).** No secret, token, hash, password or one-time code (`diff`
  drops keys matching `/password|secret|token|hash|otp/i`), and no more personal data than the
  admin's screens show. A sign-in attempt's own rows (LOGIN_FAILED, SIGN_IN_THROTTLED) keep what
  was typed only masked, and only an email address (`auditedIdentifier`, A-342); anything that is
  neither an address nor a phone number is kept as `actorEmail: null` with `meta.identifier:
"malformed"`. A log line logs a typed address masked (`maskedIdentifier`).

---

## 13. Media pipeline (Prompt 4)

### Storage keys

Everything that touches bytes goes through `StorageDriver` (`local` today, `s3` from Prompt 17).
Keys are **derived, never taken from the uploaded filename**:

```
{folderPath}/{yyyy}/{mm}/{cuid}-{slugified-basename}[-{label}].{ext}
products/2026/01/clx8s2k10000-teak-sideboard.jpg          ← original
products/2026/01/clx8s2k10000-teak-sideboard-medium.webp  ← rendition
```

- Date partitioning keeps any single directory (or S3 prefix) small.
- The cuid guarantees no collision, so two uploads named `IMG_1234.jpg` never overwrite each other.
- Renditions share the original's prefix, so `keyFamilyPrefix()` + `list()` finds a whole asset
  family for a copy or a delete.
- `normaliseStorageKey()` rejects traversal, null bytes, drive letters, reserved Windows names and
  keys over 900 characters — on **every** driver.
- Drivers classify their own I/O errors (`storageCall`, S5). A failure of the store - a disk
  reporting ENOSPC, EDQUOT, EROFS, EIO, EMFILE, ENFILE, EBUSY, EAGAIN, ETIMEDOUT, EACCES, EPERM,
  ESTALE or ENOTCONN; a bucket answering 5xx or 429, timing out, throttling or unreachable - is
  logged at error with its cause and answered 503 `STORAGE_UNAVAILABLE` with `Retry-After: 60`; a
  refused key or a missing object is not an outage and passes through. Upload, replace and
  reprocess decode the image before writing anything (422 `MEDIA_UNPROCESSABLE` naming the file,
  nothing stored), and removing replaced files never fails a change that has landed (leftovers are
  orphans for `GET /admin/media/gc`). Every S3 call gives up after 3 s to connect or 30 s idle.
- Private assets are served through `GET /media-signed/*?expires=&signature=`, an HMAC-SHA256
  (base64url, constant-time compare) stand-in for an S3 presigned GET so both drivers behave alike.
  `MEDIA_SIGNING_SECRET` must be changed in production; the app refuses to boot with the default.
- **Issued documents are not media** (AUDIT A-009). Tax invoices and credit notes go to
  `privateStorage` (`container.ts`): `<LOCAL_UPLOAD_DIR>-private` locally, `<S3_UPLOAD_PREFIX>-private/`
  with a forced `private` ACL on S3. That driver has no `url()` or `signedUrl()`; the bytes leave
  only through the authenticated document routes, which verify the checksum.
  `middleware/privateMedia.ts` refuses the `documents/` family on `/media` and `/media-signed`
  however the path is spelt (case, percent-encoding, backslashes, dot segments, Windows trailing
  dots, links), with the same 404 as a missing file. `npm run documents:privatise` (dry run by
  default, `-- --apply` to move) clears copies written before the change.

### Rendition presets

Defined once in `shared/src/constants.ts` as `RENDITION_PRESETS`. The processor never upscales, so a
small source simply produces fewer renditions. Each preset emits WebP plus the source format (and
AVIF when `ENABLE_AVIF=true`), except FULL_BLEED and MOBILE_LARGE (D9, BC-46): WebP only
(`formatsOnly`). FULL_BLEED is made at the source's own width from 1920 px (`minWidth`) up to 2560.

| Label        | Longest edge     | Fit    | Device target | Typical use                   |
| ------------ | ---------------- | ------ | ------------- | ----------------------------- |
| THUMB        | 160              | cover  | ALL           | admin grid, cart line         |
| SMALL        | 320              | inside | ALL           | list rows, swatches           |
| MEDIUM       | 640              | inside | ALL           | product cards                 |
| LARGE        | 1024             | inside | ALL           | PDP main image                |
| XLARGE       | 1600             | inside | ALL           | zoom / lightbox               |
| MOBILE       | 750              | inside | MOBILE        | mobile hero                   |
| DESKTOP      | 1920             | inside | DESKTOP       | desktop hero / banners        |
| SQUARE       | 800              | cover  | ALL           | social cards, tiles           |
| FULL_BLEED   | 2560 (from 1920) | inside | DESKTOP       | full-bleed heroes and banners |
| MOBILE_LARGE | 1080             | inside | MOBILE        | full-width images on phones   |

The admin job `media.renditions.backfill` gives images uploaded before a label existed the
renditions they lack, from each stored original (a dry run by default; a second run writes nothing).

Originals are auto-rotated from EXIF, downscaled to `MAX_IMAGE_DIMENSION` and stripped of metadata.
Every asset also carries a blurhash, a sub-1.5KB LQIP data URI and a dominant colour, which is what
`frontend/admin/src/lib/mediaSrcSet.ts` (reused by Prompt 13) turns into `srcSet` + a zero-CLS
placeholder.

### Deduplication, usage and deletion

- Uploads are hashed (SHA-256). An identical file returns the existing asset with
  `deduplicated: true` and stores nothing twice.
  Only a READY asset is a duplicate (A-055): the bytes of a FAILED upload, or of one silent past
  `MEDIA_UPLOAD_STALE_SECONDS`, are processed again into the same asset, and the same bytes sent
  while they are processing are 409 `MEDIA_UPLOAD_IN_PROGRESS`. A replace or a reprocess is all or
  nothing and one at a time; public reads skip an asset that is not READY.
- The declared `Content-Type` is never trusted: the type is sniffed from the magic bytes. That
  sniffing is hand-rolled in `upload.validator.ts` because `file-type` is ESM-only and the backend
  is CommonJS — add new signatures there rather than pulling the dependency in.
- `MediaUsage` is the single ledger of "where is this asset used", written by
  `mediaUsageService`. Prompts 5, 10, 11 and 15 must attach through it rather than inventing
  their own join table.
- `DELETE /admin/media/:id` is a soft delete (D6). `DELETE /admin/media/:id/permanent` answers
  **409 `MEDIA_IN_USE`** while `usageCount > 0`; `?force=true` detaches everything first and is
  audited as CRITICAL.

### MediaPicker — stable import path

Prompts 5, 10, 11 and 15 all reuse the same asset browser. Import it from exactly:

```ts
import { MediaPicker } from '@/features/media/MediaPicker';
```

Do not move, rename or fork it. New behaviour arrives as optional props
(`multiple`, `kind`, `folderId`, `excludeIds`, `title`) so existing call sites keep working.

### What decodes an upload, and where each kind may go (A-024, Phases 4–5)

- libvips loaders are an allowlist (`image.processor.ts`): every loader is blocked at startup and
  only JPEG (with Ultra HDR), PNG, WebP, GIF, HEIF (for AVIF) and SVG are let back in. A type added
  to the upload validator needs its loader family added there.
- Videos (MP4, WebM) and documents (PDF) are stored exactly as uploaded; no image decoder reads them.
- The upload validator identifies an ISO-BMFF file by its brands: AVIF is an image, the MP4 family
  a video, and HEIC/HEIF or an unknown brand is refused (415).
- A file fills only the slots its kind can: a document is a dimension sheet, a video plays in the
  VIDEO or 360° slot, an image fills every picture slot (422 `MEDIA_KIND_NOT_ALLOWED`); the public
  image query resolves IMAGE media only, so a non-image in an image slot drops as a gone image does.

---

## 14. Admin catalog contracts (Prompt 5)

### Optimistic locking

Every editable catalog row carries `version Int @default(0)`: `Category`, `Attribute`,
`AttributeValue`, `Product`, `ProductVariant`, `Collection`, `PriceAdjustment`, `Brand`.

- A `PATCH` **must** echo the `version` it loaded. The version is part of the `WHERE` clause
  (`updateMany({ where: { id, version } })`), never a read-then-write check, so two concurrent
  edits can never both land.
- A mismatch is **409 `STALE_RESOURCE`** with
  `details: { entity, id, yourVersion, currentVersion }` — the UI tells the operator to reload.
- The helper is `backend/src/repositories/versioned.ts#updateVersioned`. Use it for every new
  versioned entity rather than incrementing by hand.

### Cache key map

`catalogCache.service.ts` is the only place that knows which prefixes exist. Register new cached
reads there instead of inventing a private key.

| Prefix       | Written by                  | Invalidated by                                 |
| ------------ | --------------------------- | ---------------------------------------------- |
| `cat:tree:`  | `CategoryService.getTree`   | any category create/update/move/reorder/delete |
| `cat:slug:`  | `CategoryService.getBySlug` | the same, plus a slug change                   |
| `cat:attrs:` | `CategoryAttributeService`  | attribute or category-attribute changes        |
| `nav:`       | `NavigationService`         | category and collection changes                |
| `prod:`      | product reads (Prompt 7)    | product, variant, brand and tax class changes  |
| `coll:`      | collection reads (Prompt 7) | collection changes                             |

### DeleteStrategy semantics

`DELETE /admin/catalog/categories/:id?strategy=`

| Strategy            | Behaviour                                                               |
| ------------------- | ----------------------------------------------------------------------- |
| `BLOCK` (default)   | 409 `CATEGORY_IN_USE` while it has any child or product                 |
| `SOFT`              | soft-deletes the node itself (only valid once it is empty)              |
| `REASSIGN_CHILDREN` | children move up to the parent, then the node is soft-deleted           |
| `CASCADE_SOFT`      | the node and every descendant are soft-deleted in one audited operation |

`GET /admin/catalog/categories/:id/delete-impact?strategy=` returns the counts first, so the UI can
warn before anything happens. An `ALL` bucket can never be removed while its parent still holds
products.

### SKU pattern tokens

Used by the variant matrix (`skuPattern`, default `{PRODUCT_SKU}-{INDEX}`):

| Token           | Expands to                                              |
| --------------- | ------------------------------------------------------- |
| `{PRODUCT_SKU}` | the parent product's SKU                                |
| `{ATTR:CODE}`   | the chosen value's code for attribute `CODE`            |
| `{INDEX}`       | the 1-based combination number, zero padded to 2 digits |

The result is upper-cased and de-duplicated; a collision gets a numeric suffix, so a pattern that
is not unique still produces valid SKUs. `pricingMode` is `INHERIT` (variant price stays null) or
`FIXED` (copies the base price) — real per-option pricing is Prompt 6's `PriceAdjustment` work.
The combination count is capped by `VARIANT_MATRIX_MAX` (422 `VARIANT_MATRIX_TOO_LARGE`).

### Inventory is ledger-only

`ProductVariant.stockQty` may only move through `InventoryService`, which writes an
`InventoryLedger` row and the new balance in one transaction.

- The update is a **compare-and-set** on the current balance, so simultaneous adjustments can never
  lose an update; a caller may also pass `expectedBalance` to assert what it saw. Losing writers
  retry, then fail with 409 `INVENTORY_CONFLICT`.
- `stockQty >= 0` and `reservedQty <= stockQty` unless the variant allows backorders
  (409 `INSUFFICIENT_STOCK` / `STOCK_BELOW_RESERVED`).
- `reserve()` / `release()` exist for Prompt 9. `release()` is clamped to the active reservation,
  so replaying it is a harmless no-op and `reservedQty` can never go negative.
- Seeds and CSV imports go through the same service — nothing writes `stockQty` directly.

### Money in CSV

Storage stays Int paise (D5); CSV carries rupees with exactly two decimals so a human can edit it
in a spreadsheet.

- Export: `paise / 100` formatted with `toFixed(2)`.
- Import: thousands separators and a `₹` prefix are accepted (`"12,999.50"` → `1299950`), **three
  or more decimals are rejected** with a row+column error, and rounding is half-up.

### CSV formula injection

A cell whose first character is `=`, `+`, `-`, `@`, a tab or a carriage return is executed as a
formula by Excel, LibreOffice and Sheets. Every exported cell goes through
`escapeCsvValue`, which prefixes those values with a single quote (`'`) before quoting.
`unescapeCsvValue` strips it again on import, so an export → import round trip is lossless.

### Idempotency-Key

Mutations that would duplicate work on a retry — product create, product duplicate, variant matrix
generate, inventory adjust, inventory bulk-adjust, bulk actions, category create and import commit —
accept an optional `Idempotency-Key` header.

- The key is scoped per principal **and** route; the first call runs normally and its response is
  stored until `IDEMPOTENCY_TTL_HOURS` (default 24) elapses.
- A retry with the same key and the same payload replays the stored response verbatim with
  `Idempotent-Replay: true` and never re-executes the handler.
- The same key with a different payload is 409 `IDEMPOTENCY_KEY_REUSED`; a still-running twin waits
  briefly and then answers 409 `IDEMPOTENCY_IN_PROGRESS`.
- That includes a twin that read "no such key" at the same moment and lost the insert on the
  unique `(scope, key)` index: it answers as a twin and never runs the handler (AUDIT A-003). Only a
  ledger that cannot be reached at all falls through without replay support.
- Non-2xx responses release the key so the caller can correct the request and retry.
- The key is a convenience, not the guarantee. Placing an order is guaranteed by the checkout
  session itself: `checkoutSessionRepository.claimForPlacement` moves the session to `PLACING` with
  one conditional update before anything is created, `linkOrder` attaches an order only while
  `orderId` is still null, and every other submit waits for the claim and answers with the same
  order (409 `CHECKOUT_PLACEMENT_IN_PROGRESS` after 15 s). A claim older than two minutes belonged
  to a request that died and may be taken over; the first order linked stands and a late duplicate
  cancels itself and releases its holds.

### Import safety

Imports are confined to the catalog: `PRODUCT`, `VARIANT`, `CATEGORY`, `ATTRIBUTE_VALUE`,
`PRICE_ADJUSTMENT` and `INVENTORY`. There is no importable entity that can reach `AdminUser`,
`Role`, `Permission`, `RolePermission` or any other security-domain table.

| Entity             | Required permissions                                      |
| ------------------ | --------------------------------------------------------- |
| `PRODUCT`          | `catalog.product.import`                                  |
| `VARIANT`          | `catalog.product.import` + `catalog.variant.update`       |
| `CATEGORY`         | `catalog.product.import` + `catalog.category.update`      |
| `ATTRIBUTE_VALUE`  | `catalog.product.import` + `catalog.attribute.update`     |
| `PRICE_ADJUSTMENT` | `pricing.adjustment.create` + `pricing.adjustment.update` |
| `INVENTORY`        | `catalog.inventory.update`                                |

A job is validated first (`dryRun`, the default) and only a job that passed may be committed.
Commits run in chunks of `IMPORT_CHUNK_SIZE` inside a transaction, so one bad row rolls back its own
chunk and is reported as `{ row, column, message }` — a half-written product is impossible. Upserts
are keyed on natural business keys (sku / slug / attribute code + value code), so re-running the
same file changes nothing. Imports never publish; status stays `DRAFT`.

Number cells take the admin API's limits within INT, so a value the commit would refuse fails the
dry run on its column. A row the server fails to save is reported with the generic server-error
message and logged at error with the job id, entity and row, never with the server's text. The
price-rule export's last column `attributeCode` names each value's attribute, so a value code two
attributes share imports back; a name several live rules share is refused on `name`. An inventory
chunk moves stock in its own transaction (`inventoryService.adjustIn`), never below the reserved
units (checked at the dry run and again under the variant's lock).

### Publish gate

`POST /admin/catalog/products/:id/publish` refuses with 422 `PRODUCT_NOT_PUBLISHABLE` and returns
**every** blocker at once (also persisted to `Product.publishBlockersJson`):

`DUPLICATE_SKU`, `DUPLICATE_SLUG`, `INVALID_PRICE` (zero or negative effective base price),
`NO_PRIMARY_CATEGORY`, `PRIMARY_CATEGORY_UNAVAILABLE` (inactive or deleted),
`NO_TAX_CLASS`, `TAX_CLASS_INACTIVE`, `BRAND_INACTIVE`, `NO_ACTIVE_VARIANT`,
`NO_PRIMARY_MEDIA`, `MEDIA_NOT_READY`, `INVALID_CATEGORY_ATTRIBUTES`.

### Duplicate semantics

`POST /admin/catalog/products/:id/duplicate` copies the business configuration — pricing setup,
dimensions, specs, categories, variants, media links, relations and price rules — and regenerates
every SKU and slug collision-safely (product **and** each variant).

It never copies the original's life in the shop: the copy starts as `DRAFT` with
`publishedAt`, `lastPublishedAt` and `publishBlockersJson` null, and `stockQty`, `reservedQty`,
`soldCount`, `ratingCount` and `ratingAvgBp` all zero. Media assets are shared (same `Media` rows)
but get their own `ProductMedia` and `MediaUsage` rows.

### Slug redirects

Renaming a `Product`, `Category` or `Collection` slug writes a `SlugRedirect` row
(`301` by default). Chains are flattened on write — `A → B` followed by renaming `B → C` repoints
the first row to `C` — so a lookup is always one hop and a rename cycle can never loop.
Prompt 7 serves the redirects.

---

## 15. Pricing engine (Prompt 6)

### The calculation order

Every price in ClearWood is produced by one pure function, `pricingEngine.calculate`. It has no
Prisma import, no cache, and never reads the clock — the caller passes a fully loaded
`PricingContext` and an explicit `now`. That is what makes a quote reproducible: the same context
hash always yields the same number.

The order is fixed. Do not reorder it, and do not add a step without amending this section.

| #   | Step           | What happens                                                                                                                                                                                                                                       |
| --- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Base price     | Variant price if present, otherwise the product's base price.                                                                                                                                                                                      |
| 2   | Price list     | The winning `PriceList` for the customer group/channel replaces the base with its item price.                                                                                                                                                      |
| 3   | Quantity tier  | The winning `TierPrice` replaces (`pricePaise`) or reduces (`discountBp`) the current unit price.                                                                                                                                                  |
| 4   | Adjustments    | Matched `PriceAdjustment` rows apply in scope order against their declared basis.                                                                                                                                                                  |
| 5   | Customization  | `customizationAdjustments` supplied by the caller (Prompt 11 fills this).                                                                                                                                                                          |
| 6   | Customer group | The group's `discountBp`, if it has one (applied from engine version 2, Prompt 5; §45).                                                                                                                                                            |
| 7   | Line subtotal  | `unitPrice x qty`. Every component is scaled by qty here.                                                                                                                                                                                          |
| 8   | Discount rules | Active `DiscountRule` rows against the whitelisted condition facts: LINE rules per line, then CART rules on the cart the line rules left (A-167, D6), taken from the eligible lines and allocated; a rule with no use left is not offered (A-272). |
| 9   | Coupon         | One entered coupon; with none entered, the live automatic coupon this buyer may use that charges least (A-271); a non-stackable coupon stays out once a rule discounted; allocated across eligible lines.                                          |
| 10  | Shipping       | Zone resolved from the pincode, then the cheapest qualifying rate; free above the threshold, with a free-delivery coupon or under a CART rule's FREE_SHIPPING (the COD fee stays).                                                                 |
| 11  | Tax            | GST per line from the tax class, split by place of supply; shipping taxed if configured.                                                                                                                                                           |
| 12  | Rounding       | Optional round-to-rupee on the grand total, recorded as its own `ROUNDING` component.                                                                                                                                                              |

### Tier and price-list precedence

- PriceList selection happens **before** TierPrice resolution.
- Within the applicable customer group, the highest `minQty <= qty` wins.
- If that row has `pricePaise`, it **replaces** the unit base used by every later step.
- If that row has `discountBp`, the percentage comes off the current applicable base.
- Tier rows never stack. Exactly one row applies, or none.

### The `PriceBreakdown` contract

`PriceBreakdown` is the only shape any caller — storefront, admin, cart, order — is allowed to
consume. Its invariant is enforced in code by `assertInvariant` and in tests by a 500-iteration
property loop:

```
sum(line.components) === line.totalPaise        for every line
sum(lines.totalPaise) + sum(cart components) === grandTotalPaise
subtotal - discount + shipping + tax + rounding === grandTotalPaise
```

Each `PriceComponent` carries `code`, `label`, `kind`, a signed `amountPaise`, and a
`sourceType`/`sourceId` pair that names the row responsible. Nothing in a breakdown is anonymous;
if the admin simulator cannot explain a number, that is a bug.

### Rounding and allocation

- All money is integer paise (D5). There is no float arithmetic anywhere in the engine.
- Percentages are basis points; `applyBasisPoints` rounds half-up.
- Cart-level amounts (coupons, cart discounts) are spread with `allocateProportionally`, a
  largest-remainder allocation that provably loses zero paise.
- `roundTotalToRupee` adjusts only the grand total, and the delta is surfaced as a `ROUNDING`
  component so the waterfall still sums exactly.

### GST place of supply

The seller state comes from the `pricing.sellerStateCode` setting. The buyer state is derived from
the delivery pincode's shipping zone; if no pincode is known, `defaultPlaceOfSupply` is used and
`placeOfSupply.isFallback` is set to `true`. Same state means CGST + SGST at half the rate each;
different states mean IGST at the full rate. `pricesIncludeTax` flips the engine between
tax-exclusive addition and `taxFromInclusive` extraction.

### Coupon redemption lifecycle

Two-phase, so a coupon can never be over-redeemed by concurrent checkouts:

1. **RESERVE** — one conditional increment of `Coupon.usedCount` whose WHERE clause carries the
   limit, the active flag and the window, committed with the redemption row: `409 COUPON_EXHAUSTED`
   when full, `409 COUPON_NOT_ACTIVE` when switched off or out of its window (A-004),
   `409 COUPON_NOT_ELIGIBLE` when the buyer's terms refuse it (A-005, below).
2. **CONFIRM** — idempotent, called after payment succeeds. Confirming a released reservation
   returns `409 REDEMPTION_RELEASED`.
3. **RELEASE** — idempotent, called on failure or abandonment; decrements `usedCount` back, once.

A discount rule's uses follow the same two phases (A-272): `usageLimit` counts orders. Placement
claims one use per rule its price used (`discountRuleRedemptionRepository.claimUse`, one predicated
increment in the placement's transaction, after the variants and the coupon); when another order
took the last use at the same moment nothing is placed (409 `PRICE_CHANGED`, with the price without
that rule). Confirmation keeps the use; a release hands it back once (`DiscountRuleRedemption`
RESERVED → RELEASED). An automatic coupon (A-271) is reserved at placement like a typed one.

Prompt 9 drives this from the order flow. Validation failures before reservation are reported as
one of the eleven `COUPON_REJECTION_CODES`, never as a thrown error.

**A coupon is priced only while it is eligible (AUDIT A-004).** Applying a code is not a licence:
every quote re-judges it. The loader carries the cart's coupon only when
`discountService.rejectionNow` (active, window, usage, customer group, first order, per-customer)
passes at the quote's `now`; the engine's coupon step then refuses it when the cart's pre-coupon net
subtotal is below `minSubtotalPaise`, nothing in the cart is eligible, or a non-stackable coupon
meets a rule discount - the same definitions `validateCoupon` uses. The breakdown then simply has
no `appliedCouponCode`, so checkout neither charges nor reserves it (it reserves the APPLIED code,
not the one the cart holds), and `reserve` itself requires the coupon active and inside its window
(`409 COUPON_NOT_ACTIVE` otherwise).

**Coupon terms hold per buyer, where the money is committed (AUDIT A-005).** A buyer is a
signed-in customer's account plus the email and phone they have proven, or a guest's checkout
contact plus any account that has proven it (`repositories/buyerHistory.repository.ts`); an
unproven identifier on an account never counts. "First order" means no earlier order of that buyer
that really happened (any status but DRAFT, PAYMENT_FAILED, CANCELLED and EXPIRED), coupon or not.
A guest nobody has identified yet (a cart before checkout) is priced as a first-time buyer;
checkout passes the contact into every quote and validation, so from `/checkout/init` on a
returning guest's quote drops a first-order or once-per-customer coupon and the session shows the
`COUPON_INVALID` issue. `perCustomerLimit` counts the buyer's RESERVED and CONFIRMED redemptions,
and a first-order coupon is once per buyer. `reserve` decides both again inside its transaction,
after the increment has locked the coupon row (READ COMMITTED, so it sees what the previous lock
holder committed): two placements by one buyer cannot both pass (`409 COUPON_NOT_ELIGIBLE` with
`details.rejectionCode`). CONFIRM and RELEASE are conditional updates on `status = 'RESERVED'`,
and RELEASE moves the counter in the same transaction only when its update matched, so parallel
releases of one reservation return one slot and a confirm racing a release loses cleanly. A guest's
contact is unverified (A-026), so for guests this stops casual reuse; the guarantee is for signed-in
customers.

### Cache keys

Pricing reuses the Prompt 5 cache service rather than introducing a second one:

| Prefix         | Holds                                |
| -------------- | ------------------------------------ |
| `price:set:`   | The resolved `PricingSettings` block |
| `price:quote:` | A quote keyed by its context hash    |
| `price:ship:`  | Zone and rate lookups per pincode    |

`invalidatePricing()` clears all three and is called by the price-adjustment, tax-class and pricing
admin services on every write. Entries also expire after `PRICING_CACHE_TTL_SECONDS`.

---

## 16. Storefront catalog and search (Prompt 7)

### The SearchDriver contract

Search sits behind an interface, exactly like cache, storage, mail and OTP:

```ts
indexOne(doc, { force? }) · indexMany(docs, { force? }) · remove(entityType, entityId)
listDocuments(entityType, afterEntityId, take) · indexedIds(entityType, ids)
removeStale(entityType, ids, checkedAt)   // never removes a document written after checkedAt
search(query): SearchResult · suggest(prefix, limit) · health()
```

There is no `clear`: a rebuild writes over the index and removes stale documents afterwards (A-054); `search-reconcile` repairs drift daily.

`SEARCH_DRIVER=sql` is the shipped implementation. It scans the denormalised `SearchDocument` table
and scores in memory, deliberately avoiding FULLTEXT, `MATCH ... AGAINST` and anything else that
would have to be rewritten when SQLite becomes MySQL 8 (rule D4). The single provider-aware decision
is `candidateLimit()`, isolated in one method and marked with a `// MySQL upgrade:` note.

Relevance is a weighted field score — title 10, sku 9, brand 6, category 5, attributes 4, keywords 4,
body 2 — plus an exact-phrase bonus, a prefix bonus, an all-terms bonus and `popularityScore` as the
tie-break. Admin-managed `SearchSynonym` rows expand the query before scoring; two-way entries map a
synonym back to its term, one-way entries do not.

`meili.search.driver.ts` is a documented stub implementing the same interface. Swapping it in is a
config change plus a reindex — no route, service or test changes.

### The indexing trigger map

Writes enqueue outbox rows in their own transaction (`events/catalogOutbox.ts`, A-129, §53; before
Phases 4–5 this was an in-process bus, `events/catalogEvents.ts`); cache invalidation and reindexing
are both handlers of the same topics (`events/outboxTopics.ts`), which is what stops them drifting
apart.

| Write                                       | Event                | Effect                                                 |
| ------------------------------------------- | -------------------- | ------------------------------------------------------ |
| product create/update/publish/duplicate     | `product.changed`    | reindex that one document                              |
| product unpublish / soft or hard delete     | `product.removed`    | drop that document                                     |
| variant create/update/delete/matrix/reorder | `product.changed`    | reindex the parent product                             |
| inventory adjust                            | `inventory.changed`  | reindex (flips `inStock`)                              |
| price adjustment, tier, price list, group   | `pricing.changed`    | re-price reached products, or one leased rebuild (§45) |
| category write                              | `category.changed`   | reindex categories, drop storefront cache              |
| collection write or evaluation              | `collection.changed` | reindex collections                                    |
| brand write                                 | `brand.changed`      | reindex brands                                         |

A product is indexed for search when it is `status=ACTIVE`, `visibility` is PUBLIC or SEARCH_ONLY and
`publishedAt <= now` (the full visibility rule is §45). `reindexAll` finishes with a prune pass that
removes anything that no longer qualifies.

### The pricingBasis policy

Two different prices are in play on a listing page, and confusing them is how storefronts end up
showing one number while filtering by another. The rule:

- **Filtering and sorting** always use `ProductListingIndex.minPricePaise` (Prompt 4; before that
  `SearchDocument.minPricePaise`): the default audience's price, exact basis in §45.
- **Display** is resolved for the caller's own group, card by card from one pricing context
  (`quoteEach`), so no card's price depends on the others on the page.
- Every list response states which was used in `pricingBasis`: `DEFAULT_GROUP`, or
  `CUSTOMER_GROUP:<code>` whenever the caller's group is not the default group.

The indexed range itself is produced by `pricingFacade.quoteEach` over every active variant, in
`listingIndex.service.ts`, which contains no pricing arithmetic at all — the index agrees with
`/pricing/quote` by construction, not by a second implementation that can drift. Search documents
copy the same numbers.

### The facet counting rule

For each facet dimension, counts are computed with **that dimension's own filters removed** while
every other filter stays applied. Ticking "Beige" therefore does not zero out "Charcoal". Zero-count
values come back with `disabled: true` rather than disappearing, so the panel never reflows under
the pointer. Only attributes that are `isFilterable` _and_ resolvable for the scoped category (via
`categoryAttributeService`) become facets. The price facet is ten equal-width buckets whose counts
sum to the result total.

Since Prompt 4 every count is a SQL aggregate over the grid's own filter (§44): unselected
dimensions share two statements, and each dimension with a selection adds one.

### The collection rule DSL

Prompt 5 validated and stored `rulesJson`; Prompt 7 evaluates it. The tree is **compiled to a Prisma
`where` object** — no `eval`, no string concatenation, no raw SQL.

- Fields: `COLLECTION_RULE_FIELDS` — categoryId, categoryPath, brandId, taxClassId, basePricePaise,
  compareAtPricePaise, attributeValueId, productType, searchKeywords, createdAt, isFeatured,
  isNewArrival, isBestSeller, isSpecialCollection, isMadeToOrder, soldCount, ratingAvgBp, tags,
  stockStatus.
- Operators: `COLLECTION_RULE_OPERATORS` — EQUALS, NOT_EQUALS, GREATER_THAN, GREATER_OR_EQUAL,
  LESS_THAN, LESS_OR_EQUAL, BETWEEN, CONTAINS, STARTS_WITH, IN, NOT_IN.
- Shape: `{ match: ALL|ANY, groups: [{ match, rules: [{ field, operator, value }] }], limit? }`.

Anything outside those lists is rejected by Zod at the boundary and again by the compiler.
`evaluate()` materialises `CollectionProduct` in one transaction and **preserves manual position
overrides** for products that still match. MANUAL collections are never touched.

### Slug redirects

`GET /catalog/resolve?path=` answers `PRODUCT`, `CATEGORY`, `COLLECTION`, `REDIRECT` or `NOT_FOUND`.
Chains were already flattened on write in Prompt 5, so a lookup is one hop; a loop guard caps it at
three anyway. `hitCount` is incremented fire-and-forget — a redirect must answer even if the counter
write loses a race.

### Cache keys

| Prefix      | Holds                                                            |
| ----------- | ---------------------------------------------------------------- |
| `sf:set:`   | Storefront settings: page sizes, popularity weights              |
| `sf:list:`  | Grids (`grid:<customer\|anon>:`) and landings by full query hash |
| `sf:facet:` | Facet counts by scope + filter hash                              |
| `sf:pdp:`   | Assembled product detail payloads                                |
| `sf:sugg:`  | Autocomplete results (60 s)                                      |
| `sf:view:`  | Per-session view dedupe windows                                  |

`catalogCacheService.invalidateStorefront()` drops the first four and runs inside every existing
catalog and pricing invalidator, so an admin edit is visible on the very next public request.
Cacheable GETs also carry an `ETag` and honour `If-None-Match` with a 304.

---

## 17. Cart, wishlist and addresses (Prompt 8)

### The lineKey formula

A cart line is identified by a deterministic key, never by a row id:

```
lineKey = sha256(productId | variantId ?? '' | sortedOptionValueIds | customizationHash ?? '')
```

Sorting the option ids is what makes it stable — the same configuration arriving with its attributes
in a different order lands on the same line. `(cartId, lineKey)` is UNIQUE, so re-adding a
configuration increments the quantity instead of creating a twin row, and ten parallel identical
adds collapse to one line of quantity ten. The trailing customization segment is reserved for
Prompt 11, so adding a configurator changes neither the formula nor the schema.

**A line's options are its variant's own values (AUDIT A-006).** `resolveLine` answers
`422 VARIANT_OPTIONS_MISMATCH` (`details.invalid`) for an option id the chosen variant - named or
resolved from the options - does not carry. The pricing loader prices only the line variant's own
values whatever a request or a stored line says, the cart line DTO lists only those, and the order
item freezes only those, so a line written before the check (or a wishlist item moved to the cart)
loses a foreign id silently instead of being priced by an option-value rule.

### The cart cookie contract

| Property   | Value                                                                       |
| ---------- | --------------------------------------------------------------------------- |
| Name       | `cw_cart` (`CART_COOKIE_NAME`)                                              |
| Payload    | `<sessionId>.<expiresAtMs>.<hmac-sha256>` signed with `CART_COOKIE_SECRET`  |
| Session id | 128 bits from `randomBytes` — never a timestamp, a counter or a customer id |
| Flags      | httpOnly, `sameSite=lax`, `secure` in production, TTL `CART_GUEST_TTL_DAYS` |

Rules that matter:

- **A read never mints a cookie.** `GET /cart` on an empty cart sets nothing; only a write that
  actually persists a guest cart calls `persist()`.
- The signature is verified with `timingSafeEqual`, so a forged cookie cannot be brute-forced a byte
  at a time.
- A tampered, malformed or expired cookie is indistinguishable from no cookie: the shopper silently
  gets a fresh cart. It is never a 500, and it never explains why it failed.
- Nothing in `cartIdentity.ts` is logged. The raw cookie and the secret must not reach a log line.
- A signed-in customer always wins over the cookie — their cart follows the account, not the browser.

**One cart per owner is a database guarantee, not a hope.** `Cart.activeOwnerKey` is
`c:<customerId>` or `s:<sessionId>` while the cart is its owner's - ACTIVE, or ABANDONED (idle: the
clean-up marks it and the owner keeps it, A-051) - and NULL otherwise, with a UNIQUE index on it.
NULLs are never compared, so any number of finished carts can coexist, and the constraint is
portable to MySQL 8, which has no partial indexes. `getOrCreate` retries on P2002 rather than
locking.

### Merge rules

Merging happens on the SERVER, inside the existing `customer-auth.service` login / OTP-verify /
register success paths. There is no second auth flow and no client-driven merge in the happy path.

| Situation                                | Outcome                                                                                                                                                  |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Line exists on both carts                | Quantities summed (`SUM_QUANTITIES`), then clamped and reported                                                                                          |
| Clamped by stock or max-order-qty        | Reported in `clamped[]` with the requested and final quantity                                                                                            |
| Product now unavailable                  | Skipped, with a reason in `skipped[]`                                                                                                                    |
| Both carts have a coupon                 | Customer's is kept, then re-validated against the merged cart                                                                                            |
| Coupon no longer valid                   | Dropped, with `couponOutcome` and `couponReason` saying so                                                                                               |
| Guest cart afterwards                    | `status=MERGED`, `mergedIntoCartId` set - never deleted by the merge; the cart clean-up deletes it `RETENTION_ANALYTICS_DAYS` after its last change (S8) |
| Guest cart the clean-up marked ABANDONED | merged as an ACTIVE one is                                                                                                                               |
| Run twice                                | Second call answers `merged: false` and changes nothing                                                                                                  |

Wishlists and recently-viewed rows follow the same session id into the account. The merge is one
transaction, once (A-093); a guest's recently viewed product the account also viewed keeps the
later view, its counts added.

**Since Part E (Phases 4–5).** Every cart write runs in `writeCart`: one READ COMMITTED transaction
that claims the cart row first, its limits decided on the lines read under that claim; a read never
writes, and a request that changes nothing opens no cart. A line whose product or variant can no
longer be sold stays in the cart as UNAVAILABLE (`lineFacts.isLineSellable`), priced 0 and outside
the totals, and blocks checkout until it is removed or saved for later. A customization is bounded
(A-025). `GET /wishlists` stores nothing and answers the `default` alias until a first save; the
product page records a view with `POST /api/v1/me/recently-viewed` (A-169). Since the Part E sweep: an add, a coupon or a checkout the
cart refuses opens no cart; autoFix and a move to the wishlist land only on the version they were
decided on (the move is one transaction with the list's save); a cart keeps one open checkout
session, and an amendment lands only on the session version it was decided on; the cart clean-up
deletes a converted cart `RETENTION_ANALYTICS_DAYS` after its conversion (A-254).

### The cart never stores authoritative money

`cartPricing.service.ts` has no arithmetic in it — not a sum, not a multiplication. It turns a cart
into a `QuoteInput`, hands it to the Prompt 6 engine and returns the resulting `PriceBreakdown`
untouched. That is why a cart response and `/pricing/quote` agree on `subtotalPaise`,
`discountPaise`, `shippingPaise`, `taxPaise`, `roundingPaise` **and** `grandTotalPaise`, rather than
merely on the total.

The `addedUnitPricePaise` / `lastUnitPricePaise` columns on a line are historical snapshots used for
exactly one thing: detecting drift. When a snapshot and the live price disagree, the difference
surfaces in `priceChanges[]` instead of being quietly papered over. Nothing displayed is ever
derived from a snapshot.

**The cart also never reserves stock.** `cartValidation.service` reads `stockQty - reservedQty` to
report availability; reservation belongs to Prompt 9's checkout.

### Validation codes

| Code                    | Severity | Meaning                                           |
| ----------------------- | -------- | ------------------------------------------------- |
| `OK`                    | INFO     | Nothing wrong with this line                      |
| `OUT_OF_STOCK`          | BLOCKING | Nothing left to sell                              |
| `INSUFFICIENT_STOCK`    | BLOCKING | Fewer units available than requested              |
| `ABOVE_MAX_QTY`         | BLOCKING | Above the per-line or per-product ceiling         |
| `BELOW_MIN_QTY`         | BLOCKING | Under the product's minimum order quantity        |
| `UNAVAILABLE`           | BLOCKING | Unpublished, archived, soft-deleted or no variant |
| `NOT_SERVICEABLE`       | BLOCKING | No shipping zone covers the cart's pincode        |
| `BELOW_MIN_ORDER_VALUE` | BLOCKING | Under the store's minimum order value             |
| `TOO_MANY_LINES`        | BLOCKING | Above `CART_MAX_LINES`                            |
| `PRICE_CHANGED`         | WARNING  | The live price moved since the line was added     |
| `MADE_TO_ORDER`         | INFO     | Built to order — ships after its lead time        |
| `COUPON_INVALID`        | WARNING  | The coupon stopped applying after a cart change   |

`POST /cart/validate?autoFix=true` clamps what it can and reports every change in `fixes[]`. It
never silently removes a line.

### New cache keys

| Prefix      | Holds                                     |
| ----------- | ----------------------------------------- |
| `addr:pin:` | Pincode autofill + serviceability lookups |

Carts are deliberately absent from the cache. A cart is per-shopper, mutable and money-bearing, so
it is always read live and re-quoted. `invalidatePricing()` drops `addr:pin:` too, so editing a
shipping zone cannot leave a stale delivery promise on an address form.

---

## 18. Orders, payments and the Route split (Prompt 9A)

### The five laws

| #      | Law                                    | How it is enforced                                                                                                                                                                                                       |
| ------ | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **L1** | The client never sends an amount       | `placeOrderSchema` is `.strict()` — a body containing `amountPaise` is a 422, not a silent ignore. Every paise is recomputed server-side at placement                                                                    |
| **L2** | An order is immutable money            | The whole `PriceBreakdown` is frozen into `breakdownJson` plus per-line `componentsJson`; reads replay the snapshot and never re-quote                                                                                   |
| **L3** | The webhook is the source of truth     | The browser's verify call and the webhook funnel into one idempotent `confirmPayment`; every event is persisted before it is acted on. Verify confirms only a payment Razorpay reports captured, read back first (A-031) |
| **L4** | Money movement is double-entry         | Order → Payment → PaymentTransfer → Settlement, Refund → TransferReversal, with `ledgerIntegrity.verifyOrder()` asserting it balances                                                                                    |
| **L5** | Nothing is held without a release path | Every `StockReservation` has an expiry and an owner; `releaseHolds()` is the single exit, driven by failure, abandonment, cancellation and the sweep                                                                     |

### The order state machine

`orderStateMachine.transition()` is the ONLY way an order's status changes. It validates the edge,
runs the guard, writes `OrderStatusHistory` in the status's own transaction, emits an event and
audits — so there is one place that decides what is legal and no way for a new caller to bypass it.
The confirmation's move (`confirmCaptureIn`, A-029) runs inside the payment's transaction instead.

**Verify reads the payment back (AUDIT A-031).** A valid checkout signature proves the shopper
finished Razorpay's checkout, not that the money was captured. `POST /checkout/verify` reads the
payment from Razorpay once (M6) and answers `outcome`: CONFIRMED only for a payment Razorpay reports
captured; PAYMENT_PENDING for an authorised one (recorded AUTHORIZED, the order keeps its hold;
Razorpay captures it in AUTOMATIC mode, the worker's reconciliation in MANUAL) or when Razorpay
could not be asked (a 200, never a 5xx hiding a payment: the webhook or the worker settles it, and
verify may be asked again); PAYMENT_FAILED for a failed attempt (the order stays payable, A-014);
REFUND_REQUESTED with `refundPaise` when the money reached an order closed or paid first (A-016).
Verify schedules the order's payment check for now, so reconciliation looks at it before its hold
lapses — and never expires an order whose hold is still running.

| From                                 | May become                                                             |
| ------------------------------------ | ---------------------------------------------------------------------- |
| `DRAFT`                              | PENDING_PAYMENT · CONFIRMED · CANCELLED · EXPIRED                      |
| `PENDING_PAYMENT`                    | CONFIRMED · PAYMENT_FAILED · CANCELLED · EXPIRED                       |
| `PAYMENT_FAILED`                     | PENDING_PAYMENT · CONFIRMED · CANCELLED · EXPIRED                      |
| `CONFIRMED`                          | PROCESSING · READY_TO_SHIP · CANCELLED · REFUNDED · PARTIALLY_REFUNDED |
| `PROCESSING`                         | READY_TO_SHIP · CANCELLED · REFUNDED · PARTIALLY_REFUNDED              |
| `READY_TO_SHIP`                      | SHIPPED · CANCELLED · REFUNDED · PARTIALLY_REFUNDED                    |
| `SHIPPED`                            | OUT_FOR_DELIVERY · DELIVERED · RETURN_REQUESTED · PARTIALLY_REFUNDED   |
| `OUT_FOR_DELIVERY`                   | DELIVERED · RETURN_REQUESTED                                           |
| `DELIVERED`                          | RETURN_REQUESTED · PARTIALLY_REFUNDED · REFUNDED                       |
| `RETURN_REQUESTED`                   | RETURNED · DELIVERED                                                   |
| `RETURNED`                           | REFUNDED · PARTIALLY_REFUNDED                                          |
| `PARTIALLY_REFUNDED`                 | REFUNDED                                                               |
| `CANCELLED` · `REFUNDED` · `EXPIRED` | _terminal_                                                             |

**Guards.** `CONFIRMED` requires `paymentStatus=CAPTURED`, or a zero-total order, or an explicit
`unpaidConfirmation` — which only the COD path sets. `REFUNDED` requires something to have been
paid. An illegal edge is a 409 `INVALID_ORDER_TRANSITION` that lists the allowed targets.

9A drives DRAFT → PENDING_PAYMENT → CONFIRMED / PAYMENT_FAILED / EXPIRED / CANCELLED. The fulfilment
edges exist now so 9B only has to call the same function.

### Order numbers

`CW/{FY}/{000001}` — the Indian financial year (April to March), because that is the boundary every
GST return and auditor works to. Allocation is a compare-and-set on `OrderSequence.lastNumber` with
a jittered retry, the same pattern inventory uses, so concurrent checkouts cannot collide and there
is no lock to port to MySQL.

### The split algorithm

`split.engine.ts` is PURE — no Prisma, no clock, no I/O.

1. Rules are filtered by `minOrderPaise` and by whether their recipient account is active, then
   ordered by **priority asc, then specificity** (GLOBAL < BRAND < COLLECTION < CATEGORY < PRODUCT),
   then id.
2. A scoped rule matches a line by product, brand, collection, or **category including ancestors**
   (the Prompt 2 materialised path), so a rule on "Sofas" also matches a "Fabric Sofas" line.
3. Each non-REMAINDER rule takes its amount from its basis: FIXED takes `valuePaise`, PERCENT takes
   `valueBp/10000` of `ORDER_TOTAL`, `ORDER_SUBTOTAL`, `LINE_TOTAL` or `LINE_SUBTOTAL`.
4. Each allocation is clamped to `maxTransferPaise` and to whatever is left. It can never go
   negative and never exceeds the remaining amount; every clamp is recorded in the row's `note`.
5. The single REMAINDER rule — or the primary account by default — receives the residue.
6. **The final amounts are produced by `shared/money.splitPaise`**, the same largest-remainder
   helper the money tests already pin, so `sum(allocations) === transferablePaise` exactly. A
   mismatch throws `SPLIT_INVARIANT_VIOLATION` rather than shipping money to nowhere.
7. Zero-value allocations are PERSISTED for audit but never sent to a provider, which rejects them.

**The canonical case:** a ₹6,000 order with a FIXED ₹1,000 rule to PARTNER_A and a REMAINDER rule to
PRIMARY allocates exactly `[PARTNER_A 100000, PRIMARY 500000]`.

**Allocations are written BEFORE the provider is called**, so the payout intent survives a failed
transfer request. **A failed transfer never rolls back a capture** — the customer's money arrived;
the transfer is marked FAILED, the order stays CONFIRMED, and `/admin/orders/:id/retry-transfers`
repairs it. COD creates allocations for reporting but no transfers.

### The webhook contract

`POST /api/v1/webhooks/razorpay`, mounted with `express.raw` **before** the JSON parser because the
HMAC is computed over the exact bytes the provider sent.

1. **Verify, then parse.** An unsigned or wrongly-signed body is a 400 and is NOT persisted —
   storing it would hand an attacker a free write.
2. **Store, answer, then act (A-033).** The route writes the `WebhookEvent` row (RECEIVED) and only
   then answers 200; it never processes and never calls Razorpay. An insert that fails, or does not
   finish within `WEBHOOK_ACK_DEADLINE_MS`, is a **503 `WEBHOOK_NOT_STORED`**, so Razorpay delivers
   the event again. The clearwood-worker's `webhook-processing` job (every 10 s) acts on it.
3. **Once, and only once.** `@@unique([provider, providerEventId])` plus a **lease** on
   `processingLockedAt` (taken when NULL or older than 5 minutes, by the worker, the re-driver and
   an admin replay alike): five simultaneous deliveries store one event and four `DUPLICATE` rows,
   and one state change follows. A redelivery of an event that never finished queues it again.
4. **Out of order is fine.** A capture arriving before the verify call confirms the order on its
   own; a stale event for an order that has already moved on is IGNORED, not an error.
5. **Nothing is dropped.** A processing failure is `status=FAILED` with its reason, retried after
   1, 4, 16, 64 … minutes up to `WEBHOOK_MAX_ATTEMPTS`, then kept for staff to replay; an event
   whose processor died is taken over when its lease runs out. A delivery accepted more than
   `WEBHOOK_REPLAY_WINDOW_MINUTES` after Razorpay created it is processed from the entity's current
   state, read back from Razorpay — never discarded, never applied from the stale copy. Settlement
   times are Razorpay's `created_at`.

Handled: `payment.authorized`, `payment.captured`, `payment.failed`, `order.paid`,
`refund.created/processed/failed`, `transfer.processed/failed`, `settlement.processed`. The
worst-case delay of a confirmation only a webhook brings is in SYSTEM_DESIGN §1 (job table).

### The reservation lifecycle

**The cart never reserves stock. Checkout does.**

```
place  → inventory.service.reserveIn(tx) + StockReservation RESERVED (expiresAt = now + CHECKOUT_HOLD_MINUTES)
         in the placement's ONE transaction with the order, its coupon slot and its split rows
capture→ inventory.service.consume()  → CONSUMED + stockQty/reservedQty -qty + ORDER_FULFILLED row, one lock
fail   → inventory.service.release() + RELEASED
expire → inventory.service.release() + EXPIRED   (the sweep)
```

**Placing an order is one transaction (AUDIT A-027, A-083).** The order (born PENDING_PAYMENT,
its DRAFT → PENDING_PAYMENT history written with it), its items and addresses, every stock hold
(`inventory.service.reserveIn`, variants locked in id order so two placements never deadlock) and
its reservation row, the coupon slot (`couponRedemptionService.reserve(…, tx)`), the split
allocations and the session's link to the order commit together or not at all: a failure anywhere
leaves nothing held and nothing to release, and a placement that outlived its claim (A-003) rolls
back whole. Two reads come before it opens: the order number (a failed placement leaves a gap in
order numbers, never in invoice numbers) and the split, computed from rules, accounts and catalog
facts (`splitService.planForPlacement`) so the transaction holds ONE connection and only inserts
(`persistPlan`) — sixteen placements at once against `connection_limit=8` all succeed
(`tests/placement-concurrency.test.ts`); before, they starved the pool. The transaction may wait
10 s for a connection and run 15 s. Reconciliation expires any DRAFT order a pre-A-027 placement
left behind (two minutes old), counts its holds as orphans, and reports every variant whose
`reservedQty` is not the sum of its RESERVED holds (`reservedMismatches`).

`inventory.service` remains the only thing that writes `stockQty` or `InventoryLedger`; the
`StockReservation` row exists so the sweep knows exactly what to hand back. Settling is a
compare-and-set on the row's status, so releasing twice returns the units exactly once. Coupons
follow the same two-phase shape through the Prompt 6 `coupon.redemption.service`.

**A held unit becomes a sale under one lock (AUDIT A-010).** `consume` settles the reservation,
drops `stockQty` and `reservedQty` together and writes the ledger row (whose id it stores on the
reservation as `inventoryLedgerIdOnConsume`) in ONE transaction under the variant's
`SELECT … FOR UPDATE`. Confirmation used to free the hold and decrement in a second transaction,
so another checkout could reserve the unit in between and the decrement then failed silently: one
piece, two confirmed orders. A consume that fails now rolls back completely and leaves the hold
RESERVED on a confirmed order. That state is never silent: `ledgerIntegrity.verifyOrder` fails
`committed_order_consumed_its_stock` (and `consumed_reservations_have_ledger_rows` for a CONSUMED
hold without its ledger row), `GET /api/v1/admin/payments/attention` lists both under `stock`, and
the reconciliation sweep retries the consume for every non-terminal confirmed order. A hold goes
back the same way (`releaseHold`, the Phase 3 sweep): settled and `reservedQty` lowered in one
transaction, where `releaseHolds` used to settle it, then give the units back in a second
transaction and log a failure - a RELEASED hold whose units stayed held, unsellable. A release that
fails now leaves the hold RESERVED on its closed order, and reconciliation gives back every hold a
closed order still keeps before it counts the orphans (`orphanReservations`: those still left).

**A payment never revives a closed order (AUDIT A-016).** The order row arbitrates between a
capture and every path that closes an unpaid order (cancel, abandon, `payment.failed`, the expiry
sweep, reconciliation). Each of those moves the status FIRST, with `expect: { paymentStatus:
'PENDING' }` on the compare-and-set, and only the caller that moved it releases the holds
(`checkoutService.closeUnpaid`). A captured payment claims the order with the same predicate
(`orderStateMachine.confirmCaptureIn`: `status = 'PENDING_PAYMENT' AND paymentStatus = 'PENDING'`).
The loser of that race never gets the other's state: a capture that loses is money for a closed
order (or a second payment for a paid one), so `recordClosedCaptureIn` records it on the order and
requests a full refund at once (reference `{orderNumber}/{paymentId}/REFUND`) instead of confirming
an order whose stock and coupon slot went back. The ledger check `closed_order_holds_no_money` fails
until it is executed, and the refund waits on the attention queue. A refund of a duplicate payment
leaves the order's status alone, and a fully refunded closed order's `paymentStatus` reads REFUNDED.

**A confirmation is one transaction; what follows it is the worker's (AUDIT A-029).**
`checkoutService.confirmPayment` takes the order's row lock, then in the same transaction moves the
payment into CAPTURED (its compare-and-set) and the order into CONFIRMED with `paidPaise`, the
history row and `confirmedPaymentId` - or, when the order no longer waits (A-016), records the
capture on it and asks for the refund. A crash leaves all of it or none. A repeat whose payment an
earlier call captured still confirms an order that has not moved (the state a pre-A-029 crash left
behind) and otherwise changes nothing, so the webhook asks it every time. What follows a
confirmation - the holds becoming the sale, the Route transfers of `confirmedPaymentId`, the
confirmation email once - is made due in the same transaction (`Order.followUpAt`) and run by the
clearwood-worker (`orderFollowUp.service`, job `order-follow-up`): steps keyed on the order's state,
each safe to run again, on a lease, retried after 1, 4, 16 … minutes with the reason in
`followUpError`. Verify (a shopper is waiting) only turns the holds into the sale before it answers;
the webhook and reconciliation, already in the worker, run every step at once. Every other status
change writes its history row in the transaction of the status (`orderStateMachine.transition`).
Cash on delivery confirms the same way (the Phase 3 sweep): `confirmCod` moves the order to
CONFIRMED with its steps due in one transaction, then runs them at once - so a process that dies in
between leaves a confirmed order the worker finishes, never sold units on an unconfirmed order that
the expiry sweep would close without them, and a failed sale no longer fails the placement. A COD
order has no Route transfers, and the confirmation email follows a payment only (its template says
the money arrived; a COD confirmation email is A-183).

**The money control sees every failure (AUDIT A-040, BC-40 – BC-42).** `ledgerIntegrity.verifyOrder`
also fails `captured_payment_confirms_order` (a payment captured on an order still waiting — the
A-029 state), `payment_status_matches_order` (the order's payment status disagreeing with its
payments — A-032), `draft_order_holds_no_stock` (a placement that died holding stock — A-027) and,
per line, `refund_lines_match_<sku>` / `refund_amounts_match_<sku>` (booked refund items against
the line counters — A-017); every check carries `unit` (`money` in paise, or `count`). A refund
Razorpay processed that the order or one of its lines cannot record is rolled back with the reason
kept on it (`REFUND_EXCEEDS_PAID`, `REFUND_EXCEEDS_LINE`), never only logged. Reconciliation also
asks Razorpay about orders closed while unpaid inside the capture window (every 6 hours), so money a
late approval brought is recorded and its refund asked for even when the webhook never came; has
the worker make the transfers of a captured payment that never got them; and isolates each step
(`stepsFailed`). `GET /admin/payments/attention` is `PaymentAttentionDto`: every entry has its
order and a `kind` — refunds unverified, stuck, unbooked or failed, money on a closed order,
reversals, stock, transfers refused or never answered, events out of attempts, and orders whose
follow-up steps keep failing.

**The payment settings are in effect (AUDIT A-037).** Each payment setting lives in ONE place, its
`AppSetting` row, and is read where it acts through `paymentSettingsService.read()` (cached under
the settings namespace for at most 30 s; `PUT /admin/payments/settings` writes the fields in one
transaction and drops the cache, the storefront's public map included): the COD switch, limit and
fee and the methods list decide `methods[]` and place by one rule (`onlineRefusal`/`codRefusal`);
the hold decides a session's and an unpaid order's `expiresAt`; capture mode and window go with
every Razorpay order and reconciliation; the split switch decides whether an order placed now is
split (orders placed while it was on keep their plan); the cancellation window bounds a shopper's
own cancel of a CONFIRMED or PROCESSING order (`cancelDecision(order, window)`, WINDOW_CLOSED,
`cancellableUntil`; staff are never bound; 0 hours = staff only). The COD fee is an incidental
charge of the supply: the engine adds it after free shipping (`COD_FEE`, kind SHIPPING, source
`PAYMENT_METHOD`) into `shippingPaise`, taxed at the goods' rates like shipping, and the session's
quote hash includes the fee shown, so a fee changed mid-checkout is a PRICE_CHANGED. The env keys
`COD_ENABLED`, `COD_MAX_ORDER_PAISE`, `COD_FEE_PAISE` and `CHECKOUT_HOLD_MINUTES` only give a new
install its first values; `RAZORPAY_ENABLED` and `SPLIT_ENABLED` say what the server can do at all
(`availability`), which no setting widens. `autoConfirmCod: false` is refused (422
SETTING_NOT_AVAILABLE): COD confirms on place and no staff hold exists (D2). The env-only order
number prefix is no longer copied into a row.

**Guest cash on delivery is capped and can ask for a confirmed number (AUDIT A-026, lead decision
D2).** Cash on delivery confirms an order and takes stock off sale with nobody's money behind it,
so one buyer may hold only a few undelivered COD orders (PENDING_PAYMENT through
OUT_FOR_DELIVERY) at once: per phone, per email, per device (the guest's signed cart cookie,
stored on the order as `deviceId`) and, over 24 hours, per public address - the payment settings
`codMaxOpenPerPhone` 2, `codMaxOpenPerEmail` 2, `codMaxOpenPerDevice` 3 and `codMaxPerIpPerDay` 5
by default (`codLimits`). A guest is counted by the session's contact, a signed-in customer by the
account's own phone and email; loopback and private addresses are never counted (behind a proxy
that does not forward the client every shopper would share one). The session shows a forecast
(methods[] COD `OPEN_ORDER_LIMIT`); place decides inside its transaction: the COD order's payment
row is written with the order, and a placement first locks one `CodGuard` row per key (a SHA-256,
never the phone or email) in key order, then counts - so racing placements for one phone are
counted one after another and exactly the cap gets through. With `codGuestVerification` OTP, a
guest confirms the session's mobile number by a one-time code first (`POST
/checkout/{id}/contact/code`, then `.../contact/verify`; methods[] COD `CONTACT_UNVERIFIED` until
then; changing the number un-confirms it). The API refuses OTP while no code can reach a shopper
(`otpDeliverable`: production with the log driver), the routes are off there (404
CAPABILITY_OFF), and the setting is not in effect if that changes later. COD still confirms on
place; staff-confirmed COD holds are waived (D2) unless the owner revisits them.

**Cash on delivery money is recorded (AUDIT A-038, lead decision D3).** "COD collected" (`POST
/admin/orders/{id}/cod-collected`, permission `payment.cod.collect`, an Idempotency-Key required,
a CRITICAL audit row) records the cash a crew or courier took on an order out for delivery or
delivered, once, in its own transaction (`codCollectionService`): the COD payment moves PENDING ->
CAPTURED (`capturedPaise`, `collectedById`, `collectionReference`) and the order takes `paidPaise`
= the amount due from 0, `duePaise` 0 and `paymentStatus` CAPTURED, each by a predicated write -
never the online capture claim, so no status, stock, Route transfer, refund or
capture-on-a-closed-order path moves. The COD payment row now commits with the order (A-026), and
the parcel check counts what was collected (`cod_allocated_equals_due`: the parcels carry what is
due plus what the COD payment took). Cash not recorded `codCollectionAlertDays` (3) after delivery
is a COD_UNCOLLECTED entry on the attention queue. A COD refund is paid by staff outside the system
(bank transfer or UPI): it is requested and approved as any refund, then executed with
`payout {method, reference}` (the UTR), which the claim records before anything is booked
(`refundService.executeOffline`; no provider call, no bank details); verification finishes one a
crash left PROCESSING from that record. Courier remittance comes with Shiprocket (Phase 4).

**GST documents add up (AUDIT A-036, A-075, A-076, lead decision D1).** Tax is computed per head
(`gstOnTaxable`, `gstFromInclusive` in shared/money): intra-state, CGST and SGST are each the
line's taxable value at half the rate, rounded half-up, and the line's tax is their sum, so they are
always equal; inter-state, IGST is the full rate rounded once. A line's tax can differ by a paisa
from the full rate rounded once, so a whole-rupee total can move by ₹1 at a boundary (taxable
100,127 paise at 18 %: 118,100, not 118,200); breakdowns say `engineVersion` 3 and orders keep the
heads they were priced with. A line's tax covers its goods and its share of the delivery charge
(the engine taxes the delivery at each line's rate), so the refund calculator splits each head once,
losslessly, between the two (`lineTaxParts`). A refund of units returns their share of what is LEFT
of the line - its value and each head, spread over the remaining units - and booked refunds count
each head per line (`OrderItem.refundedCgstPaise`, `refundedSgstPaise`, `refundedIgstPaise`), so
three one-unit refunds return exactly the line's tax. The delivery charge goes back once, whole,
with the tax the lines charged on it (`Refund.shippingPaise` and its heads,
`Order.refundedShippingPaise`); the rounding once, with the refund that returns the last unit
(`Refund.roundingPaise`, `Order.refundedRoundingPaise`). A refund freezes all of it when requested
(`RefundItem` heads), so its parts add up to its amount; refunds in flight claim their heads,
delivery and rounding as they claim units (A-017), execution checks them again (409
REFUND_LINE_EXCEEDED), booking moves each counter by a predicated write, and un-booking a refund
Razorpay failed (A-013) is all or nothing. A cancelled paid order's refund is built by the same
calculator from what is still refundable (`refundService.requestCancellationRefund`), so its credit
note reverses the order's tax; only when the lines no longer account for the money the order holds
(an amount-only refund from before Phase 3) is it recorded as an amount, logged. Credit notes print
the stored heads, a delivery row with its own tax and the rounding, total what the rows add up to,
and are refused when a refund's parts disagree with its amount (409 CREDIT_NOTE_MISMATCH, before a
number is allocated) or when it records none (422 CREDIT_NOTE_NOT_ISSUABLE, NO_PARTS: money the
order did not take, or a cancellation refund from before this change). A refund may name no line
once every unit has gone back, to return the delivery charge with its tax and the rounding left (a
return never includes the delivery); and the preview answers the calculator's refusals with 422,
as raising a refund does.
The ledger adds `refund_tax_heads_match_<sku>`, `refund_shipping_matches_order`,
`refund_rounding_matches_order`, `refunded_cgst|sgst|igst_within_invoice` and
`refund_parts_sum_to_amount_<number>`.

**A refund leaves the order to its parcels (AUDIT A-078).** A refund no longer changes the order's
`status`. Booking one sets `paymentStatus` - PARTIALLY_REFUNDED, then REFUNDED once all the money
is back; a duplicate payment's refund leaves the order CAPTURED. It is set inside the booking
transaction (`syncPaymentStatusIn`), and un-booking resets it the same way. The order's status is
then re-derived from its parcels (`shipmentService.syncOrderStatus`). The old way left a partly
refunded order at PARTIALLY_REFUNDED, a status no parcel could move, so it never shipped,
delivered or emailed. Instead, units a refund takes back before any parcel carries them are taken
off the shipping: each refund item freezes `withdrawnQty` at request, under the order lock. That
count holds while the refund is live (requested through processed), is given back when it fails or
is rejected, and is re-checked before a FAILED refund is retried (409 once a parcel took those
units). A return's refund withdraws nothing. What remains to ship, the fulfilment status and the
ledger's shipping checks all subtract withdrawn units, and count only parcels going out: a return
parcel never counts as shipped (the Phase 3 sweep), or the unit never sent would be owed no more. A shipment re-checks its quantities under
A refund that fails gives its withdrawn units back at once: every path to FAILED derives the
order's fulfilment again, so an order fulfilled without them reads PARTIALLY_FULFILLED (the sweep). A shipment re-checks its quantities under
the order lock, so two drafts can no longer both take a unit. Shipments may also start from
DELIVERED (a unit owed again) and from PARTIALLY_REFUNDED: orders from before this change keep
their status, the state machine gives that status its fulfilment edges, and `npm run
orders:refund-status` (dry run, then `-- --apply`) corrects only their `paymentStatus`. An order
with money refunded stays uncancellable (reason REFUNDED): a cancel would put back on sale units a
refund already restocked - and the cancel's compare-and-set says so too, so a refund booked after
the rule was asked turns the cancel into 409 ORDER_CHANGED. A refund still on its way at a cancel
restocks nothing: the cancel returned every sold unit, and marks the order's refunds still due to
restock as restocked in its own transaction (`restockRequested` stays as staff asked), while
`refundService.restock` claims `restockedAt` before it moves stock (the Phase 3 sweep). A paid
order's cancel raises its REQUESTED refund in the cancel's own transaction (A-337): the status, the
units back on sale, the drafted parcels, the customer's message, the refund and the audit rows of
both commit together or not at all, so a failed cancel changed nothing and may be sent again. Raising
a refund writes rows only; its execution (Razorpay) comes later. The holds are given back after the
commit; one that cannot be at once is logged and left to reconciliation's orphan step, and the cancel
is still answered. Reconciliation's "cancellation refunds" step (`payment-reconciliation`, cancelled
within 7 days, paid, no `…/CANCEL/REFUND` refund) stays for orders an earlier release cancelled
without their refund; the request is keyed on the order and takes only what is still held.

**A checkout whose order can no longer be paid starts over (AUDIT A-080).** One order per
checkout session still holds (A-003): a replayed placement answers the same order. It now also
answers its provider, latest `providerOrderId` and `prefill`, exactly as the first answer did
(`checkoutService.toPlaceResult`). `requiresPayment` is true only while that order can still be
paid on that provider order: PENDING_PAYMENT, and not paid or authorised. Once an order has failed
at the provider, expired or been cancelled, its session lets go of it the next time it is used
(`releaseClosedOrder`, predicated on that order). Init on the same cart, PATCH, the contact-code
routes and place then work towards a new order, instead of answering with the dead one or refusing
with CHECKOUT_ALREADY_PLACED.

### Redaction rules

`redactProviderPayload()` in `drivers/payment/payment.driver.ts` is the single gate. Anything stored
in `Payment.rawResponseJson`, `PaymentTransfer.rawResponseJson` or `WebhookEvent.payloadJson` passes
through it first.

- Replaced with `[REDACTED]`: `key_secret`, `secret`, `password`, `token`, `authorization`,
  `card_number`, `number`, `cvv`, `expiry_month`, `expiry_year`, `pin`, `signature`,
  `webhook_secret`.
- Kept: `last4` — it is what lets support say "the card ending 4242" without holding a card number.
- The Razorpay key secret is used to build an `Authorization` header and to sign; it is never
  logged, never placed in an error body and never stored. A test scans every stored payload for it.

### New cache keys

None. Orders and payments are never cached: they are money, they change under you, and a stale
answer about what somebody paid is worse than a slow one.

---

## 19. Fulfilment, shipping and returns (Prompt 9B)

### Verified vs unverified provider paths � READ THIS BEFORE GO-LIVE

| Driver       | Status                                              | Notes                                                                                                                                               |
| ------------ | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `manual`     | **VERIFIED**                                        | Admin-driven fulfilment. The default, and what a furniture business actually starts with: a sofa goes on our own truck, an admin drives the status. |
| `mock`       | **VERIFIED**                                        | A complete offline courier simulator used by the tests: couriers, AWB, pickups, timelines, NDR, RTO, cancellation, and injectable failures.         |
| `shiprocket` | **UNVERIFIED � DO NOT SHIP REAL ORDERS THROUGH IT** | See `backend/src/drivers/shipping/shiprocket.shipping.driver.UNVERIFIED.ts`.                                                                        |

**No live Shiprocket account has ever existed for this project and no live call has ever been
made.** The Shiprocket client was written from published documentation. That makes its
authentication scheme, its webhook body shape and its `x-api-key` header convention documented
facts � but **the endpoint paths in its `PATHS` map are convention and are unverified**, as are the
response field names each parser reads. No test in this repository can catch a wrong path, because
every test runs against the mock.

The file is named `.UNVERIFIED.ts` on purpose. Unverified integration code is more dangerous than
absent integration code: it looks finished, so nobody re-checks it before go-live.

`SHIPPING_DRIVER` defaults to `manual`. Shiprocket is **ON HOLD**: it is used only with
`SHIPROCKET_ENABLED=true`, its three credentials and, in production, `SHIPPING_PROVIDER_VERIFIED=true`.
Anything less falls back to `manual` with a startup WARN - a half-configured courier never stops the
API from booting - and a Shiprocket provider row switched on in the admin is refused with
`SHIPPING_PROVIDER_DISABLED`.

### Prompt 17 go-live checklist � shipping

- [ ] Create a Shiprocket API user (Settings ? API ? Add New API User).
- [ ] Validate **every** path in `PATHS` against the sandbox; correct them in that one map.
- [ ] Confirm the response field names each parser reads.
- [ ] Run one real end-to-end shipment: create ? AWB ? pickup ? track ? cancel.
- [ ] Confirm a real webhook is received, verified and applied.
- [ ] Only then set `SHIPPING_PROVIDER_VERIFIED=true` and `SHIPROCKET_ENABLED=true`.

### One webhook inbox, not two

Courier events reuse the Prompt 9A `WebhookEvent` table with `provider = "shipping:{CODE}"`. One
inbox, one replay mechanism, one place an admin looks when something is wrong. The same three rules
apply: verify before parsing, persist before acting, process once under a compare-and-set lock.

### A timed-out shipping call is never retried blindly

Every mutating provider call first claims a deterministic key in `ProviderOperation`. A duplicate
key means _already attempted_, so the call is refused and reconciliation is demanded instead. A
duplicate charge can be refunded; a duplicate wardrobe on a lorry cannot.

### Unrecognised courier statuses change nothing

`mapProviderStatus()` returns null for anything it does not recognise, and the shipment is left
where it is with the raw status recorded. Guessing a parcel forward is how a customer gets told
their sofa was delivered to an empty house.

### Cash on delivery is collected once (AUDIT A-007)

The forward parcels still going to the customer collect exactly `Order.duePaise` between them:
once, never once per box, never nothing. `planCod` in `shipment.service.ts` decides it under the
order's row lock (`shipmentRepository.lockOrder`, always the first lock in the transaction) whenever
a parcel is drafted, handed to a courier, cancelled, returned or lost:

- a parcel a courier has been told about (an AWB onwards) keeps its amount;
- the parcel being handed to a courier takes everything still outstanding, so the first parcel to
  leave collects, and the courier (or the docket) is told the amount after it was decided;
- the rest sits provisionally on ONE parcel still ours to change (DRAFT or READY);
- a CANCELLED, RTO_DELIVERED or LOST parcel collects nothing and its amount moves to that open
  parcel, in the transaction that cancels it (courier updates reallocate in `syncOrderStatus`).

The ledger check `cod_allocated_equals_due` holds the invariant for every COD order with a live
forward parcel; with nothing open left to carry a lost parcel's amount, it fails rather than the
shortfall disappearing. Two drafts at once queue on the order lock, so only one collects.

---

## 20. Refund execution hardening (9B addendum H0-H6)

Refund execution is the most dangerous code in the project: it moves real money, it is reachable
from several places at once, and its failures are silent. These are the decisions that keep it safe,
and the reasoning behind each - because the reasoning is what stops someone "simplifying" them later.

### H1 - the execution lock lives in the database, not the process

`Refund.executionLockedAt` plus a conditional `updateMany` is the only thing that decides who
executes a refund. **Prompt 17 runs PM2 with several workers**, so a process-local mutex or an
in-memory Set protects nothing: each worker would hold its own and both would call the provider.
A stale lock older than `REFUND_LOCK_TIMEOUT_MINUTES` may be reclaimed **only** by
`reconciliation.verifyPendingRefunds()` - never by a user action, because a human cannot tell a dead
worker from a slow one.

### H2 - the over-refund guard is part of the write

Every money increment carries its own predicate:

| Write                           | Predicate                               |
| ------------------------------- | --------------------------------------- |
| `Order.refundedPaise`           | `refundedPaise <= paidPaise - amount`   |
| `PaymentTransfer.reversedPaise` | `reversedPaise <= amountPaise - amount` |

Read-then-write cannot work here: between the read and the write, another worker refunds. Five
parallel 40% refunds against one order produce exactly two successes and three rejections, and the
ledger still balances - that is a test, not an aspiration.

### H3 - deterministic reference, and intent recorded before the call

`Refund.clientReference` is sent to the provider and is unique. Before any provider call we persist
and commit the intent (`PROCESSING`, plus `TransferReversal` rows as `PENDING`). On retry we
**always** ask `fetchRefundsForPayment()` and adopt a refund carrying our reference rather than
creating a second one.

### H4 - a timeout is UNKNOWN, not FAILED

This is the distinction the whole design turns on. `classifyProviderError` returns:

- **TERMINAL** - the provider read it and said no. Nothing moved. -> `FAILED`.
- **RETRYABLE** - it demonstrably never landed. -> `FAILED`, safe to retry.
- **UNKNOWN** - timeout, reset, ambiguous body. It may well have succeeded. -> `PENDING_VERIFICATION`.

The default is UNKNOWN, deliberately. A `PENDING_VERIFICATION` refund cannot be executed, approved
or edited from any route (403 `REFUND_AWAITING_VERIFICATION`); only reconciliation resolves it, by
asking the provider. Marking a timeout as FAILED is how a customer gets refunded twice.

### H5 - exactly one side reverses

`capabilities().reversesTransfersWithRefund` makes this a single explicit decision. If the provider
reverses linked-account transfers as part of the refund, we record what it did and call
`reverseTransfer` for nothing; otherwise we plan and issue them ourselves. Doing both double-counts.
Razorpay advertises `false` here on purpose: we reverse explicitly so every reversal is recorded
against the transfer it undoes and the ledger can be verified.

The reversal write is one transaction - predicate and row update together. They were briefly
separate, and the ledger immediately caught a transfer incremented with no PROCESSED row behind it.

### H6 - what the ledger now asserts

Added to `verifyOrder`: processed refunds equal `Order.refundedPaise`; per-transfer reversals equal
`reversedPaise` and never exceed `amountPaise`; a refund never reverses more than its own value;
total reversed never exceeds total transferred; and nothing sits in `PROCESSING` or
`PENDING_VERIFICATION` past the lock timeout without appearing in the needs-attention queue at
`GET /api/v1/admin/payments/attention`.

**A pre-existing check was wrong.** `paid_equals_captured_minus_refunded` asserted
`paidPaise === captured - refunded`, which only ever passed because Prompt 9A could never process a
refund. Refunds accumulate in `refundedPaise` and do not reduce `paidPaise`, so it is now
`paid_equals_captured` plus `refunded_within_paid`.

### H0 - the repository refuses secrets

`scripts/check-secrets.mjs` runs in the test suite (against `git ls-files`) and as
`npm run check:secrets:staged` for a pre-commit hook. `.gitignore` only protects files nobody has
added yet; `git add -f` walks straight past it, and a real `.env` committed once is in the history
forever.

### H7 - refund capacity is RESERVED, not checked

`Order.refundReservedPaise` and `PaymentTransfer.reversalReservedPaise` hold capacity across the
provider call, using the same reserve/confirm/release shape `StockReservation` and
`CouponRedemption` already use. Nothing new was invented, because the problem is not new: it is two
shoppers racing for the last sofa, with money instead of stock.

**Why a check cannot work.** A check answers _"is there room right now"_. By the time the provider
replies - seconds later, over a network - another worker may have taken that room. A reservation
answers _"the room is mine"_, and holds it for the duration of the call. That is the entire
difference between two concurrent refunds both seeing the same money as available and only one
getting it.

**A remote system''s validation may never enforce a local invariant.** Razorpay rejecting an
over-refund is a happy accident, not a guarantee: it can be relaxed, versioned, or simply absent on
another provider. The mock therefore has `setPermissiveRefunds(true)`, and a test proves that five
parallel 40% refunds still succeed exactly twice against a provider that would have allowed all
five. The provider''s own check remains only as defence in depth.

**Sequence.** Reserve (predicated, all-or-nothing, committed) -> provider call -> then:

| Outcome     | Action                                                              |
| ----------- | ------------------------------------------------------------------- |
| success     | confirm: `refundReservedPaise -= amount`, `refundedPaise += amount` |
| TERMINAL    | release - the provider read it and said no                          |
| RETRYABLE   | release - it demonstrably never landed                              |
| **UNKNOWN** | **HOLD**                                                            |

**Why UNKNOWN holds.** Releasing capacity for a refund that may have succeeded lets a second refund
through; if the first one did land, the customer is paid twice. Holding costs nothing but a
temporarily lower ceiling. This mirrors the stale-lock rule exactly: only `reconciliation`, having
asked the provider what actually happened, may convert a hold into confirmed or released. No route,
no admin button, no retry.

The ceiling is reservation-aware everywhere - `refundCalculator.maxRefundablePaise` subtracts
reserved capacity, so a refund that could never execute cannot even be _requested_.

Ledger additions: `refundedPaise + refundReservedPaise <= paidPaise`;
`reversedPaise + reversalReservedPaise <= amountPaise` per transfer; and a non-zero reservation must
belong to a refund in `PROCESSING` or `PENDING_VERIFICATION` - capacity held by nothing is capacity
nobody will ever release.

### A unit is refunded once; a return is completed once (AUDIT A-017)

H7 reserves capacity at EXECUTION, and `OrderItem.refundedQty` moves only after the money has, so a
return refund plus a manual refund of the same chair (or two clicks on "Complete") both used to
pass the calculator and execute while the order total still covered them. Now:

- **Request.** `refundService.request` takes the order's row lock and calculates as if every refund
  still in flight (requested, approved, executing, unverified, or executed but not yet applied) had
  already been paid: `withOpenClaims` adds their units and amounts to the lines, and the ones not yet
  reserved to `refundReservedPaise`. A unit or rupee already claimed is refused with 422
  `REFUND_CALCULATION_INVALID`; parallel requests queue on the lock (the refund number is drawn
  under it too). A failed, rejected or cancelled refund claims nothing.
- **Execution.** The same per-line test runs again inside the H7 reservation transaction, before
  the provider call (`assertLinesStillFit`), against every OTHER open refund: a retried FAILED
  refund whose units have been taken since answers 409 `REFUND_LINE_EXCEEDED` and calls nobody.
  The old per-line guard ran after the money had moved and could only log.
- **Return completion.** `returnService.complete` claims the return (INSPECTED -> COMPLETING) before
  anything moves; a second caller gets 409 `RETURN_ALREADY_COMPLETING`. Each line restocks through
  `inventoryService.restockReturnItem`: `qtyRestocked` moves by a predicate on the row's own
  columns in the transaction that writes the stock and its RETURN ledger row. The refund is
  requested with `clientReference = {returnNumber}/REFUND` (unique), so a completion a dead request
  left in COMPLETING is finished, not repeated, by the next `complete` after the two-minute lease.

Refunds recorded without lines (the cancel path's amount-only refund) claim money, not units; the
execution-time money guard above still holds against them on its own.

---

## 21. Guardrails added before Prompt 9B item 6

### OpenAPI documentation debt (owner: Prompt 15/16)

`api.test.ts` asserts that **every mounted Express route is either documented or listed in
`docs/openapi-debt.json`**. The debt file starts at **176 routes** inherited from Prompts 1-8 and
**may only shrink**: adding an entry fails the test, and `DEBT_CEILING` in `api.test.ts` is the
ratchet.

The old check asserted only that the 119 documented paths _exist_. It said nothing about the 176
mounted routes that were never documented, which is exactly how they accumulated unnoticed.

The route list is read from the **live Express router stack**, not from the route files, so a route
that is written but never mounted does not count as covered.

Mostly `admin/catalog` (70) and `admin/pricing` (42). Everything from item 9 onward documents
itself; the backlog is burned down in Prompt 15/16.

### The UNVERIFIED quarantine is now enforced by eslint

`no-restricted-imports` forbids importing `*.UNVERIFIED.*` anywhere except
`drivers/shipping/index.ts`, the factory. The env gate stopped production _booting_ on the
unverified Shiprocket client; nothing stopped a developer importing the class directly.

### `stockQty` has exactly one writer, enforced

`scripts/check-stock-writes.mjs` (`npm run check:stock`, also asserted in `repo-hygiene.test.ts`)
fails if `stockQty` appears in a Prisma `data:` payload outside `inventory.service.ts`. Creating a
variant at `stockQty: 0` is exempt: that is an opening balance, not a movement.

Tests now set stock through `tests/helpers/stock.ts`, which calls `inventoryService.adjust`. The
scaffolding therefore exercises the same compare-and-set production uses and leaves real
`InventoryLedger` history. It previously wrote `stockQty` directly with a comment claiming that was
fine � the guard found two more instances than the audit had spotted by eye.

### Stale TODOs removed

`collection.admin.service.ts` carried `TODO(Prompt 7): evaluate rulesJson`. Prompt 7 shipped
`storefront/collectionRules.service.ts`, which compiles the rule tree to a Prisma filter and is
mounted on three admin routes. The comment was stale; there is **one** evaluator and the admin
preview and storefront listing share it. `catalog.routes.ts` carried three similarly stale TODOs for
Prompts 5, 6 and 7.

---

## 22. Returns are an admin-operated process (scope decision; lead decision D2 (Phases 4–5))

**Customer-initiated returns stay FROZEN behind `FEATURE_CUSTOMER_RETURNS`, default `false`.** A
customer asks by phone, WhatsApp or email, and staff raise and run the return in the admin. Each one
needs a conversation about collection; a self-service form would mostly create requests somebody has
to ring back about.

### What staff do

1. **Raise** it from the order (`POST /api/v1/admin/orders/{orderNumber}/returns`, listed as
   `RAISE_RETURN` in the order's `allowedActions`), with an `Idempotency-Key`: the lines and units,
   the reason, an optional note and the resolution: REFUND (to the payment it came from), EXCHANGE
   (arranged by staff) or NONE. There is no store credit. Only delivered units come back, each once.
   The window (the admin's `fulfilment.return_window_days`, counted in whole IST days from the first
   delivery; `RETURN_WINDOW_DAYS` only seeds it) binds staff too; a late return is raised only on
   purpose (`outsideWindow: true`, audited as a warning).
2. **Approve** all or some units, or **reject** with a reason (staff-only text).
3. **Arrange the collection** outside the system and record it on the return: who collects
   (`pickupBy`, a courier's name or "our van") and when (`pickupAt`, an IST day or date-time),
   editable until inspection (`UPDATE_PICKUP`).
4. **Receive** the goods, **inspect** each line (only RESELLABLE units may go back on sale), and
   **complete**: resellable units are restocked through `inventory.service`; the refund is raised for
   the units received, priced by the refund calculator (the return's amounts are that same preview),
   then approved and executed like any refund (to source; owner decision O1). A return is priced
   after the order's other open returns raised before it, as their refunds will take their units, so
   two returns of one line each pay their own units and the one taking the order's last units gives
   the rounding back; its refund pays the approved amount whichever completes first. When it cannot
   (fewer units arrived than were approved, or the order changed after the approval), the refund is
   re-priced, never refused: it pays what is owed now, and its note says why. A line whose stock change
   fails at completion does not stop it: the reconciliation run puts those units back later.
5. **Cancel** a return the customer no longer sends (`CANCEL`, until the goods are back).

Every step is one transaction with the order's move it causes (S1): the order is RETURN_REQUESTED
while any return is open, RETURNED once one completed and none is open, and DELIVERED again when every
return was rejected or cancelled. Staff cannot set RETURN_REQUESTED or RETURNED by hand, nor move an
order by hand while one of its returns is open (409 `RETURN_OPEN` names it). A refund by hand never
takes a unit an open return holds (409 `REFUND_UNITS_IN_RETURN` names the return, A-219), nor does
its retry after it failed: it is
refunded through the return, or the return is cancelled first.

### What the shopper sees

`GET /api/v1/me/orders/{orderNumber}` carries `returns`, read-only: each return's number, status,
lines and units, the collection day, and its refund's state, amount and date; never an inspection
note, a reason or a name staff typed. The order's timeline tells the shopper when a return was raised
and when it was completed; a rejection or a cancellation is the team's entry, and the returns list
words it. The storefront says "To return something, contact us"; there is no return form. With
`FEATURE_CUSTOMER_RETURNS` on, the shopper's own return routes answer the same `ShopperReturnDto`.

### What the flag does

| Surface                                                                          | Behaviour                            |
| -------------------------------------------------------------------------------- | ------------------------------------ |
| `GET/POST /api/v1/me/orders/{orderNumber}/returns`, `/returnable`                | **404** while the flag is off        |
| `/api/v1/me/orders/{orderNumber}/shipments`                                      | unaffected: tracking is not a return |
| `GET /api/v1/me/orders/{orderNumber}` (`returns`)                                | always: the read-only summary        |
| All `/api/v1/admin/returns/*`, `POST /api/v1/admin/orders/{orderNumber}/returns` | unaffected, always enabled           |

**404 and not 403, deliberately.** A 403 says "this exists and you may not have it", which is untrue
and invites support tickets.

### What stays frozen, by decision

No customer return form, no return policy pages, no return-specific notification templates (the
enum values exist; no template references them), no store credit, no replacement-order mechanism for
an exchange (staff place it; A-221 asks what an exchange records). Turning the flag on needs a
customer UI and the return notification templates.

## 23. Standing rule G1 - no tautological assertions

**Any assertion of equality, determinism, checksum match, or "no differences" must be paired with an
assertion that the compared value is non-trivial.**

An empty set equals an empty set. Two zero-byte buffers are byte-identical. The SHA-256 of nothing
matches the SHA-256 of nothing. A test that only proves `a === b` proves nothing when both sides can
be empty, and it will keep passing after the thing it guards has stopped working.

This rule exists because it has already failed twice in this codebase:

- The PDF renderer returned zero bytes because PDFKit flushes asynchronously and `doc.end()` only
  starts the write. The determinism test compared two empty buffers and printed "DETERMINISTIC
  true".
- The OpenAPI test asserted that 119 documented paths existed while 176 mounted routes were
  undocumented. The filtered list came out empty because the comparison was against the wrong set.

### What it requires

| Assertion                   | Must also assert                                             |
| --------------------------- | ------------------------------------------------------------ |
| Byte or buffer comparison   | minimum size, and the expected leading marker (e.g. `%PDF-`) |
| Checksum equality           | the checksum is not the hash of empty input                  |
| "set A equals set B"        | A is non-empty                                               |
| "no drift after a re-run"   | the counted collection has rows                              |
| "no failing checks"         | checks actually ran, and the expected ones by name           |
| A reconciled figure matches | the figure is non-zero                                       |

Asserting a _specific_ emptiness is not a tautology and needs nothing extra: a cleared cart is
genuinely empty, a leaf category genuinely has no children, and a refund with nothing to reverse
genuinely produces no reversals. The rule targets assertions where emptiness is an accident rather
than the point.

### Enforcement

Ledger assertions go through `backend/tests/helpers/ledger.ts`, which asserts both "nothing failed"
and "something ran" in one call, so the vacuous form is not reachable by copy-paste:

```ts
expectLedgerOk(report, { minChecks: 10, mustInclude: ['invoice_total_matches_order'] });
```

## 24. Notifications (9B slice C)

**A notification is a consequence of a business event, never a participant in it.**

`notificationService.dispatch()` cannot throw into a caller. If the mail server is down the order
was still placed and paid for; failing the request would leave the customer charged and looking at
an error, and rolling back would be worse. This is asserted, not asserted-in-a-comment: a test
forces the mail driver to reject during a real paid checkout and then verifies the order is
`CONFIRMED`, `paidPaise` is intact, and the failure is recorded.

Every attempt writes a `NotificationLog` row - `SENT`, `FAILED` or `SKIPPED`. Silence is the one
outcome that is not allowed, because "we never told the customer" has to be answerable afterwards.

### The eight templated events

`ORDER_PLACED`, `ORDER_CONFIRMED`, `PAYMENT_FAILED`, `ORDER_SHIPPED`, `OUT_FOR_DELIVERY`,
`ORDER_DELIVERED`, `ORDER_CANCELLED`, `INVOICE_ISSUED`. The remaining `NOTIFICATION_EVENTS` values
are raised internally and deliberately have no template: nobody needs an email because an AWB was
allocated. There are **no return templates** while customer returns are frozen (section 22).

`SHIPPED`/`DELIVERED`/`INVOICE_READY` were renamed to `ORDER_SHIPPED`/`ORDER_DELIVERED`/
`INVOICE_ISSUED` so the enum reads as one lifecycle. The values were only ever referenced as
`z.enum(NOTIFICATION_EVENTS)`, so nothing else moved.

The shipment events are driven off the **derived order status** in `shipmentService.syncOrderStatus`,
not off individual shipments, so a three-parcel order gets one "delivered" email when the last box
lands rather than three.

### Interpolation is a key lookup, nothing more

Templates are admin-editable, which makes the substitution engine security surface. `{{token}}`
accepts `[a-zA-Z0-9_]` only - it cannot express a property path - and resolves against a flat
`Record<string, string>` using `Object.hasOwn`. There is no `eval`, no `new Function`, no property
traversal. `{{constructor}}`, `{{__proto__}}` and `{{order.customer.email}}` are all just unknown
tokens.

Unknown tokens behave differently by environment, on purpose:

| Environment | Behaviour                               | Why                                                 |
| ----------- | --------------------------------------- | --------------------------------------------------- |
| test / dev  | **throws** `NOTIFICATION_UNKNOWN_TOKEN` | a typo is a defect and must stop the build          |
| production  | renders `''`                            | a typo must not take down order confirmation emails |

The dispatch catch-all re-throws that one error outside production, otherwise a template defect
would be swallowed into a log line and the "fails loudly" rule would be theatre. A test renders
every seeded template against a real order's context to catch typos at source.

### Recipients are masked at write time

`ravi.kumar@example.com` is stored as `ra***@example.com`; `+919876543210` as `+91******3210`.
Masking on display would leave plaintext in the table, and the table is what ends up in a backup, a
support export or a screenshot in a ticket. The mask is lossy and irreversible: enough to recognise
an address you already know, not enough to contact anybody.

### Routes

`GET/PUT /admin/notifications/templates`, `GET /admin/notifications/logs`. There is deliberately
**no send route** - a button that emails "your order has shipped" when it has not is a way to lie
to a customer from the console - and **no log delete**, because the log is the evidence.

## 25. Reports (9B slice D)

Six CSV reports behind one route: `SALES_SUMMARY`, `GST_HSN_SUMMARY`, `SPLIT_PAYOUT`,
`REFUND_SUMMARY`, `TOP_PRODUCTS`, `INVENTORY_MOVEMENT`. Six near-identical routes would be six
places to forget the date cap.

**Nothing is stored.** A report is generated from the ledger on request, so the figure in the file
is the figure the ledger holds now, not one that was true when somebody last pressed a button.

**The range is mandatory and capped at 366 days.** An unbounded aggregate over every order ever
placed is a denial of service the operator inflicts on themselves, usually at month end.

**Formula escaping is not optional.** Reports carry product names, and a name of
`=cmd|' /C calc'!A0` executes when the file is opened in Excel. The existing `escapeCsvValue`
prefixes any cell starting `= + - @ \t \r` with an apostrophe; a test round-trips a genuinely
malicious product name through `INVENTORY_MOVEMENT` and asserts it comes out inert.

### Every report reconciles against an independent figure

A report nobody checks is a number nobody should trust, so each total is matched against a value
computed from rows the report did not read:

| Report               | Reconciled against                                                     |
| -------------------- | ---------------------------------------------------------------------- |
| `SALES_SUMMARY`      | the sum of the order snapshots                                         |
| `GST_HSN_SUMMARY`    | per-item tax, and separately against `SALES_SUMMARY`'s order-level tax |
| `SPLIT_PAYOUT`       | transfers minus **reversal rows** from the ledger                      |
| `REFUND_SUMMARY`     | processed refund rows, and `Order.refundedPaise`                       |
| `TOP_PRODUCTS`       | the sum of `lineTotalPaise`                                            |
| `INVENTORY_MOVEMENT` | inward minus outward from `InventoryLedger`                            |

`SPLIT_PAYOUT` emits `reversedFromRows` **and** `reversedFromCounter` side by side. They are two
independent records of one fact, and a report built on the counter alone could never notice the
counter drifting - which is exactly the bug that got through earlier in this prompt.

G1 applies to all of it: every reconciliation also asserts the compared figure is non-zero, because
`0 === 0` passes on an empty database.

## 26. CMS (Prompt 10A)

### The block registry is the contract

`shared/src/cms/blockRegistry.ts` is the single definition of what a block type is, and both the
backend validator and the Prompt 13 renderer read it. Each of the 22 entries carries a label, a
category, a Zod schema, a default config, and — declaratively — the config **paths** where its
media ids and entity references live:

```ts
mediaFields: ['slides[].mediaId', 'slides[].mobileMediaId'],
referenceFields: { productIds: ['productIds'], collectionIds: ['collectionId'] },
```

Because location is declared rather than coded, `mediaIdsIn()` and `referencesIn()` walk any block
type generically. There is **no `switch (type)` anywhere in the services**, which is what makes
"adding a block type is registry entry + Zod schema + React component, nothing else" true rather
than aspirational. A `BlockType` with no registry entry fails a test that iterates the enum.

### Save-time schema vs publish gate

**This is the same concept as the product publish gate in section "Publish gate" above, applied to
pages.** A thing may be stored half-finished; it may not be _shown to customers_ half-finished.

|                  | Products (Prompt 5)                                                        | Pages (Prompt 10A)                                                      |
| ---------------- | -------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Save-time schema | product create/update schema — a `DRAFT` may lack media, price, category   | `blockRegistry[type].configSchema` — a hero slider may have zero slides |
| Publish gate     | `POST /admin/catalog/products/:id/publish` → 422 `PRODUCT_NOT_PUBLISHABLE` | `POST /admin/cms/pages/:id/publish` → 422 `PAGE_NOT_PUBLISHABLE`        |
| Behaviour        | returns **every** blocker at once                                          | returns **every** blocker at once                                       |

The save-time schema has to be tolerant or the builder is unusable: an admin drags a hero slider
onto the canvas and it has no slides yet. `publishSchema` is the stricter one the gate applies, and
it is only declared where it differs. Page blockers are `NO_BLOCKS`, `NO_TITLE`,
`BLOCK_INCOMPLETE` (with the block id, type and failing config path) and `BLOCK_REFERENCE_MISSING`
(with the offending ids) — so an editor fixing a homepage does not do it one 422 at a time.

### Drafts and the published revision (lead decision D3, Phases 4–5)

A page's own fields and blocks are its draft; customers see only a frozen revision. Publish runs the gate above, freezes the draft into a `PageRevision` (`snapshotJson`, and `contentHash`: the sha256 of the canonical snapshot, block ids and raw configs left out) and points the page at it (`publishedRevisionId`). It writes the live revision's `liveSlug`, `liveTitle`, `liveType`, `liveNoIndex` and `liveAt` beside the pointer for the public lookups. Schedule does the same into `scheduledRevisionId` (`scheduledSlug`, `scheduledAt`): validated and frozen when scheduled, and made live at its time by the outbox topic `page.schedule.due`. A live page stays live until then.

Every public read (render, home, resolve, sitemap, search documents, SEO meta, menu `PAGE` items, the enquiry form check) reads the live revision. Block windows and device visibility still apply at render time, and products, collections, categories and media still resolve live: one deleted since the publish drops, as before.

One transition table, `PAGE_TRANSITIONS`. Every page write takes the page row first, so a publish freezes a whole draft. Status moves are compare-and-set in one transaction with their revision, redirect, audit row and outbox rows (409 `PAGE_CHANGED`, `INVALID_PAGE_TRANSITION`). The admin DTO answers `allowedActions` from the same table.

Publish means live now (A-101, BC-53): a future start becomes now; the end stays unless the request moves or clears it; an end already passed is 422 `PUBLISH_WINDOW_ENDED`. Answers carry `state`, `liveFrom` and `liveUntil`. Date-only and zone-less times are IST.

`hasUnpublishedChanges` compares the draft's hash with the newest frozen revision (the scheduled one while it waits, else the live one). Discard changes copies that revision back into the draft. Restore copies an older one into the draft through today's sanitiser, iframe hosts and caps (422 `REVISION_NOT_RESTORABLE`). Both keep the replaced draft as a revision; neither touches the live page or writes a redirect.

A page holds its draft slug, its live URL and its scheduled slug (`SLUG_TAKEN`, `details.heldAs`). The redirect from the old live URL is written when the new slug goes live. Pruning never deletes the live or scheduled revision. Media usage counts the draft and both frozen revisions.

A page the previous release published, not yet given its revision, is served from its rows by that
release's rule until the worker's `cms-snapshot-live` job, its first write or `npm run
cms:snapshot-live` gives it one (DB_MIGRATION_PLAN §4an).

### Hydration query budget

`GET /content/home` hydrates the seeded home page in a **measured 35 SQL statements**
(`QUERY_BUDGETS.HOME`, ceiling 46, `query-budgets.test.ts`). At Prompt B1 the page had 13 blocks and measured 41 (ceiling 50).

It was **125** until Prompt B1 batched the pricing context loader (section 27). Roughly 17 of the
41 are the pricing engine — now a flat cost — and hydration's own overhead is the remaining ~24,
guarded separately at **30**, and it is flat.

The ceiling alone is a weak guard, so `cms-hydration.test.ts` also asserts the property a ceiling
cannot express: **adding five blocks must cost exactly zero extra queries**. That is what fails the
moment somebody fetches per block. The renderer works in phases — collect what every block wants,
batch-fetch it, then map — and issues no queries at all after the mapping starts.

If the budget is ever exceeded the fix is batching, not a larger number.

**Each product block lists what its source's page lists (A-328, A-349, A-350).** A block
drawing from a collection shows the first `limit` products of the collection's own page in its
order (position, then the product's id), read for every collection on the page in one window
statement (`cmsHydrationRepository.collectionMembers`). One drawing from a category shows the
first products of the category's own page (`GET /catalog/products?categorySlug=`, no filter):
its live subtree, a rule category's fact, the listing's own `where()` and default order (most
popular first; newest first for New Arrivals), one branch per category in one statement
(`productQueryService.firstOfCategoryPages`, `listingRepository.firstOfEach`), its scope
worked out from the one tree read (`scopeFromTree`, `liveSubtreeIds`). With
`catalog.show_out_of_stock` off, every product block leaves out-of-stock products out by the
listing's `IN_STOCK` (collections and categories before the cut, products picked by hand by the
card's `isVariantAvailable`), read through the cached settings. FAQ accordions read each
visibility's first FAQs in one window statement; a testimonials block reads the ones it names by
id. Never one read shared by several groups and cut per group in memory. CATEGORY_CIRCLES carry
`listingCount` (BC-12) beside `productCount`. The popularity recompute drops the CMS renders with
the listings it re-sorts. `cms-hydration.test.ts` compares blocks with their pages and asserts
one members statement for one block or two.

### Caching and the keys

Rendered pages are cached per **(slug, customer group, device)**, because all three change the
answer: group changes prices inside product blocks, device drops whole blocks. Caching on slug
alone would serve a wholesale customer retail prices. Keys are registered in the one key map in
`catalogCache.service` — `cms:page:`, `cms:banner:`, `cms:faq:`, `cms:help:`, `cms:set:`,
`cms:sitemap:` — and invalidated from the write paths.

### The sanitiser allowlist

One allowlist, used by `CUSTOM_HTML`, `RICH_TEXT` and help articles, wrapping `sanitize-html`
rather than hand-rolled: a regex sanitiser is a well-known way to ship an XSS hole, and
`<scr<script>ipt>` defeats the naive version.

- **Schemes:** `http`, `https`, `mailto`, `tel`. `javascript:`, `vbscript:` and `data:` are absent
  by omission. Images are `http`/`https` only — a `data:` image is how an SVG-with-script arrives.
- **Dropped entirely, content and all:** `script`, `style`, `textarea`, `noscript`, `template`.
  Untagging leaves the payload sitting in the document as text, which is still the payload.
- **No `style` attribute**, no `on*` handlers, no `<form>`, no `<object>`.
- **Iframes** only from whitelisted hosts (`cms.whitelisted_iframe_hosts`, merged with built-in
  defaults). An iframe left without a `src` after filtering is removed rather than left standing.
- `target="_blank"` links gain `rel="noopener noreferrer nofollow"`.

Sanitising happens at **write** time and the result is stored; the raw input is kept in
`rawConfigJson` so an editor can keep working on what they wrote. Read paths never run a parser —
that would put it on the hot path of every render, and would mean the stored bytes are not the
bytes we vouched for.

**Help categories since Phases 4–5 (A-277).** Each write is one READ COMMITTED transaction: an edit
checks its version first, then writes the fields, the parent and every path below on a move or a
new slug, then announces, and a refusal saves nothing. A delete locks the category (FOR UPDATE)
before counting what is in it, and a create or a move share-locks the category it writes into
(FOR SHARE), so nothing lands in a category being deleted: it is named in the delete's 409
(`details.conflictsWith`) or refused with 404.

### FAQ categories, hidden branches and windows (the Part G sweep, Phases 4–5)

**FAQ categories (A-279)** follow the help tree: a delete locks the category (`FOR UPDATE`) before counting its FAQs (409 `FAQ_CATEGORY_HAS_FAQS`, `details.conflictsWith`), and a FAQ's create or move share-locks the category it goes into (404 on `faqCategoryId`). **Hidden means the branch:** a help category shoppers can open is shown, and so is every category above it, and an article is public only in such a category (`shownCategory`, `shownArticle`). The announcement bar is answered only while `site.announcement_enabled` is on; a COUNTDOWN_DEAL past its `endsAt` leaves the render; banners and bars refuse a window ending before it starts and a switch-on with an end already passed (422 `PUBLISH_WINDOW_ENDED`); a block's type change is held to the per-type caps; a menu's PAGE link to a URL a page holds or held is shown only while it opens a live page.

**A block shows only what shoppers can open (A-315's class).** A product block shows a
collection's products only while the collection is live (`liveCollectionWhere`) and a category's
only while it and every parent are live (`categoryService.liveIds`); the HERO_SLIDER takes the
banners `GET /content/banners` answers for its placement without a target. Help articles are
search documents only while shoppers can open them (`shownArticle`), and the SEO preview's
`noIndex` follows the sitemap's predicates.

### Answers are shared DTOs (A-151, BC-39, Phases 4–5)

The CMS, content, settings and search routes answer their shared DTOs (`shared/src/types/cms.ts`, `types/storefront.ts`; mappers in `backend/src/modules/cms/cmsDto.ts`), never a row. A JSON column is answered parsed beside its text (`openingHours` beside `openingHoursJson`) until Phase 8 removes the text (A-151, BC-39).

## 27. Pricing loads in O(1) queries (Prompt B1)

`pricingContext.loader` used to do three lookups PER LINE inside its build loop: two `Category`
queries to expand ancestors, and one `VariantAttributeValue` query. A quote therefore cost
`18 + 3n` queries, which meant a 40-line cart issued 135. That cost was on every listing page,
every PDP, the cart, checkout and every CMS product block, and on a remote database each one is a
network round trip.

All three are now batched across every line before the loop runs. **A quote costs 18 queries
whether it has 1 line or 40.**

| Scenario                            | Before | After   |
| ----------------------------------- | ------ | ------- |
| `quoteCart`, 1 line                 | 20     | 20      |
| `quoteCart`, 10 lines (a real cart) | 45     | **18**  |
| `quoteCart`, 25 lines               | 90     | **18**  |
| `quoteCart`, 40 lines               | 135    | **18**  |
| Home page, 13 blocks / 28 products  | 125    | **41**  |
| Product listing, 24 products        | 156    | **87**  |
| PDP                                 | 106    | **100** |

Category ancestors still resolve through the materialised `path` prefix exactly as before - the
expansion is simply computed once for every distinct category on the page and handed out from a
Map, instead of being recomputed per line.

`pricing.engine.ts` is untouched and still pure. Only the loader changed.

### How invariance was proved, and why not with a fixture

The obvious approach - record every breakdown before, replay after - was built and then thrown
away, because the control experiment failed: the ORIGINAL loader could not reproduce its own
recording either, 83 of 200 cases apart. The seed creates coupons and discount rules with windows
relative to its own wall clock, so which rules are live depends on WHEN the database was seeded.
A fixture recorded on Tuesday goes red on Thursday for reasons that have nothing to do with
pricing, and a test that cries wolf gets re-recorded until it means nothing.

`pricing-invariance.test.ts` proves it the stronger way instead. The rewrite touched exactly two
things, and both are compared against the original implementations - kept in the test file as
reference code - in the same database and the same process:

- the category expansion, for **every product in the catalog**
- the variant option values, for every default variant
- and both again across every line of 200 seeded-random quote cases

The engine is pure, so identical inputs give an identical `PriceBreakdown` and an identical
`contextHash`. That covers the whole catalog rather than a sample frozen at one moment.

## 28. Middleware factories cannot be mounted bare (Prompt B1)

Three times on this project a middleware FACTORY has been passed to Express as a handler. Express
calls it with `(req, res, next)`, throws away the handler it returns, never calls `next`, and
the request hangs until it times out. It cost a 30-second stall each time and is invisible in a
unit test.

**TypeScript does not catch it.** A probe confirmed that both of these compile clean:

`const handler: RequestHandler = optionalAuth;` and `router.get('/x', optionalAuth);`

because Express's `RequestHandler` call signature is checked bivariantly and its router overloads
widen. A return-type brand therefore cannot close the hole - the problem is the FACTORY being
accepted, not what it returns. So it is closed two other ways:

- **eslint** `no-restricted-syntax` over `backend/src/routes/**` and `app.ts` flags the known
  factory names used as a bare argument to a router method.
- **`tests/middleware-contract.test.ts`** walks the live Express stack and fails if any mounted
  handler has arity below 2, since every real middleware takes `(req,res,next)` or
  `(err,req,res,next)` while a factory takes its configuration. It also proves the check can
  fail, by mounting a deliberate factory and asserting it is caught.
- A behavioural backstop calls every mounted GET and fails if one never responds, so a hang shows
  up as a fast red test rather than a stalled CI job.

The factories are: `authenticate`, `optionalAuth`, `idempotency`, `validate`,
`requirePermission`, `requireAnyPermission`, `requireAllPermissions`, `requireRole`,
`authRateLimit`, `csrfProtection`.

## 29. The test suite (Prompt B1 Task 3)

**446s -> 63s warm, 259s cold.** 760 tests, nothing skipped or weakened.

Three changes, in order of how much they bought:

**A seeded TEMPLATE database, cached and copied.** `tests/global-setup.ts` migrates and seeds
once into a template in the OS temp directory, keyed by a hash of `prisma/schema.prisma`,
`prisma/migrations/` and everything under `prisma/seed/`. Change any of them and it rebuilds;
change none and a re-run skips the seed entirely - that is the 259s/63s difference.
`tests/setup.ts` then gives each test FILE its own file-copy.

**Parallel files.** A copy per file means there is no shared sqlite writer to serialise behind, so
`fileParallelism` is on. It also means no test can leak state into the next file, which removes a
class of order-dependent flakiness.

The ordering trick in `tests/setup.ts` matters: `DATABASE_URL` is set BEFORE anything imports
`src/config/prisma`, because the client reads the URL when the module is first evaluated. That is
why the imports in that file are dynamic.

**argon2 cost from config.** The suite hashes hundreds of passwords and the production profile is
memory-hard by design. `NODE_ENV=test` selects argon2's own minimum (1024 KiB, t=2) - still
argon2id, still salted. `tests/password-params.test.ts` asserts production, development, staging
and an UNSET `NODE_ENV` all get the OWASP profile, so this can never become a silent weakening of
a real security control on a live box.

**Also fixed:** the migrate and seed steps are subprocesses that load `backend/.env` rather than
vitest's overrides, so they now receive explicit local driver settings. Without that the suite
failed to boot the moment a developer pointed their `.env` at a real S3 bucket - the test
bootstrap must never depend on anyone's cloud configuration.

## 30. Site content is searchable (Prompt B1 Task 4)

`SearchDocument` accepted `PAGE` and `HELP_ARTICLE` from 10A but nothing ever wrote them. The
indexer now does: published, in-window, non-`noIndex` pages and published help articles, indexed
from the SANITISED html flattened to text, because that is the copy a reader actually sees.

Triggered through the existing emitter: the CMS cache invalidators emit `content.changed`, and
the subscriber reindexes and prunes. `reindexAll` covers every type: categories, collections, brands, pages, help articles and products, and counts each (BC-71).

Help category **re-parenting is implemented**, using the same `utils/materializedPath`
`recomputeSubtree` the category tree uses rather than a second implementation. A rejected move -
depth cap or cycle - restores the previous parent and recomputes, so nothing is left half-moved.

## 31. Performance budgets (Prompt B2 Task 2)

Development runs on SQLite over a local file, where a query costs microseconds and a hundred of
them are invisible. Production runs on a hosted MySQL over a network, where every query is a round
trip. A page issuing a hundred queries is free on a laptop and is a tenth of a second of pure
latency before any work is done. Budgets are therefore a COUNT, not a duration: counts are
deterministic and reviewable, durations depend on whichever machine ran the test.

The table lives in `backend/src/perf/queryBudgets.ts` and is enforced by
`backend/tests/query-budgets.test.ts`. Numbers are measured cold, with page caches dropped.

| Path                                | Before B2 | Now     | Ceiling | Scale-invariant          |
| ----------------------------------- | --------- | ------- | ------- | ------------------------ |
| PDP `GET /catalog/products/:slug`   | 100       | 79      | 88      | n/a                      |
| Listing `GET /catalog/products`     | 87        | 46      | 52      | yes - 6, 24, 48 products |
| Home `renderHome`                   | 41        | 41      | 46      | yes - 13 and 18 blocks   |
| `quoteCart`                         | 18        | 18      | 20      | yes - 1 and 40 lines     |
| Cart read `GET /cart`               | 50 / 77   | 36 / 36 | 42      | yes - 1 and 10 lines     |
| Checkout init `POST /checkout/init` | -         | 80      | 90      | yes - 1 and 5 lines      |
| Search `GET /search`                | 91        | 52      | 58      | yes                      |
| Category landing                    | 3         | 3       | 6       | n/a                      |
| Admin order detail                  | -         | 42      | 48      | n/a                      |

**Scale invariance is asserted as equality, not as a ceiling.** A ceiling cannot tell a batched
query from an N+1 whose list happens to be short in the seed data. The test compares the per-table
READ profile at two response sizes and requires it to be identical. Writes are counted but not
compared exactly, because a fire-and-forget event handler may or may not land inside the
measurement window; a per-line WRITE pattern is still caught, since at one line against ten it
would differ by nine rather than by one.

**Targets that were not reached.** The brief asked for 25 on the PDP, the listing and the home
page. None is reachable without changing a displayed price, because one `quoteCart` costs 18 on
its own and every priced page inherits that floor. The PDP is 79 because it issues three quotes
that cannot be merged into one cart - the variant price deltas, the product itself at the
requested quantity with coupon and pincode, and the related rail - and merging any two changes the
cart subtotal that free-shipping thresholds, cart-level coupon allocation and quantity tier bands
are evaluated against. Each ceiling is its measured floor plus a small margin, and the reason is
recorded in the table's `note` field.

**Raising a budget requires a recorded justification, not an edit.** Every entry that missed its
original target carries the floor and the structural reason in `note`. The test asserts that a
note exists. Changing a number without adding the reasoning turns the budget into a rubber stamp.

### Deduplication is allowed; caching over an N+1 is not

These look similar and are not. `backend/src/utils/requestScope.ts` is the allowed one and its
header states the rule; this section exists so the distinction is not cited later for the wrong
thing.

**Allowed - request-scoped deduplication of identical work.** Two places in ONE request ask for
the same thing with the same arguments, and the second joins the first's in-flight promise.
Nothing is remembered past the response, so a write in the next request is seen immediately. The
PDP's three quotes share the half of the pricing context that does not depend on the lines -
customer group, default tax class, shipping zone and rates, active rules, the first-order check -
and the product rows and category ancestry when two quotes ask for the same set. That is what took
the PDP from 100 to 86 to 79 and the cart read from 43 to 36.

**Banned - caching to meet a budget.** A cache in front of a per-item query pattern leaves the
pattern in place. The first request after an invalidation still pays it, the cost still grows with
the number of items, and the budget passes while the problem is untouched.

**The test that separates them:** does the number of queries grow with the number of items in the
response? If yes, batch the query - a memo only moves the cost. A key that is constant for the
whole request, or that names an entire set rather than one line of it, cannot grow with the item
count and is deduplication. A key containing one item's id can, and is not.

The two N+1s B2 removed were batched, not memoised: the cart resolved a gallery per line
(`galleryResolver.resolveManyProductGalleries` now issues one `IN` query), and the facet builder
re-read the same attribute-value pairs once per filterable attribute (`facet.service.ts` now reads
them once per distinct candidate set).

## 32. Seeded data does not move with the wall clock (Prompt B2 Task 1)

A database that is a function of WHEN it was created cannot support a reproducible bug report, a
stable demo or a recorded fixture. `backend/prisma/seed/epoch.ts` exports `SEED_EPOCH` - read from
the environment, defaulting to `2026-01-01T00:00:00.000Z` - plus `epochPlus`/`epochMinus` and the
named windows (`ALWAYS_ACTIVE_FROM`, `LONG_EXPIRED_*`, `NOT_YET_STARTED_*`) every seed file uses
instead of arithmetic on `Date.now()`.

`scripts/check-seed-dates.mjs` (`npm run check:seed-dates`, part of `npm run check`) fails the
build on `Date.now()` or a bare `new Date()` anywhere under `backend/prisma/seed/`, and fails if it
finds no files to scan so it cannot pass by looking at nothing.
`backend/tests/seed-determinism.test.ts` runs the guard against a synthetic offender to prove it
catches one, and prices the same cart at the epoch and 400 days later to prove the result is
identical.

**A correction to the premise.** B2 was written on the understanding that coupon and discount-rule
validity windows were seeded relative to the wall clock, so which rules were live depended on when
the database was seeded. That is not what was happening. Recording 200 pricing fixtures, deleting
the template database, seeding again from scratch and diffing gives 0 of 200 differences. The 83
of 200 that Prompt B1 saw were a fault in the fingerprint, not in the seed: cuids appear inside
component codes such as `ADJ_<cuid>`, and the normaliser matched only strings that were entirely a
cuid, while a word-boundary pattern also failed because `_` is itself a word character. With
`/c[a-z0-9]{24}(?![a-z0-9])/g` the fixtures are byte-identical across independent seeds, and
`backend/tests/pricing-fixture.test.ts` now asserts that against a committed 200-case fixture.

The anchoring was still worth doing, but for the honest reason rather than the assumed one: it
fixes demo cart idle times, order expiry, the homepage countdown and `publishedAt` stamps. It is
not a pricing fix, because pricing was never broken.

## 33. Query visibility in development (Prompt B2 Task 3)

`DEBUG_QUERY_COUNT` adds `X-Query-Count` and `X-Query-Ms` to every response and logs the count,
the total database time, the slowest statement and its duration under `query count`. It defaults
on in development, off elsewhere, and is FORCED off in production however the variable is set -
the slowest-statement text can contain data, and the header would describe the shape of the
database to a caller. `resolveQueryCountDebug` in `config/env.ts` holds that rule and is asserted
directly, including that setting the variable in production does not switch it on.

The budgets test only sees the paths someone remembered to add; this is the other half, so an N+1
on a route with no budget is visible while it is being written.

**Why it is built the way it is.** Prisma reports statements through an event emitter that does
not preserve async context: inside a `$on('query')` handler the request's storage is already gone
and the obvious implementation counts zero. A client extension does keep context, so every
operation brackets itself in `perf/queryInsights.ts` and the emitter credits its statements to
whichever operation is innermost. One consequence: the exported `prisma` is an extended client and
an extended client has no `$on`, so `config/prisma.ts` also exports `prismaEvents`, the
unextended client, for listener registration. The header is written from a wrapped
`res.writeHead` rather than `res.end`, because `compression` replaces `res.end` after this
middleware and has already flushed the head by the time the original is reached.

## 34. Concurrency is measured, not asserted (Prompt 17A)

SQLite took one writer at a time, so every concurrency guarantee in this codebase was designed
against a database in which the races could not happen. MySQL at REPEATABLE READ runs them for
real. Moving over turned four green tests red, and the first two diagnoses of why were both wrong.

### The rejection-classification contract

`backend/tests/helpers/concurrency.ts` runs N operations at once and puts every outcome in exactly
one bucket, decided by error CODE and never by message text:

| Bucket    | Meaning                                                                                                                         |
| --------- | ------------------------------------------------------------------------------------------------------------------------------- |
| OK        | it succeeded                                                                                                                    |
| REFUSED   | the guarantee working - limit reached, capacity exhausted. The ONLY bucket that may be counted as "the rule held"               |
| CONTENDED | a compare-and-set or optimistic-lock miss the application surfaced instead of resolving. The caller did nothing wrong. A defect |
| INFRA     | pool timeout, connect error, deadlock. The operation never reached the guarantee, so it is not a result of anything             |

An unclassifiable rejection fails the test loudly. `expectNoInfrastructureFailures` is asserted
before any judgement, because a count that includes INFRA measures the harness, not the code.

**It has now overturned two confident diagnoses.** The coupon test fired twelve operations through
a pool of five and returned exactly five successes, which looked conclusively like connection
starvation. Raising the pool to fifteen changed nothing: the real cause was a SECOND, unrelated
five - `MAX_CAS_ATTEMPTS`. Then the refund H2 failure was read as a MySQL concurrency defect and
measured zero contention and zero infrastructure failures; nothing had raced at all, and the fault
was in how capacity was claimed. The lesson is the general one: a bucketed measurement beats a
plausible story, and a number that matches your hypothesis is not evidence that it caused it.

### Predicated writes replace read-then-CAS

Three services read a row, computed a new value, and wrote it back with the old value pinned in
the WHERE clause, retrying a fixed number of times. That is invisible on SQLite and wrong on
MySQL: it fails for callers who had capacity, and a bounded retry turns into a refusal.

The replacements, in order of preference:

- **The test belongs in the WHERE clause, compared against the row's own columns.**
  `coupon.redemption.service.ts` increments `usedCount` only where it is below `usageLimit` - as a
  Prisma field reference, so there is no snapshot to go stale. `refundReservation.ts` claims order
  and transfer capacity with one `UPDATE ... WHERE paid >= refunded + reserved + amount`, because
  column arithmetic cannot be expressed in a Prisma filter.
- **An explicit row lock, when the decision needs several columns and a derived value.**
  `inventory.service.ts` opens its transaction with `SELECT id ... FOR UPDATE`, so both stock
  floors are evaluated under the lock that the write will take.

**A money write and its ledger row commit together or not at all.** The coupon slot and its
`CouponRedemption`, the stock balance and its `InventoryLedger` row, are each one transaction. The
coupon version previously compensated with a decrement in a catch block, which leaked a slot
permanently if the process died between the two statements. Compensation was deleted, not hardened.

### The nine-guarantee register

Recorded so the list cannot quietly shrink. "Measured" means a genuinely concurrent test exists.

| #   | Guarantee                                                                                                     | Measured                                                                                                                                                                                                                          | Status | Relies on                                                                                                                                                                                                         | Explicit?                            |
| --- | ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| 1   | Coupon two-phase redemption                                                                                   | 10 OK / 2 REFUSED / 0 / 0; unlimited 12 / 0 / 0 / 0                                                                                                                                                                               | HOLDS  | predicated UPDATE with a field reference, in one transaction with the redemption row                                                                                                                              | explicit                             |
| 2   | Stock adjust and its ledger                                                                                   | 10 OK / 0 / 0 / 0                                                                                                                                                                                                                 | HOLDS  | `SELECT ... FOR UPDATE` + one transaction                                                                                                                                                                         | explicit                             |
| 3   | Refund over-refund guard (H2)                                                                                 | 2 OK / 3 REFUSED / 0 / 0                                                                                                                                                                                                          | HOLDS  | `UPDATE ... WHERE paid >= refunded + reserved + amount`                                                                                                                                                           | explicit                             |
| 4   | Refund capacity reserved, not checked (H7)                                                                    | 2 OK / 3 REFUSED / 0 / 0                                                                                                                                                                                                          | HOLDS  | the same predicate, claimed before the provider call                                                                                                                                                              | explicit                             |
| 5   | Refund execution lock (H1)                                                                                    | covered by the H2/H7 runs                                                                                                                                                                                                         | HOLDS  | null-lock predicate on the refund row - still in the database                                                                                                                                                     | explicit                             |
| 6   | Gapless order numbering                                                                                       | 10 OK / 0 / 0 / 0, distinct and gapless                                                                                                                                                                                           | HOLDS  | read-then-CAS that RETRIES (250 attempts, jittered) rather than throwing                                                                                                                                          | explicit, but retry-budget dependent |
| 7   | Gapless document numbering                                                                                    | 10 OK / 0 / 0 / 0 outside a transaction; inside callers' transactions 6 OK / 4 REFUSED (rolled back), values 1..6; the first numbers of a new year while the issue holding the first fails: 2 OK, 1 and 2                         | HOLDS  | the series row created first, committed on its own (`documentSequenceRepository.ensure`); then one atomic INSERT … ON DUPLICATE KEY UPDATE in the issuing transaction; the row lock is held to the commit (A-079) | explicit                             |
| 8   | One ACTIVE cart per owner                                                                                     | 10 OK / 0 / 0 / 0, one row, one id                                                                                                                                                                                                | HOLDS  | insert arbitrated by the unique index on `activeOwnerKey`, with a terminal read                                                                                                                                   | explicit                             |
| 9   | Sign-in throttle claim (A-020)                                                                                | 50 at once: 5 OK / 45 REFUSED / 0 / 0; over HTTP 5 password checks                                                                                                                                                                | HOLDS  | predicated UPDATE on `cooldownUntil` holding the row, one transaction                                                                                                                                             | explicit                             |
| 10  | One-time code budgets and resend cooldown (A-020, S3)                                                         | one client one number 10: 5 / 5 / 0 / 0; many clients at 18 of 20: 2 / 8 / 0 / 0; one client at 28 of 30: 2 / 8 / 0 / 0; ten clients one number: 1 / 9 / 0 / 0; 20 unrelated: 20 / 0 / 0 / 0                                      | HOLDS  | `OtpSendGuard` rows locked in key order, then read and write in one READ COMMITTED transaction (REPEATABLE READ deadlocked 16 of 20 unrelated sends)                                                              | explicit                             |
| 11  | One claim per unproven account (A-212)                                                                        | an email and a phone proof held after their read: 1 claims / 1 detached, 8 runs                                                                                                                                                   | HOLDS  | a predicated UPDATE on the row's own columns, the sessions revoked in its transaction                                                                                                                             | explicit                             |
| 12  | One password write per proof (BC-76)                                                                          | two held after their read: 1 OK / 1 401 (a first password; a customer's change; an admin's change)                                                                                                                                | HOLDS  | a predicated UPDATE on `passwordHash`                                                                                                                                                                             | explicit                             |
| 13  | One use per link (A-212 class)                                                                                | two held after their read: 1 OK / 1 `RESET_TOKEN_INVALID` (a customer's reset; an admin's invite)                                                                                                                                 | HOLDS  | a predicated UPDATE on `consumedAt` before anything the link allows                                                                                                                                               | explicit                             |
| 14  | One closure per account; never over a block (S1)                                                              | two closures held after their password check: 1 closes, 1 finds it closed (one DELETE row); a block landed during the check: nothing erased                                                                                       | HOLDS  | `SELECT … FOR UPDATE` on the Customer row, first in the closure's transaction                                                                                                                                     | explicit                             |
| 15  | No account write lands on a closed account (A-212 class)                                                      | reset, confirmation, profile change, proven and password sign-in, staff block, each held after its read while the account closed: nothing written                                                                                 | HOLDS  | predicated UPDATEs on `deletedAt IS NULL` (and the status they may not leave); the reset and the confirmation decide under `SELECT … FOR UPDATE` on the Customer row (A-246)                                      | explicit                             |
| 16  | A reset link sets nothing on an account whose number was proven meanwhile (A-246)                             | a reset held after its read, and after spending its link, while the number's owner claims the account by a code: 400, nothing set; held after spending its link while the holder proves a number on the profile: 400, nothing set | HOLDS  | `SELECT … FOR UPDATE` on the Customer row in the reset's transaction, deciding on the email it read and the number's proof                                                                                        | explicit                             |
| 17  | A confirmation link proves an email beside a proven number only for the account's own session (A-246 sibling) | a signed-out confirmation held after its read while the holder proves a number: 401, nothing set, the link unspent; the holder's session then confirms (200)                                                                      | HOLDS  | `SELECT … FOR UPDATE` on the Customer row; the link spent in that transaction only when the address is proven                                                                                                     | explicit                             |
| 9a  | Optimistic locking (`updateVersioned`)                                                                        | 1 accepted / 4 STALE_RESOURCE                                                                                                                                                                                                     | HOLDS  | `updateMany` predicated on `version`                                                                                                                                                                              | explicit                             |
| 9b  | `Idempotency-Key` replay                                                                                      | 1 created / 4 told in-flight, one product                                                                                                                                                                                         | HOLDS  | unique index on `(scope, key)` claimed before the handler runs                                                                                                                                                    | explicit                             |

Guarantee 7 holds by locking since A-079: a document's number is taken in the transaction that records it, and a rollback gives it back. Guarantee 6 is the one that holds by retrying rather than by locking. It measured clean at
ten-way concurrency, and their miss path retries instead of throwing, so contention is never
reported as a refusal - but the margin is a retry budget, not a lock, and that is worth knowing
before invoice volume grows.

One deadlock has been found (A-079, Phases 4–5): the first number of a new GST series was inserted inside the issuing transaction, and when that issue rolled back while two others waited for the row, one waiter died with MySQL 1213. The series row is now created, committed on its own, before the issuing transaction opens (`5b57c54`; `concurrency-numbering.test.ts`). No other deadlock or lock-wait timeout has been observed.

Two notes from Phases 4–5. A test that must see a transaction waiting on a row lock reads
`performance_schema.data_lock_waits`, which is live; `information_schema.INNODB_TRX` is a cache
refreshed only after 100 ms without a reader, so a polling loop never sees a new wait. And
`ENTITY_NAMES` in `backend/src/repositories/versioned.ts` names each versioned record in words for
its 404 and 409 ("This help category was changed by someone else"); the `entity` of
`updateVersioned` and `refuseVersionMiss` is typed by it, so a new versioned record needs its name
there.

**Never spy on the extended client.** The exported `prisma` is an extended client, a composite proxy: `vi.spyOn(prisma, '$transaction')`, or a spy on a model delegate such as `prisma.cart.updateMany`, is not undone by `vi.restoreAllMocks()`, which leaves the method undefined for the rest of the file (`de6f730`). Refuse the repository's method instead, and force a race in the database: a transaction of the test's own holds the lock, and the test polls `performance_schema.data_lock_waits` joined to `data_locks` until the racing writes wait (`tests/helpers/heldRace.ts`; `b732497`, `8d13d9d`).

**Lock first, then read.** Prisma's `update` of one record on MySQL reads the row (a plain `SELECT`) before its `UPDATE`. Under REPEATABLE READ that read fixes the transaction's snapshot, so a transaction whose first statement is `update` reads, after its lock, the data as it was before the lock: the menu claim missed a sub-item committed by the write ahead of it (`d4a3eb0`). A lock every later read must follow is a `SELECT … FOR UPDATE` or an `updateMany` (one `UPDATE`). And `performance_schema.data_lock_waits` has one row per waiter and lock ahead of it: count waiters with `COUNT(DISTINCT REQUESTING_ENGINE_TRANSACTION_ID)`.

**Read a spy before restoring it, and settle before holding.** `mockRestore()` (and `vi.restoreAllMocks()`) clears a spy's `mock.calls`: read the calls you assert on first. `raceAgainst` lets the held write go at any lock wait it sees, so an earlier write's outbox delivery still waiting for a lock ends the race before it starts: `await catalogEvents.settled()` before the write is held (`f4c574d`).

## 35. Timestamps are never interpreted (Prompt 17A)

MySQL `DATETIME` carries no zone, so anything converting one to a JS `Date` has to decide which
zone it meant. Getting that wrong is silent and uniform: every timestamp moves by the local offset
and nothing errors.

It cost this migration a real bug. The test bootstrap serialises a seeded template to SQL; `mysql2`
parsed `2026-01-01 00:00:00` in the runner's Asia/Kolkata, and writing that back produced a dump in
which SEED_EPOCH was `2025-12-31 18:30:00`. Every test database was five and a half hours early.

The fix is `dateStrings: true` on the connection, not a pinned zone. **An uninterpreted value beats
a correctly interpreted one**: a pinned zone is still a conversion, and it is only right while
every reader agrees about it. A raw string has nothing to get wrong. `tests/datetime-utc.test.ts`
round-trips a deliberately awkward instant and re-reads a SEED_EPOCH-derived row.

It also settled an open question from B2: `pricing-fixture.test.ts` was failing because of this,
not because of an unordered query. The fixture was not re-recorded.

**What a person reads is IST, and only that is interpreted (S4, A-035, A-082, Phases 4–5).**
Instants stay uninterpreted UTC everywhere they are stored or compared. Only the dates people read
and the date filters they type are interpreted, by plain +05:30 arithmetic in one pure module,
`shared/src/time.ts` (India keeps no daylight saving; no `toLocale*`, no host zone):

- every date a person reads - a tax document, a financial year (`financialYearKey`), a report or
  CSV day, an email's order date, an analytics day, a file name - goes through `istDateString`,
  `formatIstDate`, `financialYearKey` or `istParts`;
- every date filter goes through `istRangeStartSchema` / `istRangeEndSchema`: a date-only
  `YYYY-MM-DD` is that IST day, a date-time without a zone is IST wall-clock time, an instant is
  used as given, a day or time that does not exist is 422, and the end is exclusive (`lt` in the
  repository);
- a courier's wall-clock time goes through `istLocalToInstant`;
- the backend reads "now" for these from `backend/src/utils/clock.ts` (`clock.now()`), which a test
  may stop at any instant (`setClock`), never by faking `Date` for the whole process.

## 36. No test may render a connection string (Prompt 17A)

`repo-hygiene.test.ts` interpolated `DATABASE_URL` into an assertion message. On SQLite that was a
file path; on MySQL it is `mysql://user:password@host/db`, so the database password printed on
every failure of that test - and a CI log is exactly where that lands.

Assertions are made on the database NAME, via `new URL(...).pathname`.
`tests/no-connection-strings.test.ts` makes the rule mechanical rather than a matter of care: no
test file may interpolate a connection string into an assertion message, a `console` call, a thrown
`Error`, or an `expect()` subject. Quoted string literals are stripped before matching, so prose
that merely names the variable is fine while a template literal that interpolates it is not. The
guard proves it fires against a fixture written to temp and deleted.

## 37. The predicated-write sweep (Prompt 17A)

Every site that inspects the row count of a predicated write, and whether a zero there can ONLY
mean the business rule refused:

| Site                                                                                                                                     | Predicate                                                                                                                                                                                                                                                                                                 | On zero rows                                                                                                                                                                                                         | Zero means only "refused"?                                                         |
| ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `coupon.redemption.service.reserve`                                                                                                      | `usedCount < usageLimit` (field reference)                                                                                                                                                                                                                                                                | COUPON_EXHAUSTED                                                                                                                                                                                                     | yes                                                                                |
| `refundReservation.reserveOrder`                                                                                                         | `paidPaise >= refundedPaise + refundReservedPaise + amount`                                                                                                                                                                                                                                               | REFUND_EXCEEDS_PAID                                                                                                                                                                                                  | yes                                                                                |
| `refundReservation.reserveTransfer`                                                                                                      | `amountPaise >= reversedPaise + reversalReservedPaise + amount`                                                                                                                                                                                                                                           | REVERSAL_EXCEEDS_TRANSFER                                                                                                                                                                                            | yes                                                                                |
| `refundReservation.confirm*` / `release*`                                                                                                | `reserved >= amount`                                                                                                                                                                                                                                                                                      | returns false                                                                                                                                                                                                        | yes                                                                                |
| `refundRepository.claimForExecution`                                                                                                     | `executionLockedAt IS NULL`                                                                                                                                                                                                                                                                               | REFUND_ALREADY_EXECUTING (a registered contention code)                                                                                                                                                              | yes - and it says so honestly                                                      |
| `inventory.service.adjust` / `reserve` / `release`                                                                                       | none - an explicit `SELECT ... FOR UPDATE` instead                                                                                                                                                                                                                                                        | the floor throws INSUFFICIENT_STOCK under the lock                                                                                                                                                                   | yes                                                                                |
| `repositories/versioned.updateVersioned`                                                                                                 | `version = <the caller's>`                                                                                                                                                                                                                                                                                | STALE_RESOURCE                                                                                                                                                                                                       | yes - the caller ASSERTED the version, so a miss is a true answer                  |
| `stockReservationRepository.settle`                                                                                                      | `status = 'RESERVED'`                                                                                                                                                                                                                                                                                     | returns false                                                                                                                                                                                                        | yes - idempotent by design                                                         |
| `documentSequenceRepository.next` (A-079)                                                                                                | none - an atomic increment under the series row's lock, in the caller's transaction                                                                                                                                                                                                                       | n/a                                                                                                                                                                                                                  | n/a - never reported as a refusal                                                  |
| `documentSequenceRepository.ensure` (A-079)                                                                                              | none - an insert that changes nothing when the series exists                                                                                                                                                                                                                                              | n/a                                                                                                                                                                                                                  | n/a - never reported as a refusal                                                  |
| `documentRepository.completeRender` (A-079)                                                                                              | `checksum IS NULL`                                                                                                                                                                                                                                                                                        | another render completed the document first: the row is re-read (same file)                                                                                                                                          | yes                                                                                |
| `documentRepository.keyTaxInvoice` (A-079 backfill)                                                                                      | `type = 'TAX_INVOICE' AND taxInvoiceOrderId IS NULL`                                                                                                                                                                                                                                                      | already keyed: nothing to do                                                                                                                                                                                         | yes                                                                                |
| `documentRepository.moveTaxInvoiceKey` (A-079 backfill)                                                                                  | the key still on the invoice it is moved from, none on the one it moves to, in one transaction                                                                                                                                                                                                            | either moved meanwhile: nothing changed, nothing to do                                                                                                                                                               | yes                                                                                |
| `orderSequenceRepository.next`                                                                                                           | `lastNumber = <read>`                                                                                                                                                                                                                                                                                     | RETRIES; throws a plain Error only after 250                                                                                                                                                                         | n/a - never reported as a refusal                                                  |
| `refreshTokenRepository.claim`                                                                                                           | `usedAt IS NULL AND revokedAt IS NULL`                                                                                                                                                                                                                                                                    | re-read: used means TOKEN_REUSE (family revoked), revoked means TOKEN_INVALID                                                                                                                                        | no - deliberately: strict rotation treats a concurrent use as a replay             |
| `returnRepository.claimCompletion` (A-017)                                                                                               | `status = 'INSPECTED'`, or `'COMPLETING'` older than the lease                                                                                                                                                                                                                                            | RETURN_ALREADY_COMPLETING                                                                                                                                                                                            | yes - somebody else holds the completion                                           |
| `inventory.service.restockReturnItem` (A-017)                                                                                            | `qtyRestocked < qtyReceived` (field reference), under `SELECT ... FOR UPDATE`                                                                                                                                                                                                                             | returns null: nothing left to restock                                                                                                                                                                                | yes                                                                                |
| `orderStateMachine.confirmCaptureIn` (A-016, A-029)                                                                                      | `status = 'PENDING_PAYMENT' AND paymentStatus = 'PENDING'`, in the payment's transaction                                                                                                                                                                                                                  | the order was closed or paid first: record the capture and refund it                                                                                                                                                 | yes - a close or another payment won                                               |
| `orderStateMachine.transition` with `expect` (A-016)                                                                                     | current status plus `paymentStatus = 'PENDING'`                                                                                                                                                                                                                                                           | ORDER_CHANGED; `closeUnpaid` releases nothing                                                                                                                                                                        | yes - a capture claimed the order first                                            |
| `otpChallengeRepository.claimAttempt` (A-002)                                                                                            | not consumed, not expired, `attempts < maxAttempts` (field reference)                                                                                                                                                                                                                                     | the guess is not compared: OTP_ATTEMPTS_EXCEEDED or the challenge is gone                                                                                                                                            | yes                                                                                |
| `otpChallengeRepository.consume` (A-002)                                                                                                 | `consumedAt IS NULL`                                                                                                                                                                                                                                                                                      | OTP_INVALID: the right code sent twice signs in once                                                                                                                                                                 | yes                                                                                |
| `checkoutSessionRepository.claimForPlacement` (A-003)                                                                                    | no order, and ACTIVE (or PLACING past the lease)                                                                                                                                                                                                                                                          | waits for the placement in flight, then its order or CHECKOUT_PLACEMENT_IN_PROGRESS                                                                                                                                  | yes - another submit holds the session                                             |
| `checkoutSessionRepository.linkOrder` (A-003)                                                                                            | `orderId IS NULL`                                                                                                                                                                                                                                                                                         | the late duplicate order is cancelled and its holds released                                                                                                                                                         | yes                                                                                |
| `couponRedemptionService.confirm` / `release` (A-005)                                                                                    | `status = 'RESERVED'`; release moves `usedCount` only when it matched                                                                                                                                                                                                                                     | confirm: REDEMPTION_RELEASED if released; release: a no-op                                                                                                                                                           | yes                                                                                |
| `inventory.service.consume` (A-010)                                                                                                      | `status = 'RESERVED'`, under `SELECT ... FOR UPDATE`                                                                                                                                                                                                                                                      | returns null: already consumed or released                                                                                                                                                                           | yes                                                                                |
| `splitAccountRepository.updateFromVersion` (A-164)                                                                                       | `version` = the version the edit was made from                                                                                                                                                                                                                                                            | 409 STALE_RESOURCE `{expected, actual}`: reload                                                                                                                                                                      | yes - another edit from that version landed first                                  |
| `splitRuleRepository.updateFromVersion` (A-164)                                                                                          | `version` = the version the edit was made from                                                                                                                                                                                                                                                            | 409 STALE_RESOURCE `{expected, actual}`: reload                                                                                                                                                                      | yes                                                                                |
| `checkoutSessionRepository.releaseClosedOrder` (A-080)                                                                                   | the session is ACTIVE and still linked to that closed order                                                                                                                                                                                                                                               | a no-op: a placement linked a new order, or the session moved on                                                                                                                                                     | yes                                                                                |
| `refundRepository.advance` (approve, the provider-failure paths; the sweep)                                                              | the refund's status is one REFUND_PREDECESSORS allows                                                                                                                                                                                                                                                     | approve: 409 REFUND_NOT_APPROVABLE unless already APPROVED; otherwise a no-op                                                                                                                                        | yes - another writer moved it first                                                |
| `refundRepository.releaseExecution` (the sweep)                                                                                          | still PROCESSING under this claim's mark, no provider refund                                                                                                                                                                                                                                              | false (logged): reconciliation took the claim over                                                                                                                                                                   | yes                                                                                |
| `transferReversalRepository.adoptProviderReversal` (the sweep)                                                                           | the planned row is CANCELLED or FAILED with no reversal of ours                                                                                                                                                                                                                                           | false: a live planned row stays for the reversal job (logged)                                                                                                                                                        | yes                                                                                |
| `refundRepository.claimRestock` (the sweep)                                                                                              | `restockRequested AND restockedAt IS NULL`                                                                                                                                                                                                                                                                | restocks nothing: a cancel already put the units back, or another caller did                                                                                                                                         | yes                                                                                |
| `refundRepository.markRestockedByCancel` (the sweep)                                                                                     | the order's refunds still due to restock, in the cancel's transaction                                                                                                                                                                                                                                     | nothing to mark                                                                                                                                                                                                      | yes                                                                                |
| `outboxRepository.claim` (A-129)                                                                                                         | PENDING, due, no live lease, a topic this deliverer handles (fast path: `workerOnly = FALSE`) [, `id IN` the request's rows]                                                                                                                                                                              | nothing to deliver now; a claim error is logged and counts as 0                                                                                                                                                      | yes                                                                                |
| `outboxRepository.markDone` (A-129)                                                                                                      | `id`, `leaseOwner` = this claim's token, PENDING                                                                                                                                                                                                                                                          | the lease was lost: a warning; a transactional handler's writes roll back with it                                                                                                                                    | yes - another claim holds the row                                                  |
| `outboxRepository.markFailed` / `release` (A-129)                                                                                        | the same fence                                                                                                                                                                                                                                                                                            | nothing settled or given back: another claim holds the row                                                                                                                                                           | yes                                                                                |
| `productStatRepository.recountWishlists` (A-129)                                                                                         | none - `SELECT ... FOR UPDATE` on the product rows in id order, in the acknowledgement                                                                                                                                                                                                                    | an absolute recount: nothing to refuse                                                                                                                                                                               | n/a                                                                                |
| `shipmentRepository.transitionStatus` (A-041)                                                                                            | `id`, `status` = the status the move was decided from [+ `expect`: `awbNumber IS NULL` for a docket]                                                                                                                                                                                                      | staff: 409 SHIPMENT_CHANGED, 409 AWB_ALREADY_ASSIGNED (another docket stored), or the parcel itself when it holds what the move wanted; a courier update reads again and moves only while legal (3 tries), else logs | yes - another move landed first                                                    |
| `returnRepository.transitionStatus` (A-041)                                                                                              | `id`, `status` = the step's from-status                                                                                                                                                                                                                                                                   | 409 RETURN_CHANGED `{returnNumber, from, to, actual}`                                                                                                                                                                | yes                                                                                |
| `orderStateMachine.moveIn` from `shipmentService.followParcelsIn` (A-084)                                                                | `status` = the status read under the order lock                                                                                                                                                                                                                                                           | no move and no message; the next sync derives again                                                                                                                                                                  | yes - another writer moved the order                                               |
| `ndrRepository.decideIn` (A-088)                                                                                                         | `id`, `status IN (OPEN, ACTION_REQUESTED, RTO)`, under the order lock with the parcel re-read UNDELIVERED                                                                                                                                                                                                 | 422 NDR_NOT_ACTIONABLE; nothing written, the courier not asked                                                                                                                                                       | yes - the parcel's end settled it first                                            |
| `ndrRepository.settleIn` (A-088)                                                                                                         | `id`, `status IN (OPEN, ACTION_REQUESTED, RTO)`                                                                                                                                                                                                                                                           | false: no audit row (already settled)                                                                                                                                                                                | yes - idempotent                                                                   |
| `refundRepository.withdrawUnitsIn` (A-043)                                                                                               | none - the void move's transaction holds the Order row lock; increments up to each item's `qty`                                                                                                                                                                                                           | n/a                                                                                                                                                                                                                  | n/a                                                                                |
| `shipmentRepository.awbHolderIn` (B4)                                                                                                    | none - `SELECT … FOR SHARE` under `shippingProviderRepository.lockByCodeIn` (`FOR UPDATE` on the provider row)                                                                                                                                                                                            | a holder: 409 AWB_TAKEN                                                                                                                                                                                              | n/a                                                                                |
| `signInThrottleRepository.claim` (A-020)                                                                                                 | `cooldownUntil IS NULL OR cooldownUntil <= now`, ensure, update and read back in one transaction                                                                                                                                                                                                          | 429 `SIGN_IN_COOLDOWN`, the password not checked                                                                                                                                                                     | yes                                                                                |
| `signInThrottleRepository.soundAlarm` (A-020)                                                                                            | the account's alarm row is not quiet for this window                                                                                                                                                                                                                                                      | another client sounded it this window                                                                                                                                                                                | yes                                                                                |
| `otpService.issue` / `otpSendGuardRepository.lockIn` (A-020, S3)                                                                         | none - the destination's and the client's `OtpSendGuard` rows locked first in key order (point UPDATEs), READ COMMITTED                                                                                                                                                                                   | the cooldown and budgets read under the lock: 429 `OTP_RESEND_TOO_SOON` / `OTP_RATE_LIMITED`, nothing written                                                                                                        | yes                                                                                |
| `checkoutSessionRepository.abandon` (the Part B sweep)                                                                                   | `status = 'ACTIVE'`, or `'PLACING'` older than the placement lease                                                                                                                                                                                                                                        | PLACING: 409 `CHECKOUT_PLACEMENT_IN_PROGRESS`; ended: kept as it ended, the order judged as before                                                                                                                   | yes - a placement holds it, or it ended                                            |
| `customerRepository.claimUnproven` (A-212)                                                                                               | `id`, the proven identifier still on the row, `emailVerifiedAt IS NULL AND phoneVerifiedAt IS NULL`, not BLOCKED, `deletedAt IS NULL`; sessions revoked and audit row in the same transaction                                                                                                             | nothing written; the proof reads the account again and decides afresh (its identifier gone: an account of its own); after 3 readings 409 `WRITE_CONFLICT`                                                            | yes - another proof, a block or a closing got there first                          |
| `customerRepository.releaseUnproven` (A-212 class)                                                                                       | `id`, the identifier still on the row unproven, the other proven, not BLOCKED, `deletedAt IS NULL`; audit row in the same transaction                                                                                                                                                                     | as above: read again; the identifier gone, the prover gets an account of its own                                                                                                                                     | yes - the holder moved or proved it, a block, a closing                            |
| `customerRepository.replacePassword` (BC-76)                                                                                             | `id`, `passwordHash` = the one the change was decided from (`IS NULL` for a first password, else the hash the current password was just proven against), `deletedAt IS NULL`                                                                                                                              | 401 `INVALID_CREDENTIALS` on `currentPassword`, not counted as a guess                                                                                                                                               | yes - the caller ASSERTED that password (or none); a retry is refused the same way |
| `adminUserRepository.replacePassword` (BC-76 class)                                                                                      | `id`, `passwordHash` = the hash just proven, `deletedAt IS NULL`                                                                                                                                                                                                                                          | 401 `INVALID_CREDENTIALS` on `currentPassword`, not counted                                                                                                                                                          | yes - as above                                                                     |
| `verificationTokenRepository.claim` (A-212 class)                                                                                        | `id`, `consumedAt IS NULL`, `expiresAt > now`, before anything the token allows is written - for the email confirmation inside its transaction, after the account's lock                                                                                                                                  | 400 `RESET_TOKEN_INVALID` (`VERIFY_TOKEN_INVALID`); nothing written                                                                                                                                                  | yes - another request spent it, or it expired                                      |
| `adminUserRepository.activateInvited` (A-212 class)                                                                                      | `id`, `status = 'INVITED'`, `deletedAt IS NULL`                                                                                                                                                                                                                                                           | 400 `RESET_TOKEN_INVALID` "This reset link is no longer valid"; the token stays spent, the status as it was                                                                                                          | yes - disabled (or moved on) meanwhile                                             |
| `orderService.cancelForCustomer` → `shipmentService.moveIn` (the Part C sweep)                                                           | `status` = DRAFT or READY, under the cancel's Order row lock                                                                                                                                                                                                                                              | 409 ORDER_CHANGED (under that lock nobody moves the parcel)                                                                                                                                                          | yes                                                                                |
| `cartRepository.claim` (every cart write, via `cartWriter.writeCart`)                                                                    | `id` and `status='ACTIVE'` (and `version=<If-Match>` when sent); moves version +1                                                                                                                                                                                                                         | 409 `CART_CONFLICT` with `details.currentVersion`                                                                                                                                                                    | yes — the caller asserted the version, or the cart was retired                     |
| `cartRepository.retireInto` (merge, `writeCartPair`)                                                                                     | `id` and `status='ACTIVE'` → MERGED, owner key released                                                                                                                                                                                                                                                   | merge answers `merged: false`                                                                                                                                                                                        | yes — idempotent by design                                                         |
| `cartRepository.removeLine` / `setLineQty` (autoFix, inside the claim)                                                                   | `id` and `cartId`                                                                                                                                                                                                                                                                                         | nothing                                                                                                                                                                                                              | n/a — tolerant no-op                                                               |
| `wishlistRepository.lock` / `lockCustomer`                                                                                               | none — `SELECT … FOR UPDATE` on the list / customer row                                                                                                                                                                                                                                                   | `WISHLIST_FULL` / `WISHLIST_LIMIT_REACHED` thrown under the lock                                                                                                                                                     | yes                                                                                |
| `wishlistRepository.updateFromVersion` (A-092 class)                                                                                     | `version` = the shopper's, not deleted                                                                                                                                                                                                                                                                    | re-read: 404 when deleted, else 409 STALE_RESOURCE `{yourVersion, currentVersion}`                                                                                                                                   | yes - the caller asserted the version                                              |
| `addressRepository.updateFromVersion` (A-092 class)                                                                                      | `version` = the customer's, the owner, not deleted                                                                                                                                                                                                                                                        | re-read: 404 when deleted, else 409 STALE_RESOURCE                                                                                                                                                                   | yes                                                                                |
| `checkoutSessionRepository.updateFromVersion` (A-092 class)                                                                              | `version` = the one the amendment was decided on (a placement's claim moves it)                                                                                                                                                                                                                           | re-read: PLACING is 409 CHECKOUT_PLACEMENT_IN_PROGRESS, an order 409 CHECKOUT_ALREADY_PLACED, else decided again (3 tries, then 409 WRITE_CONFLICT); the re-established quote's write is skipped                     | no - a lost race is decided again, never reported as a refusal                     |
| `wishlistRepository.share` (A-096 class)                                                                                                 | `shareToken IS NULL`, not deleted                                                                                                                                                                                                                                                                         | the link stored first stands, and is the answer                                                                                                                                                                      | yes                                                                                |
| `cartRepository.deleteFinished` (S8, A-254: changed)                                                                                     | finished status (now with CONVERTED), no owner key, a guest's or CONVERTED, unchanged since the cut-off                                                                                                                                                                                                   | not deleted: it changed, or no longer qualifies                                                                                                                                                                      | yes                                                                                |
| `cartValidationService.validate` autoFix through `cartRepository.claim` at `cart.version` (A-092 class)                                  | `version` = the one the fixes were planned on                                                                                                                                                                                                                                                             | the cart is validated again as it is now (3 tries, then 409 CART_CONFLICT)                                                                                                                                           | no - retried                                                                       |
| `cartRepository.lockRow` (checkout init, A-096 class)                                                                                    | none: `SELECT … FOR UPDATE` on the Cart row (its version untouched) around `findOpenForCart` and the session's create or update                                                                                                                                                                           | a live PLACING session refuses 409 `CHECKOUT_PLACEMENT_IN_PROGRESS`                                                                                                                                                  | yes                                                                                |
| `wishlistService.defaultList`                                                                                                            | insert under an owner-derived id (`w` + HMAC of the owner key)                                                                                                                                                                                                                                            | P2002: uses the concurrent winner                                                                                                                                                                                    | n/a                                                                                |
| `lockCustomerRow` (the address cap)                                                                                                      | none: `SELECT … FOR UPDATE` on the customer row; the cap's 422 is thrown under the lock                                                                                                                                                                                                                   | 422 `ADDRESS_LIMIT_REACHED`                                                                                                                                                                                          | yes                                                                                |
| `recentlyViewedRepository.reassign` (the merge)                                                                                          | `customerId IS NULL`                                                                                                                                                                                                                                                                                      | another merge already took the row                                                                                                                                                                                   | yes                                                                                |
| `recentlyViewedRepository.foldInto` (the merge)                                                                                          | the guest row's delete is the claim (zero rows: skip), then `viewedAt` older than the guest's                                                                                                                                                                                                             | the account's view is already later                                                                                                                                                                                  | n/a                                                                                |
| `adminUserRepository.resetPassword` (A-212 class)                                                                                        | `deletedAt IS NULL`                                                                                                                                                                                                                                                                                       | 400 RESET_TOKEN_INVALID: deleted since the link was read                                                                                                                                                             | yes                                                                                |
| `customerRepository.resetPassword` (A-212 class, A-246)                                                                                  | none - `SELECT … FOR UPDATE` on the Customer row first, in the transaction that writes the password, ends the sessions and (a claim that removes a number) writes the audit row; decides: live, the email the reset read, and no proven number unless that email was proven at the read                   | 400 RESET_TOKEN_INVALID; nothing written (the link stays spent)                                                                                                                                                      | yes - closed, the address left, or the number proven since the read                |
| `customerRepository.confirmEmail` (A-212 class, A-063, A-246 sibling)                                                                    | none - `SELECT … FOR UPDATE` on the Customer row first; decides: live, with an email, and (signed out, or another account's session) no proven number beside an unproven email; then the link's `verificationTokenRepository.claim` in the same transaction; PENDING_VERIFICATION → ACTIVE under the lock | 400 VERIFY_TOKEN_INVALID (closed, no address, link spent or expired meanwhile); 401 EMAIL_VERIFY_SIGN_IN_REQUIRED with nothing written and the link unspent                                                          | yes                                                                                |
| `customerRepository.updateProfile` (A-212 class)                                                                                         | `deletedAt IS NULL`                                                                                                                                                                                                                                                                                       | 404 NOT_FOUND                                                                                                                                                                                                        | yes                                                                                |
| `customerRepository.signInProven` (A-225)                                                                                                | `deletedAt IS NULL AND status <> 'BLOCKED'`; then `status = 'PENDING_VERIFICATION'`                                                                                                                                                                                                                       | the account is read again: a block refuses (403), a closing frees the identifier                                                                                                                                     | yes                                                                                |
| `customerRepository.registerSuccessfulLogin` (A-212 class)                                                                               | `deletedAt IS NULL AND status <> 'BLOCKED'`                                                                                                                                                                                                                                                               | read again: 403 ACCOUNT_DISABLED or 401 INVALID_CREDENTIALS; no session                                                                                                                                              | yes                                                                                |
| `adminCustomerRepository.setStatus` (A-212 class)                                                                                        | `version` = the one read, `status <> 'CLOSED' AND deletedAt IS NULL`                                                                                                                                                                                                                                      | read again: 409 CUSTOMER_CLOSED, else 404 / 409 STALE_RESOURCE (`refuseVersionMiss`)                                                                                                                                 | yes                                                                                |
| `adminUserRepository.rehashPassword` (BC-76 class)                                                                                       | `passwordHash` = the hash the sign-in proved                                                                                                                                                                                                                                                              | nothing to do: a change landed                                                                                                                                                                                       | yes                                                                                |
| `customerRepository.closeAccount` (S1)                                                                                                   | none - `SELECT … FOR UPDATE` on the Customer row first                                                                                                                                                                                                                                                    | already closed: 200, nothing written; blocked: 403 ACCOUNT_DISABLED                                                                                                                                                  | yes                                                                                |
| `discountRuleRedemptionRepository.claimUse` (A-272)                                                                                      | live, inside its window, `usageLimit IS NULL OR usedCount < usageLimit`; `usedCount + 1`, in the placement's transaction                                                                                                                                                                                  | 409 `PRICE_CHANGED` with the price without that rule; nothing placed                                                                                                                                                 | yes - another order took the last use, or the rule ended                           |
| `discountRuleRedemptionRepository.releaseOne` (A-272; also reconciliation's orphan step, for orders closed in RELEASING_STATUSES, A-276) | the use still RESERVED; only then `usedCount - 1`                                                                                                                                                                                                                                                         | nothing handed back: a release ran already                                                                                                                                                                           | yes                                                                                |
| `pricingAdminService.updateTier` through `updateVersioned` (A-275)                                                                       | `version` = the one sent (optional until Phase 8)                                                                                                                                                                                                                                                         | 409 `STALE_RESOURCE`                                                                                                                                                                                                 | yes - the caller asserted the version                                              |
| `helpService.removeCategory` (A-277, S3)                                                                                                 | none: `SELECT … FOR UPDATE` on the HelpCategory row, then the counts, in one transaction                                                                                                                                                                                                                  | 409 `HELP_CATEGORY_HAS_CHILDREN` / `HELP_CATEGORY_HAS_ARTICLES` with `details.conflictsWith`                                                                                                                         | yes                                                                                |
| A help sub-category's or article's create or move (A-277, S3)                                                                            | `SELECT … FOR SHARE` on the live category written into                                                                                                                                                                                                                                                    | 404 `NOT_FOUND` (deleted, never made, or being deleted)                                                                                                                                                              | yes                                                                                |
| `pageRepository.movePublication` (D3, A-052)                                                                                             | `status` = the status the page was read in, not deleted; every publish, schedule, unpublish and discard, under the page row's lock                                                                                                                                                                        | 409 `PAGE_CHANGED` (`details {id, from, to}`)                                                                                                                                                                        | yes - another publication change came first                                        |
| `pageService` block edit through `updateVersioned` (A-074)                                                                               | `version` = the one sent (optional until Phase 8)                                                                                                                                                                                                                                                         | 409 `STALE_RESOURCE`                                                                                                                                                                                                 | yes - the caller asserted the version                                              |
| `productAdminService.setRelations` through `updateVersioned` (F4, A-170)                                                                 | `version` = the one sent (optional until Phase 8), first in the save's transaction, after the relations' guard                                                                                                                                                                                            | 409 `STALE_RESOURCE`                                                                                                                                                                                                 | yes - the caller asserted the version                                              |
| `collectionAdminService.setProducts` / `reorderProducts` through `claimMembership` → `updateVersioned` (BC-48)                           | `version` = the one sent (optional until Phase 8); without it, `SELECT … FOR UPDATE` on the Collection row                                                                                                                                                                                                | 409 `STALE_RESOURCE`                                                                                                                                                                                                 | yes - the caller asserted the version                                              |
| `navigationAdminRepository.claimMenu` through `updateVersioned` (F4, A-170)                                                              | `version` = the one sent (optional until Phase 8); without it an unconditional `version + 1` (every write moves it)                                                                                                                                                                                       | 409 `STALE_RESOURCE`                                                                                                                                                                                                 | yes - the caller asserted the version                                              |
| `publishUnderLock` (publish and bulk ACTIVATE, A-098, S3)                                                                                | none: `SELECT … FOR UPDATE` on the Product row (`withProductLock`), then the trash check, the gate and the write, in one transaction                                                                                                                                                                      | 409 `PRODUCT_DELETED`; 422 `PRODUCT_NOT_PUBLISHABLE` (the blockers kept on the row)                                                                                                                                  | yes                                                                                |
| `variantAdminService` `handOverDefault` (A-100)                                                                                          | none: under the product's lock, the first other live, active variant by position                                                                                                                                                                                                                          | 409 `DEFAULT_VARIANT_REQUIRED` when there is none and the leaving default was on sale; nothing written                                                                                                               | yes                                                                                |
| `writeGuardRepository.withGuard` (A-278, A-099)                                                                                          | none: `SELECT … FOR UPDATE` on the guard's `MaintenanceTask` row, the transaction's first statement                                                                                                                                                                                                       | a missing row is an error (500); the next write makes it again                                                                                                                                                       | n/a - never a business refusal                                                     |
| `priceListService.setItems` (the Part F sweep, b732497 class)                                                                            | none - `SELECT … FOR UPDATE` on the PriceList row first, READ COMMITTED; the delete then locks only the rows it removes                                                                                                                                                                                   | n/a: two saves of one list queue on its row and the later set stands; neighbouring lists never meet                                                                                                                  | n/a                                                                                |
| `mediaRepository.completeProcessing` (A-292)                                                                                             | `id`, `path` and `status` the attempt worked from (as before); then each rendition updated in place by `(label, format)`, only new keys inserted, only keys no longer made deleted, READ COMMITTED under the asset's row lock                                                                             | null: a newer attempt or a replace moved the row on; nothing written                                                                                                                                                 | yes - another writer holds the asset                                               |
| `faqService.removeCategory` (A-279, S3)                                                                                                  | none: `SELECT … FOR UPDATE` on the FaqCategory row, then the count, in one READ COMMITTED transaction                                                                                                                                                                                                     | 409 `FAQ_CATEGORY_HAS_FAQS` with `details.conflictsWith`                                                                                                                                                             | yes                                                                                |
| A FAQ's create or move into a category (A-279, S3)                                                                                       | `SELECT … FOR SHARE` on the live category written into                                                                                                                                                                                                                                                    | 404 `NOT_FOUND` on `faqCategoryId` (deleted, never made, or being deleted)                                                                                                                                           | yes                                                                                |
| `navigationAdminRepository.claimMenu` without a version (changed, the Part G sweep)                                                      | one `updateMany` on `id` (`version + 1`), nothing read before it, then the version read back; with a version, `updateVersioned` as before                                                                                                                                                                 | 404 "Navigation menu not found"                                                                                                                                                                                      | yes - the menu is gone                                                             |
| `notificationAdminService.upsertTemplate` with a `version` (A-216, S3)                                                                   | none: `SELECT … FOR UPDATE` on the template's row, then its version compared, in one transaction                                                                                                                                                                                                          | 409 `STALE_RESOURCE` with the version to reload; 404 when there is no such template                                                                                                                                  | yes                                                                                |
| `roleService.remove` (A-339, S3)                                                                                                         | none: `SELECT … FOR UPDATE` on the Role row, then the holder count, in one READ COMMITTED transaction; an assignment holds the row for its foreign key, so it lands before the count or waits for the delete                                                                                              | 409 `CONFLICT` with `details.holders`                                                                                                                                                                                | yes                                                                                |
| `adminUserService.create` / `assignRoles` through `grantedRolesIn` (A-359, S3)                                                           | none: `SELECT … FOR UPDATE` on the given Role rows in id order (behind the SUPER_ADMIN row), then the roles read again and both rules asked again, in the grant's transaction                                                                                                                             | 422 `Unknown role` / `Inactive role` with `details.roleCodes`; 403 `ROLE_NOT_GRANTABLE`                                                                                                                              | yes                                                                                |
| `settingService.write`, `shippingSettingsService.update` (A-338, S3)                                                                     | none: the keys' rows (a missing key's gap) locked first (`lockValues`)                                                                                                                                                                                                                                    | two first saves of a missing key deadlock on that gap; the victim runs once more (`retryOnceOnWriteConflict`)                                                                                                        | n/a - no save is refused                                                           |

`tests/predicated-writes.test.ts` enforces the shape mechanically: no `updateMany` may pin a
mutable column to a value the caller read earlier, outside the two sequence allocators which retry
rather than refuse. Identity columns are excluded - an id is not a snapshot. It also races two
edits of one split account and of one split rule from the same version, holding both after their
read, and requires exactly one 409 (A-164). And it fails on any payment, refund, transfer, reversal
or webhook-event status written by a plain `update` in the payments module or its repository: each
moves through its `advance` (the predecessor tables in `paymentStates.ts`), a claim, or the undoing
of one (the Phase 3 sweep, class 3; the courier events' old release is the one known exception,
A-181). It also fails on any shipment or return status written by a plain `update` in the fulfilment
module or its repositories (A-041). The two `replacePassword` writes (BC-76) pin `passwordHash` to the hash the request just proved: as with `updateVersioned`, the caller asserted that value, so a miss is a true answer (401 on `currentPassword`) and a retry is refused the same way.

## 38. The collation contract (Prompt 17A)

Both databases and all 108 tables default to `utf8mb4` / `utf8mb4_unicode_ci`, which is
case-INSENSITIVE. That is correct for anything a human types - an email, a slug, a coupon code, a
SKU - and wrong for anything generated. Two hashes differing only in case are two different hashes,
and a case-insensitive UNIQUE index on one can reject a legitimate value or treat two distinct
opaque identifiers as the same row. On a security token that is not a preference, it is a defect.

45 columns therefore declare `COLLATE utf8mb4_bin`, listed in `backend/src/db/caseSensitiveColumns.ts`
with a reason each. They fall into five groups: digests (13), credentials and signatures (4),
identifiers issued by a payment or courier provider (14), idempotency keys (3), and opaque values
we generate ourselves - session ids, share tokens, the derived cart owner key, S3 object keys, AWB
numbers (11). Every other string column stays on the table default: 848 `utf8mb4_unicode_ci` plus
45 `utf8mb4_bin` is exactly the schema's 893 string columns.

Since migration `20260925100000_import_job_checksum` the register holds 46 (`ImportJob.fileChecksum`).
`npm run preflight` and `tests/collation.test.ts` compare the database with the register itself, so
the number lives in one place (AUDIT A-057).

`utf8mb4_bin` rather than `utf8mb4_0900_as_cs`: the latter is case-sensitive but still applies
Unicode normalisation, and normalising a digest is precisely the surprise this list exists to
prevent. `_bin` compares bytes.

**No `id` column is in the list.** All 93 foreign keys target an id, and both sides of a foreign key
must share a collation.

**Why `utf8mb4_unicode_ci` and not `utf8mb4_0900_ai_ci`.** The 108 `CREATE TABLE` statements in the
committed initial migration already declared `utf8mb4_unicode_ci`, while the database default was
`utf8mb4_0900_ai_ci`. Aligning the database to the tables was one `ALTER DATABASE`; aligning the
other way would have meant rewriting a committed migration for no behavioural gain.

**Prisma cannot express this.** The schema language has no column-level collation attribute, so
`schema.prisma` is silent about it. The collation therefore lives in the migration SQL, which was
edited in place - `clearwood_prod` has never been deployed and the local database held zero rows,
so one migration that is right from the start beats a correction migration replayed forever.

Measured, not assumed: `prisma migrate diff --from-schema-datasource --to-schema-datamodel` against
the rebuilt database returns _"This is an empty migration"_. Prisma does not see column collation at
all, so it will not propose reverting it and `migrate dev` remains usable. The risk it leaves is
narrower and real: a NEW column added to one of these tables by `migrate dev` will be generated
without `COLLATE`, silently. `tests/collation.test.ts` is the control - it asserts every registered
column still reports `utf8mb4_bin`, and fails loudly if one is renamed away.

That guard proves the DDL. A second pair of tests proves the BEHAVIOUR, which a shape assertion
cannot: two digests differing only in case both persist and each is found alone, and the inverse on
a coupon code, where the lower-case twin is still rejected as a duplicate.

Index length was verified rather than trusted, since `InventoryLedger.reason` already cost one
3072-byte failure: the widest index in the database is `MediaUsage_mediaId_usageType_entityId_field_key`
at 2548 bytes.

## 39. Timestamps on the VPS (Prompt 17A)

112 columns default to `CURRENT_TIMESTAMP(3)`, so the server's own clock writes a value into every
one of them. A server on local time would therefore stamp local time into rows the application
believes are UTC - the same class of fault as §35, but arriving from the other side. The VPS
`time_zone` is pinned with `SET PERSIST time_zone = '+00:00'`.

## 40. Three database targets, and which is used where (Prompt 17A / H1)

| Who                           | Target                                                     | Round trip      | Used for                            |
| ----------------------------- | ---------------------------------------------------------- | --------------- | ----------------------------------- |
| A laptop running dev or tests | local Docker MySQL 8.0.46 on `127.0.0.1:3306`              | 0.41 ms         | everything day to day               |
| The application in production | MySQL on the VPS, reached as `127.0.0.1:3306` FROM the VPS | sub-millisecond | serving requests                    |
| A laptop doing admin work     | the VPS through an SSH tunnel on `127.0.0.1:3307`          | 67 ms           | migrate deploy, seeding, inspection |

**The application must NEVER run over the tunnel.** A product page issues 79 queries (§31). At
67 ms each that is a five-second page before any work is done. The tunnel is for schema and data
administration; the app talks to the database on its own host.

### The test suite refuses a non-local target

`tests/global-setup.ts` falls back to `DATABASE_URL`, and the intention is for that variable to
point at the hosted database. Without a guard, `npm test` would create and drop `clearwood_test_*`
databases on production, fifty-one files in parallel. It failed only because `clearwood_app` has no
CREATE DATABASE privilege there - an accident of configuration, not a control.

`tests/helpers/testTarget.ts` allowlists HOST **AND PORT**, defaulting to `127.0.0.1:3306` and
`localhost:3306`, and refuses the database name `clearwood_prod` outright whatever the host.
**A hostname check would not have been enough, and that is the whole point:** the tunnel makes
production answer on `127.0.0.1`, which looks as local as anything can. CI widens it deliberately
through `CLEARWOOD_TEST_ALLOWED_HOSTS`; nothing widens it accidentally. The refusal names the host
and port only - never the URL, the user or the password.

### Deploying the schema

Through the tunnel, with `prisma migrate deploy`. Not `migrate dev`: `clearwood_app` cannot create
databases, so there is no shadow database for it to use.

Measured: **127.5 s** for one migration of 108 `CREATE TABLE`s plus indexes, foreign keys and the
ledger - not the ten seconds a naive "108 round trips at 67 ms" estimate suggests, because indexes
and constraints are statements too.

### Seeding

Structural only, `SEED_DEMO=false`, `STORAGE_DRIVER=local` on the command so the S3 client is never
constructed. `ensureSeedMedia` is called from exactly two files and both are inside the demo
branch, so a structural seed touches no storage at all.

Measured: **270.3 s** for run one and **293.2 s** for run two, for roughly 1,000 rows. That is a
seed dominated entirely by round trips, and the verdict is plain: **future seeding must run ON the
VPS, not through the tunnel.** Re-running it from a laptop costs five minutes to change nothing.

Idempotency was proven rather than asserted: all 37 populated tables held identical counts after
both runs, and an `AppSetting` edited by hand between them (`catalog.default_page_size`, 24 -> 99)
still read 99 afterwards. The row's `updatedAt` moved, so the seed does touch it - it upserts - but
it does not overwrite an admin's value.

**Production is structural only and the homepage has zero blocks. That is intended:** `39-homepage`
and `40-banners` seed demo content, and a live shop should not launch with a demo homepage.

### The ledger repair, and what it says about green tests

The initial migration was applied to the local database through the mysql client rather than by
Prisma, so `_prisma_migrations` did not exist and Prisma believed the migration unapplied. It was
repaired with `prisma migrate resolve --applied`.

Worth recording: **811 tests stayed green throughout.** The suite builds its own template database
and never consults the developer ledger, so a green suite is not evidence that the development
database is in a state anyone would recognise.

## 41. Production will not boot on a placeholder secret (Prompt 17A / H1)

Several secrets are knowingly placeholders during development. A note in a document would be true
and ignored, so this is the same mechanism that already stops the UNVERIFIED shipping driver:
`src/config/productionSecrets.ts` throws during `config/env.ts` evaluation when `NODE_ENV` is
production and any of these still holds its shipped value, or is too short to be real:

`JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `ADMIN_JWT_ACCESS_SECRET`, `ADMIN_JWT_REFRESH_SECRET`,
`CART_COOKIE_SECRET`, `MEDIA_SIGNING_SECRET`, `ADMIN_SEED_PASSWORD`, `ADMIN_SEED_EMAIL`.

The placeholder list is DERIVED from `backend/.env.example`, not typed out again - a second copy
would drift, and the copy that drifts is always the one doing the checking. It names every
offending key at once, because the person reading it is mid-deploy and needs the list rather than
the first item of it. It prints key NAMES only, never a value, not even masked. In development it
does nothing.

`npm run check:production` runs the same logic on demand. It is deliberately NOT part of
`npm run check`: it fails by design today, and a check people learn to ignore is worse than none.

**Razorpay switched on (D4, Phase 3).** With `RAZORPAY_ENABLED=true` the same check requires
`RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` (16+ characters, as Razorpay issued it) and
`RAZORPAY_WEBHOOK_SECRET` (the owner's choice, held to the 32 characters of the app's own secrets),
and refuses the mock driver's committed credentials (`drivers/payment/mock.credentials.ts`, the one
copy). Production refuses to boot rather than run with no online payment or with webhooks anybody
could sign.

The admin user currently in production was seeded as `admin@clearwood.local` with the placeholder
password. The boot refusal is what makes that safe to have done.

## 42. Shared state: the Redis cache and rate limits (Redis foundation)

Local development still needs nothing but Node and npm: `CACHE_DRIVER=memory` stays the default.
The PM2 cluster (four workers) runs `CACHE_DRIVER=redis`; with `memory` in production the app logs
a warning at boot, because every worker would keep its own cache and rate-limit counters.

### The cache contract (`drivers/cache/cache.driver.ts`)

- **Never throws for being unavailable.** `get` misses; `set`/`del`/`delByPrefix` log and carry
  on. Redis is an optimisation in front of MySQL, never a source of truth.
- **Values are plain JSON** in both drivers (`cache.codec.ts`). The memory driver stores the
  serialised text too, so development can never rely on a Date, Map or shared reference that
  Redis would not give back. A value that cannot be serialised, or is over
  `CACHE_MAX_VALUE_BYTES`, is simply not cached.
- **TTL:** `ttlSeconds <= 0` means "do not store"; nothing lives longer than 24 h; every Redis key
  is written with `SET ... EX`.
- **`wrap`** collapses concurrent misses for one key in one process onto one producer call.
  Use `wrap`, not get-then-set, for any read-through cache.
- **Keys** are `REDIS_KEY_PREFIX` (default `cw:`) + the namespaces in `catalogCache.service.ts`.
  Prefix deletion is SCAN + UNLINK over this prefix only - never `KEYS`, never `FLUSHDB`. Prefixes
  requested in the same tick share one SCAN pass.

### Every deploy reads its own entries (A-180)

Redis outlives a deploy, so the Redis driver ends every entry's key with the **release** that wrote
it: `cw:cat:tree:all@0.1.0+54629f4b7f47`. A release reads only its own entries, so an answer cached
by the code before it is never served in a shape the new code - or its clients - do not expect
(seen after the Phase 2 restart: the category tree without `listingCount` for up to 300 s).

- **One release per deploy, never per process** (`config/release.ts`, `config/buildIdentity.ts`):
  `APP_RELEASE` when the deploy names one; else `dist/release.json`, which `npm run build` stamps
  with the backend version and commit (`scripts/stamp-release.cjs`); else, run from source
  (`tsx`: development, `npm run job`), the same pair read from the checkout, with
  `.dirty-<digest>` while it has uncommitted changes. Production refuses to start the Redis cache
  without one; `npm run preflight` prints it.
- **Invalidation still reaches every release.** A sweep matches from the front of the key, and the
  invalidation epoch has no release, so an edit handled by an old worker during `pm2 reload` also
  drops - and blocks the stale write of - the new workers' entries.
- **State keeps one entry for every release:** the view windows (`sf:view:`,
  `RELEASE_SHARED_PREFIXES`) and the rate-limit counters (their own store, below) carry no release,
  so a deploy resets neither. `del(key)` drops this release's entry only (it is used for an
  unreadable one); invalidate shared data with `delByPrefix`.
- The previous release's entries are never read again and expire by their TTL. The memory driver
  needs none of this: a deploy restarts the process, and its cache with it.
- A changed DTO shape therefore needs no hand-versioned key any more (`sf:set:v2` in
  `storefrontSettings.service.ts` was one; it stays, harmlessly).

### Failure semantics

| Situation                | Behaviour                                                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| Redis down at startup    | the process boots; reads come from MySQL; it keeps reconnecting (back-off to 2 s)                                              |
| Redis lost after startup | commands fail at once (no offline queue); reads from MySQL                                                                     |
| Slow Redis               | `REDIS_COMMAND_TIMEOUT_MS` (500 ms) then MySQL                                                                                 |
| Unreadable entry         | a miss, and the entry is deleted                                                                                               |
| Invalidation that failed | remembered; reads under that prefix are misses until a replay succeeds (on reconnect, or on the next read) - never a stale hit |
| Expired entry            | Redis expires it (`EX`); nothing older than its TTL is ever returned                                                           |
| Readiness                | `/ready` is 503 only when MySQL is down; Redis down is 200 `degraded`                                                          |

### Multi-worker behaviour

There is no pub/sub: the cache itself is shared, so a delete issued by one worker is what every
worker reads next. Still per process, by design: `wrap` single-flight, the search synonym memo
(60 s), the provider-driver memo (60 s) and the permission cache (below).

### The permission cache stays in the process

`rbacService` keeps its entries in a process-local cache whatever `CACHE_DRIVER` says. The key
includes `permissionVersion`, which is read from MySQL on every request, so a revocation reaches
every worker immediately without sharing anything - and Redis never takes part in an authorization
decision.

### Rate limits

With `CACHE_DRIVER=redis` both limiters (`rateLimiter.ts`, `authRateLimit.ts`) count in Redis
(`{prefix}rl:{limiter}:{key}`, atomic INCR + PEXPIRE, bounded by the window). A bucket used by two
routes still counts each route separately. If Redis fails, counting continues per process: the
limit loosens to per-worker for the outage, but neither vanishes (fail-open) nor refuses everyone
(fail-closed). Account lockout in MySQL still guards logins.

### TRUST_PROXY

Default `false`. Behind nginx on the same machine: `loopback`. Accepts `loopback`, `linklocal`,
`uniquelocal`, IPs and CIDRs; refuses `true`, `*`, hop counts and `/0` at boot. Rate limits and the
audit log use the resulting `req.ip`.

### Tests

The Redis suites (`redis-integration`, `redis-app`) run only with
`CLEARWOOD_TEST_REDIS_URL=redis://127.0.0.1:6380` set, localhost only, under a per-run prefix they
delete afterwards. One of them runs a second OS process as the "other worker".

## 43. Catalog integrity, ordering and cache consistency (Prompt 3)

### Canonical code

| Concern                                                            | Canonical implementation                                                     |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| Catalog writes (products, variants, matrix, media links, import)   | `backend/src/modules/catalog-admin/*`, `modules/media/*`                     |
| Storefront reads (listing, PDP, options, gallery, resolve, search) | `backend/src/modules/storefront/*` + `repositories/storefront.repository.ts` |
| Shared cached category reads (tree, detail, counts)                | `backend/src/services/category.service.ts`                                   |
| Every cache prefix and invalidator                                 | `modules/catalog-admin/catalogCache.service.ts`                              |

Legacy, kept deliberately: `services/product.service.ts` (Prompt 2 detail, only
`tests/catalog.test.ts` uses it; the storefront PDP is `modules/storefront/pdp.service.ts`) and
`productRepository.list` (no callers). `GET /api/v1/admin/catalog/categories` is the paginated,
filterable list in `adminCatalog.routes.ts` (it used to be shadowed by a second, full-tree
registration in `admin.routes.ts`, now removed); the tree is `GET .../categories/tree`.
`tests/api.test.ts` fails if any method and path is ever registered twice.

### Invariants the database enforces

| Invariant                                | Enforcement                                                                                                                                                                                                |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| At most one default variant per product  | `ProductVariant.defaultMark` (TRUE or NULL) + `@@unique([productId, defaultMark])` + CHECK tying it to `isDefault`                                                                                         |
| At most one primary category per product | `ProductCategory.primaryMark` + unique + CHECK to `isPrimary`                                                                                                                                              |
| At most one PRIMARY image per product    | `ProductMedia.primaryMark` + unique + CHECK to `role = 'PRIMARY'`                                                                                                                                          |
| One live variant per option combination  | `ProductVariant.combinationKey` = sha256 of `attributeId=valueId` pairs sorted by attributeId (binary) joined with `&`; `@@unique([productId, combinationKey])`; NULL for option-less and deleted variants |

MySQL unique indexes allow many NULLs, so "TRUE or NULL" gives "at most one TRUE". The CHECKs
(`ProductVariant_defaultMark_check`, `ProductCategory_primaryMark_check`,
`ProductMedia_primaryMark_check`) live only in the migration SQL; Prisma does not diff them, and
`tests/catalog-integrity.test.ts` asserts they exist. Always write the flag and its mark together:
`mark(flag)` from `backend/src/utils/uniqueMark.ts`, and `combinationKeyOf()` from
`modules/catalog-admin/variantOptions.ts`. Value-belongs-to-attribute is validated in the service
(422), not by a foreign key.

### Concurrency

Every write that changes one of the invariants runs in `productRepository.withProductLock`
(`SELECT ... FOR UPDATE` on the product row), so two admins serialise per product. The unique
indexes are the backstop: a lost race surfaces as 409 `VARIANT_COMBINATION_EXISTS`, or as
409 `WRITE_CONFLICT` (Prisma P2034, deadlock/serialisation) which the client may retry. It never
produces zero or two defaults.

### Slugs

Soft-deleting a product moves its slug to `deletedSlug` and sets `slug = 'deleted-{id}'`, so the
slug is free for a new product at once. Restore reclaims it, or the next free `-2`, `-3`... Admin
DTOs show the original slug for a deleted product. Soft delete and restore are idempotent. Slug
redirects still reserve their source slugs.

### Ordering

`repositories/helpers.orderBy()` appends `id` to every ordering, and catalog repositories with
literal orderings name their tie-breaker. Paging over equal sort values never repeats or skips a row.

### Cache: no stale write after an invalidation

Each driver keeps an invalidation epoch (memory: a counter; Redis: `{prefix}!epoch`, replaced
before the sweep by a fresh token with a one-day TTL - A-176: every key expires, and a token cannot
come back to a value a builder already read, as an expired counter could). `wrap()` reads the epoch
before running the producer and stores the result only if
the epoch is unchanged (Redis: Lua compare-and-set). A request that read the database before an
admin write and its invalidation can return that value but never cache it. CMS pages, SEO sections
and pincode lookups now go through `wrap()` too.

Media invalidation is targeted: a gallery write drops the owning product's `sf:pdp:{slug}:`,
listings, suggestions and CMS pages; an asset write drops the same for every product using it
(looked up before a hard delete), plus banners; an unused asset drops only CMS pages and banners.
Since §51 an asset write also drops the category, navigation and swatch payloads that resolve it.

### Listing architecture

Measured here in Prompt 3 (the listing loaded every candidate and filtered/sorted in Node); rebuilt
in Prompt 4 - see §44.

## 44. The storefront listing read path (Prompt 4)

### Request flow

`GET /catalog/products` -> Zod (`storefrontListQuerySchema`) -> `storefrontFacade.listProducts`:

1. **Grid cache.** `sf:list:grid:<pricing audience>:<sha256 of every validated parameter except
includeFacets>` via `cache.wrap` (epoch compare-and-set, Prompt 3). Search (`q`) is not cached.
   The audience is `anon` for everyone priced like an anonymous shopper (§45).
2. **Prepare** (`productQueryService.prepare`): settings, category + subtree ids, collection,
   brand slugs, attribute values grouped by attribute, search hits for `q` (bounded by
   `SEARCH_MAX_RESULTS`), offset from page or fingerprinted cursor -> one `ListingFilter`.
3. **Page** (`listing.repository.page`): ONE parameterised SQL statement filters, sorts
   (`ORDER BY <sort keys>, p.id`), paginates (`LIMIT/OFFSET`) and returns total and price bounds
   through `COUNT(*) OVER ()` / `MIN/MAX(...) OVER ()`.
4. **Cards** for that page only (`findCards`), priced for the caller card by card from one pricing
   context (`pricingFacade.quoteEach`, §45).
5. **Facets** (`facet.service`, cached under `sf:facet:`) from SQL aggregates over the same filter.

`GET /catalog/filters` runs steps 2 and 5 only.

### What MySQL decides

| Concern                           | SQL                                                                                                                                                                                                                                                                                                              |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Live                              | `deletedAt IS NULL`, `status='ACTIVE'`, `publishedAt <= now`; visibility PUBLIC/CATALOG_ONLY for a listing, PUBLIC/SEARCH_ONLY for a search (§45)                                                                                                                                                                |
| Category (+descendants)           | `EXISTS ProductCategory ... categoryId IN (subtree)`                                                                                                                                                                                                                                                             |
| Collection                        | `EXISTS CollectionProduct`                                                                                                                                                                                                                                                                                       |
| Brand                             | `brandId IN (...)`                                                                                                                                                                                                                                                                                               |
| Attributes                        | per attribute: `id IN (ProductListingAttribute with value)` (specs and active-variant options, §45); OR inside, AND across                                                                                                                                                                                       |
| Price                             | `COALESCE(ProductListingIndex.minPricePaise, basePricePaise)`                                                                                                                                                                                                                                                    |
| Availability                      | made to order, or an active variant that is backorderable or has `stockQty - reservedQty > 0` (the card, facet and search index use the same rule); also applied always when `catalog.show_out_of_stock=false`                                                                                                   |
| Flags, rating, lead time, on sale | plain column predicates                                                                                                                                                                                                                                                                                          |
| Sort                              | PRICE (index price), NEWEST (`COALESCE(publishedAt, createdAt)`), POPULARITY (`COALESCE(ProductStat.popularityScore, soldCount)`), BEST_SELLING, RATING (+count), NAME_ASC, CURATED (collection position / category link position / product position), RELEVANCE (`FIELD(id, ranked hits)`); `id` is always last |

Pagination stays OFFSET: every sort key is an expression over a join, so MySQL sorts all matches
either way and a keyset cursor would not reduce the scan; the existing cursor encodes the offset.

### Prices

`ProductListingIndex` (one row per ACTIVE product) holds the default audience's price range
(basis in §45), computed by `listingIndex.service` through `pricingFacade.quoteEach`. It is
owned by the catalog, so the listing no longer depends on the search driver's `SearchDocument`
(which copies these numbers). It is navigation data only: every displayed card price is quoted live
for the caller. Refreshes are serialised per process and per product by row locks
(`SELECT ... FOR UPDATE`, taken in productId order), so a refresh that read older data cannot
overwrite a newer one.

Kept current by: product/variant/category/publish writes (`product.changed`), removals
(`product.removed`), pricing writes (targeted re-price, or one leased rebuild), CSV imports and
direct bulk actions (announced), and the listing reconciler (§45), which also covers price windows
that open or close without a write. Stock and sales events reuse the row instead of repricing.

### Facets

Unselected dimensions: one attribute-value aggregate (a plain `COUNT(*)` over
`ProductListingAttribute`, unique per product and value) and one `facetScan` grouped by (brand,
price bucket) that also yields availability, rating and flag counts. A dimension with a selection
gets its own statement with only that dimension removed. Flag counts are real counts.

### Measured (3,600 products, 3,018 in one subtree)

`CLEARWOOD_LISTING_BENCHMARK=1 npx vitest run tests/catalog-listing-benchmark.test.ts`
(`CLEARWOOD_LISTING_BENCHMARK_OUT=<file>` writes JSON, `..._ANALYZE=1` prints EXPLAIN ANALYZE,
`..._DDL=<statements>` tries candidate indexes on the throwaway database). Category grid page 1:
250 -> 98 ms, rows read 24,957 -> 13,369; grid + facets: 869 -> 172 ms; facet endpoint: 861 -> 92
ms; warm cache: 11 ms. Candidate covering indexes on `VariantAttributeValue` changed nothing
measurable and were not added. Prompt 5's larger-scale numbers are in §45.

---

## 45. Catalog correctness over time (Prompt 5)

### Visibility - the one rule

Every storefront path requires `status='ACTIVE'`, `deletedAt IS NULL` and `publishedAt` NULL or in
the past; then, by visibility (`shared/src/enums.ts`, predicates in `storefront.repository`):

| Visibility   | Category / collection / curated / whole-catalog listings, facets | Search results, autocomplete, search index | Own page, slug resolution, options, gallery, price, explicit links (related, batch, recently viewed, wishlist, CMS), cart |
| ------------ | ---------------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| PUBLIC       | yes                                                              | yes                                        | yes                                                                                                                       |
| CATALOG_ONLY | yes                                                              | no                                         | yes                                                                                                                       |
| SEARCH_ONLY  | no                                                               | yes                                        | yes                                                                                                                       |
| HIDDEN       | no                                                               | no                                         | no                                                                                                                        |

DRAFT, ARCHIVED, scheduled (`publishedAt` in the future) and soft-deleted products appear nowhere.
The repository fixed the reachability rule already (the cart and slug resolution treated every
visibility except HIDDEN as live); the enum names fix the other two columns. Before Prompt 5 the
listing used the search set for browsing (SEARCH_ONLY listed, CATALOG_ONLY never shown anywhere),
`findCards` returned any product by id, and public quotes priced any product.
`tests/catalog-correctness.test.ts` walks every path for every state.

### Pricing semantics

- **Listing filter and sort price** (`ProductListingIndex.minPricePaise`, max for the range): for
  each active, non-deleted variant (the base price when there is none), the engine's
  `unitPricePaise` for ONE unit bought on its own, channel WEB, no customer - so the DEFAULT
  customer group and `isFirstOrder=true` - no coupon, no pincode, at the refresh time. That is
  steps 1-7 of §15 (base, price list, tier at qty 1, adjustments, customisation, group discount).
  Line discount rules, coupons, shipping and GST are not in it.
- **Displayed card price**: the same `unitPricePaise`, for the caller's own group and
  `isFirstOrder`, for the product's DEFAULT variant, at request time.
- `pricingBasis` is `CUSTOMER_GROUP:<code>` whenever the caller's group is not the default group,
  whether or not it has a blanket discount; otherwise `DEFAULT_GROUP`.
- Step 6 (the group's `discountBp`) was documented but never applied; engine version 2 applies it
  once per unit, on the running price after adjustments and customisation, rounded half-up, as a
  `CUSTOMER_GROUP` component. A group price list, tier or adjustment runs first; the blanket
  discount then applies on top of it (the documented order).
- Catalog surfaces (cards, option deltas, the index) price each item as if bought alone
  (`quoteEach`: one context load, the pure engine run per line). Through `quoteCart` every card
  saw `cartItemCount` = the page size, so a rule conditioned on it changed a card's price with the
  number of cards on the page. Carts still price as carts.

### The listing reconciler (`listingReconciler.service`)

Every API process offers to run it every `LISTING_RECONCILE_INTERVAL_SECONDS` (default 60; 0 = no
timer, schedule `npm run listing:reconcile` from cron instead). A `MaintenanceTask` row is the
lease: taken by a compare-and-set `UPDATE ... WHERE leaseExpiresAt < now`, renewed between batches
(`LISTING_RECONCILE_LEASE_SECONDS`, default 300), released on completion or failure, and simply
expiring if its holder dies. One process works; the others return at once. A pass covers
`(watermarkAt, now]` and re-prices:

1. products reached by PriceAdjustment / PriceList windows that opened (`startsAt` in the span) or
   closed (`endsAt` in `[from, to)`) for the default audience, and weekday-conditioned rules at each
   IST midnight (the weekday is India's, S4; it was UTC midnight before Phases 4–5); a GLOBAL rule,
   or a pending rebuild request, re-prices everything;
2. products MySQL itself says are stale - no row, or a product/variant row written after its index
   row was computed (up to 2,000 per pass) - which repairs lost or forgotten events;
3. then prunes rows nothing can list, drops the price-bearing caches, and advances the watermark -
   only if it still holds the lease. Discount-rule and auto-coupon windows only drop caches.

Re-pricing is idempotent, so a span processed twice is wasted work, never a wrong price.
`pricing.changed` without product ids (price lists, tiers, groups, imports, GLOBAL or wide rules)
no longer rebuilds in the worker that saw it: it raises the durable `rebuildRequestedAt`, and the
lease holder rebuilds once for any number of requests. Price-adjustment writes re-price exactly
the products their old and new targets reach (up to 500 inline). Coupons, discount rules, shipping,
pricing settings, tax classes and group membership never touch the index. Category tree moves,
collection membership and attribute changes ask for a rebuild only when a live rule reads that
fact.

### ProductListingAttribute

One row per (product, attribute value) the product answers to: specs plus active-variant options.
Written in the same locked transaction as the product's price row, deleted with it, rebuilt by
`rebuildAll`, cascaded when a value or attribute is deleted, and repaired by the reconciler like the
price row. Attribute filters and attribute facet counts read only this table. No attribute is
special-cased.

### Availability

One rule, `catalog-admin/availability.ts` (SQL twin `IN_STOCK` in listing.repository): a variant
is orderable when its product is made to order, it accepts backorders, or `stockQty - reservedQty

> 0`; a product when any active variant is. Card, swatch (it used to ignore backorder and made to
order), PDP, option matrix, search document, filter and facet use it. A reservation or release
that flips a variant's availability emits `inventory.changed`, so cached grids follow; holds that
> leave it orderable change nothing a shopper sees and announce nothing. Checkout's locked
> reservation remains the final check; the cache is never authoritative.

### Caches keyed on whose prices they show

`productQueryService.pricingAudience`: anonymous shoppers and signed-in shoppers of the default
group who have not ordered yet share `anon`; everyone else gets `g<groupId>:first|returning`.
Grid, landing and CMS page caches use it (CMS pages were keyed on a group id the controller never
set, so the first renderer's prices reached everyone). PDPs stay keyed per customer.

### Card payload

Cards carry the SMALL and MEDIUM renditions only (`CARD_RENDITION_LABELS`, from §13's documented
uses), in every format the ladder produced, plus the original `url`. Galleries keep the whole
ladder. A 24-card grid page: 89 KB -> 56 KB. Since §51 cards also carry SQUARE and a `hoverImage`.

### Measured (one local machine: MySQL 8.0.46 in WSL, memory cache; not a production guarantee)

`CLEARWOOD_LISTING_BENCHMARK=1 CLEARWOOD_LISTING_BENCHMARK_PRODUCTS=<total>` (`..._REBUILD=1` also
times a full rebuild). The fixture: 80% under a 3-level, 48-leaf subtree, 1-4 variants, collections,
and a lifecycle mix (drafts, archived, hidden, search-only, catalog-only, scheduled, deleted).

| Products               | Grid p1       | Grid + facets   | Filtered + facets | Facet endpoint  | Full rebuild                               |
| ---------------------- | ------------- | --------------- | ----------------- | --------------- | ------------------------------------------ |
| 3,600 before -> after  | 109 -> 118 ms | 180 -> 140 ms   | 108 -> 117 ms     | 75 -> 55 ms     | 116 s / 181,616 q -> 10 s / 4,842 q        |
| 50,000 before -> after | 510 -> 533 ms | 2,015 -> 985 ms | 1,587 -> 660 ms   | 1,589 -> 429 ms | (~25 min extrapolated) -> 142 s / 65,177 q |

What remains is linear in the scope: a category covering 37,000 products scans them, joins their
index and stat rows and sorts, ~0.4 s cold at 50,000 (10 ms warm). Deep pages cost the same as page
1, so OFFSET is not the problem.

## 46. Performance foundation (Prompt 5B)

Sized for the stated ceiling of **1,000 products**. Nothing here changes a price, a filter or a
response shape; `tests/mutation-consistency*.test.ts` hold that line (below).

### What changed and why

- **Search reads short columns, and prepares text once per checksum.** The window scan
  (`searchDocumentRepository.scanHeads`, newest-popular first by `popularityScore DESC, id DESC`)
  reads ids, titles, boosts and the checksum only. `SqlSearchDriver` keeps normalised text in a
  per-process LRU (`SEARCH_MEMO_MAX_DOCUMENTS`, default 10,000; 0 disables) and fetches the long
  columns (`texts`) only for documents whose checksum it has not seen. Every query compares the
  checksum it just read, so an edited document can never be scored on its old text. Ranking is
  identical to the unmemoised path. When the index outgrows the window (2,000 documents) and the
  window holds too few precise hits, `headsWithEveryWord` supplements it; at 1,000 products it never
  runs.
- **Pricing configuration is cached; pages still are not.** Shipping zone per pincode
  (`price:ship:zone:`), rates per zone (`price:ship:rates:`), the default tax class and the default
  customer group (`price:set:`) are wrapped for `PRICING_CACHE_TTL_SECONDS`. `invalidatePricing`
  drops both prefixes and every group, tax-class, zone, rate and pincode write calls it. Discount
  rules and coupons are NOT cached (usage counts move at checkout).
- **A cart read loads its facts and its quote once**, and hands both to validation, lines and
  delivery (`cart.service.toDto`).
- **Cards and the pricing context select only what they render** (`storefront.repository`
  `cardInclude` is a `select`; `pricingContext.loader` selects its product columns).
- **PM2 caps the old-generation heap** (`node_args: ['--max-old-space-size=384']`, beside
  `max_memory_restart: '512M'`). The flag is not an RSS limit: V8 reports a 576 MB
  `heap_size_limit` (old space plus young-generation reserve), and RSS also carries the Prisma
  engine. Without it, V8's lazy collection let RSS cross 512 MB under load and PM2 would recycle
  healthy workers.
- **Test teardown drains catalog events and the listing reconciler** before closing Prisma
  (`tests/setup.ts`). With work still in flight, `DROP DATABASE` sat in "Waiting for table metadata
  lock" until the 60 s hook timeout; draining first removed it.
- `queryBudgets.ts` baselines were re-measured; no ceiling moved. The ceilings stay above the
  cold-configuration count on purpose: configuration is warm in production, pages are cold.

### Not done, on purpose

Export batching (it fixed a heap OOM at 50,000 products, irrelevant at 1,000) and a composite
`SearchDocument` window index (no gain at 10,000). A `LIKE` prefilter for search was measured slower
and rejected.

### Consistency tests

`tests/mutation-consistency.test.ts` (memory cache) and `tests/mutation-consistency-redis.test.ts`
(real Redis, when `CLEARWOOD_TEST_REDIS_URL` is set) share `tests/helpers/consistencySuite.ts`:
admin writes through the API, public reads with caches warmed first. They cover price, inventory,
category, visibility/unpublish, variant price, group discount, default-group discount, tax rate,
shipping rate, search rename, memo-vs-no-memo ranking and the card key set. Each was verified to
fail when, in turn, `dropStorefront` was a no-op, product/inventory events skipped reindexing,
`invalidatePricing` kept `price:set:`/`price:ship:`, or the memo ignored the checksum.

### Harness

`tests/perf-baseline.test.ts` (opt-in, `CLEARWOOD_PERF_BASELINE=1`): `CLEARWOOD_PERF_PRODUCTS`,
`_RUNS`, `_CONCURRENCY` (e.g. `1,10,25,50,100`), `_SECONDS`, `_REDIS_URL`, `_NODE_ARGS`,
`_ONLY` (scenario keys; `none` = load only), `_OUT` (JSON), `_CPU_PROFILE_DIR`, `_EXPORT=1`. The load
test forks `tests/helpers/perfServer.ts` with an 8-connection pool. Both benchmarks build their
catalog with `tests/helpers/benchCatalog.ts`.

### Measured at 1,000 products (one local machine: 16 cores, MySQL 8.0.46 in Docker; not a production guarantee)

| Path (cold / warm p50)    | ms      | Statements (cold) |
| ------------------------- | ------- | ----------------- |
| Category grid + facets    | 53 / 8  | 28                |
| Filters                   | 40 / 9  | 31                |
| Search                    | 69 / 62 | 37                |
| PDP                       | 58 / 4  | 72                |
| Quote (3 lines + pincode) | 15 / 14 | 13                |
| Cart (10 lines)           | 35 / 35 | 30                |

One process, Redis, heap flag, pool 8: ~230 rps at 10 concurrent (p95 125 ms), ~257 rps at 100
(p95 919 ms, queueing), 0 errors, RSS 353-409 MB (590-606 MB without the flag, same throughput),
live heap after GC ~72 MB. With the memo disabled, warm search is ~102 ms and throughput at 10
concurrent falls to ~104 rps.

## 47. The dynamic catalog: admin control over time (catalog management phase)

The admin owns the catalog; MySQL holds it; Redis only remembers answers. Nothing below names a
category, attribute or product in code - behaviour hangs off `Category.kind`, product flags,
settings and rules.

### Visibility is effective, not per-row

A category is live only if it and every ancestor are active and not deleted
(`category.service.liveCategoryIds`, one fresh query - callers sit behind their own caches).
Deactivating a parent hides its whole subtree - tree, detail, listings, navigation, search, CMS,
redirects, PDP breadcrumbs - without touching the children's flags. A category cannot be restored
under a deleted parent (409 `CATEGORY_PARENT_DELETED`). Collections honour `startsAt`/`endsAt`
everywhere they surface (`storefront.repository.liveCollectionWhere`).

### Rule categories and time-aware merchandising (`modules/storefront/merchandising.ts`)

- `NEW_ARRIVALS`, `SPECIAL_COLLECTION` and `MAKE_YOUR_OWN` categories are rules: they list their
  explicit links plus every product in the parent's subtree (the whole catalog for a root) with the
  fact - new arrival, `isSpecialCollection`, `allowCustomization`. Judged in the listing SQL.
- New arrival = the `isNewArrival` override, or live (`publishedAt`, else `createdAt`) within
  `catalog.new_arrival_days` (default 30; 0 = flag only). Featured = `isFeatured` until
  `featuredUntil`. Cards, the PDP, the listing filter, automatic-collection rules and the search
  boost all use the same predicates.
- Badges are data: `catalog.badges` names which codes show and their words; a product's own
  `badgeText`/`badgeColor` comes first. No badge word exists in code.
- Publishing takes an optional `publishAt`: a future date schedules the product (`SCHEDULED`).

### The clock is reconciled, not flushed

The listing reconciler (§45, one MySQL lease across PM2 workers, watermark per span) gained a
schedule phase (`catalogSchedule.repository`, half-open spans): scheduled products that went live
get their search documents, ended featured windows lose their boost, new-arrival expiries and
collection windows drop the caches that judged them (`invalidateSchedule`), AUTOMATIC collections
are re-evaluated quietly (announced only when membership changed) and `productCountCache` is
recomputed - rule categories counted by the listing SQL itself - whenever the catalog was written,
a boundary crossed or the UTC day changed.

### Admin surfaces added

- `GET/PUT /admin/catalog/settings` - page sizes, out-of-stock policy, new-arrival window, badges
  (merged per code; `null` switches one off). Audited as `SETTING_CHANGED`.
- `GET /admin/catalog/categories/:id/products`, `POST .../products/reorder` - the curated order
  `sort=CURATED` shows. `ProductCategory.position` is the product's place in that category: kept
  when links are rewritten, appended for a new link. Primary is `isPrimary`, never position 0.
- `POST /admin/catalog/collections/:id/restore`; the list takes `includeDeleted`.
- Bulk: `ACTIVATE` passes the publish gate and needs `catalog.product.publish`; `ADD_CATEGORY`,
  `REMOVE_CATEGORY`, `SET_MERCHANDISING`; targets validated once; targeted invalidation.
- Admin product list: compact rows (`publication`, flags, thumbnail) and filters for collection,
  publication, visibility, merchandising flags, customizable, made-to-order and created dates;
  `q` also matches variant SKUs; the stock filter uses the availability rule.

### Variants, import, media

- A variant's options must be active, variant-defining for the product (globally or via its
  primary category), and use the same attributes as its siblings (422
  `ATTRIBUTE_NOT_VARIANT_DEFINING` / `VARIANT_OPTIONS_INCONSISTENT`). The option matrix carries
  each value's `description`.
- CSV import applies the admin API's rules: enum and number validation, live references only,
  category cycle/depth checks with subtree path rewrites, variant options from the export's
  `attributeCodes`/`attributeValueCodes`, price rules validated by `priceAdjustmentCreateSchema`.
  A column the file does not carry is never written (it used to reset prices to 0).
- Moving a gallery item between product and variant moves its `MediaUsage` row; every gallery
  change refreshes `completenessScore`.

### Contract work and enquiries

`Contract Based Work` categories are kind `SERVICE` with `leadFormKey = 'contract-work'`: the
storefront shows the form, not a grid. `POST /api/v1/enquiries` (rate limited, CSRF when signed
in, honeypot) accepts a form key only while a live surface offers it - an active `LEAD_FORM`
navigation item, a live category's `leadFormKey`, or an active `LEAD_FORM_CTA` block. Admins work
the queue at `/admin/enquiries` (`lead.enquiry.read/update`; moving the owner needs
`lead.enquiry.assign`; optimistic locking; the audit diff holds workflow fields only). An enquiry is
never an order: nothing is priced, reserved or paid. No mail is sent (SMTP is on hold); Prompt 10B
builds its lead forms on this.

### The seed is create-only

Categories, attributes, collections and navigation items that exist are the admin's: a re-run
(every deploy) only adds what is missing. A category is matched by slug or by a slug it was
renamed from (`SlugRedirect`); a deleted one stays deleted with its seeded subtree; attribute links
are written only for categories the run creates. Navigation items match on what they point at,
menu-wide for categories (§48: a deleted item is no longer re-added). Demo data (`SEED_DEMO`,
development only) is create-only too (A-121): a demo row an admin or a shopper changed stays so.

## 48. Catalog hardening: production seeds, scoped invalidation, relationships (Prompt 6)

No schema change and no migration: everything below is code over the existing tables.

### Seeds establish defaults; they never control production

Every structural seed is CREATE-ONLY, deleted rows included, so a deploy's re-seed can add what
is missing but never rewrite, reorder, re-activate or resurrect what an admin changed:

- Tax classes and customer groups are matched on `code`; a seeded default is only made default
  when no active default exists (never a second default, never a demoted admin choice).
- Rows the admin API HARD-deletes leave nothing to match, so the seed only writes them together
  with their owner: navigation items only for a menu, category or collection created in the same
  run (`seedCategories`/`seedCollections` return what they created); attribute groups only
  alongside a new attribute that needs them; search synonyms once, recorded by the private
  `seed.search_synonyms` setting.
- Collections renamed by an admin are found through their `SlugRedirect`, like categories.
- Brands are create-only; the demo catalog is attached only to demo SKUs and only to a brand the
  same run created, so an admin-created or deliberately unbranded product is never re-branded.
- Settings seeds are create-only too (AUDIT A-008): an existing row, value and metadata alike, is
  never written, and `payment.split.enabled` takes `SPLIT_ENABLED` only when it is created.
  Changing an existing install's setting is the admin's job or a migration's, never the seed's.
  No setting is resynced: `address.indian_states`, the one that was, is no longer written (A-185).
- Money and logistics configuration (A-008): split accounts, the pickup location and shipping
  providers are matched on their immutable `key`/`code` and never updated. Split rules are
  hard-deleted by the admin API, and a shipping zone's code and a rate's name are editable, so
  neither has a stable key: their starter sets are written once, recorded by the private
  `seed.split_rules` and `seed.shipping` settings (an install seeded before the markers existed
  is marked, not re-filled).
- Roles, the system media folders and pages, and the CMS content (FAQ, help centre, testimonials,
  stores) are created once (A-121); those the admin API hard-deletes or lets the admin re-key,
  rename or rewrite are remembered by private `seed.*` marker settings, so an edit or a deletion
  stays. A permission's group and danger flag are derived from its code and still resync.

`tests/seed-idempotency.test.ts` edits and deletes every one of these before re-seeding.

### Invalidation is scoped to what was written

- CSV import collects what each chunk wrote and announces it only after that chunk commits:
  PRODUCT/VARIANT drop the product payloads once and re-price and re-index exactly those
  products (`invalidateProducts`); CATEGORY invalidates the nodes (the tree when one was created
  or moved); ATTRIBUTE_VALUE each changed attribute; PRICE_ADJUSTMENT the reach of every rule
  before and after (`announcePriceRules`, the admin API's own path). Navigation, settings,
  category-attribute and CMS FAQ/banner caches stay warm; a rolled-back chunk announces nothing.
- CMS pages are storefront renders of catalog cards: every storefront invalidation now drops
  `cms:page:` too, so a product, price, stock or badge change shows in cached CMS product blocks.
- `Category.productCountCache` follows the writes that move it at once (a coalesced per-process
  recount, `categoryCounts.service`, after product, removal and category events that can change
  a count); the reconciler still recounts on its schedule as the cross-worker backstop.

### Product relationships

`ProductRelation.type` is a code (D2): RELATED, SIMILAR, ALTERNATIVE, REPLACEMENT, COMPLEMENTARY,
FREQUENTLY_BOUGHT (frequently bought together), CROSS_SELL, UPSELL, BUNDLE_ITEM, VARIANT_OF_STYLE -
a new kind is one more code. `PUT /admin/catalog/products/:id/relations` refuses a self-relation,
the same product twice under one type and deleted products (422); a draft or hidden target may be
curated and simply never shows. The PDP adds `relationGroups` (every type in that order, members
by `position`, only products a shopper can open) beside `related` and `frequentlyBoughtTogether`.
`GET /catalog/products/:slug/related?type=` returns exactly that curated group - never the
category fallback, which only the untyped call uses. SIMILAR is mirrored onto the other product.

### Contract work stays out of the purchasable catalog

A `SERVICE` category takes enquiries, not products: filing a product under one is refused on every
write path (422 `CATEGORY_NOT_PURCHASABLE` - admin API, bulk ADD/MOVE, CSV import), and a category
holding products cannot become one (409 `CATEGORY_HAS_PRODUCTS`). The category tree and the
landing expose `kind` and `leadFormKey`, so the storefront opens the right form without naming a
category. The enquiry limiter is keyed per client (rotating the typed email buys nothing).
Enquiry notifications stay on hold with SMTP.

## 49. The catalog chain on `clearwood_prod` (Prompt 8 deploy)

Run ON the VPS (`/srv/clearwood`, commit `0e82ab3`), not through the tunnel: `migrate deploy` of the
five catalog migrations took 32 s, a structural seed 56-89 s.

- **`backend/.env` pointed at `clearwood_db`** (an empty database). Only the database name was
  changed to `clearwood_prod`; the pre-change file is kept in `~/clearwood-backups/env/`.
  `clearwood_app@127.0.0.1` holds ALL on `clearwood_prod` only.
- Backups (mysqldump, mode 600) in `~/clearwood-backups/db/`: before the migrations, and after the
  seed. All six migrations applied, checksums match, drift against `schema.prisma` is empty.
- The seed is create-only, so the 111 categories seeded by 17A kept their 17A labels ("Fabric",
  "All", "Special Collection"); the four missing groups (Bedroom Headboard, Furniture Pillows,
  Furniture Accessories, Contract Based Work) were added with their children. Positions
  the new rows shared with old ones were set to the reviewed order through the admin API, and the
  17A test leftover `catalog.default_page_size = 99` (above the max of 96, which made every
  catalog-settings update fail validation) was set back to 24.
- Verification ran against a temporary loopback-only production-mode instance with in-memory
  secrets and temporary admin accounts; everything it created was removed, audit rows kept.
- It found two search-index races, both fixed: concurrent upserts of one document (P2002) and
  overlapping whole-family rebuilds pruning newer documents (`tests/concurrency-search-index.test.ts`).
- The VPS has no PM2 and no Redis, `deployer` has no passwordless sudo, and the API is not running.
  `backend/.env` still has `NODE_ENV=development` (PM2 sets production), `AUTH_COOKIE_SECURE=false`,
  placeholder secrets and the placeholder admin email, so production cannot boot until the owner
  sets them (`npm run check:production`).
- The seed wrote mega-menu `menuColumn` values above 10 (11-13 in production, where Complete
  Interior Solutions and Bedroom Headboard share 11) while the admin API accepts 0-10. The seed now
  spreads the groups over 1-`NAVIGATION_MENU_COLUMN_MAX` (`tests/seed-navigation-limits.test.ts`),
  but it is create-only, so rows already in production keep 11-13 until corrected in the admin.

## 50. Admin closure pass (pre-final admin UI)

- **Low stock ignores the trash**: variants of a product in the trash are no stock risk
  (`inventory.service.lowStock`, `tests/low-stock.test.ts`).
- **Seeded specifications vs the publish gate (admin finding F14)**: 66 of the 71 demo products
  carried specifications (warranty, frame wood, assembly, cushion firmness...) that their primary
  category's lineage never linked, so the gate refused them with `INVALID_CATEGORY_ATTRIBUTES`.
  The gate is right (specifications must be attributes the primary category resolves, ancestors
  included); the seeded tree was incomplete. The top-level categories in
  `prisma/seed/data/categories.ts` now link what their products use. The seed stays create-only:
  links are written only for categories a run creates, so existing databases (and admin choices)
  are untouched; an existing database is fixed by linking the attribute in the admin.
  `tests/seed-publish-gate.test.ts` checks the seed data statically, every seeded demo product
  against the live gate, and that a link on an ancestor satisfies the gate.
- **Minimum product image size**: `MIN_PRODUCT_IMAGE_DIMENSION` (default 1024, 0 disables) is the
  shortest side a raster image (not SVG or GIF) needs to join a product gallery. It is checked when
  images are attached, for every item before anything is written (attach commits item by item),
  and refused with 422 `IMAGE_TOO_SMALL` (`details: { mediaId, width, height, minDimension }`).
  Uploads are not affected: icons, swatches and logos are legitimately small. `GET
/admin/media/config` publishes it as `minProductImageDimension`. Galleries written before the
  rule, including the seeded demo images (1200 x 900), are left as they are; tests that attach
  images upload their own (`tests/helpers/galleryImages.ts`).

## 51. Storefront media contract (Prompt 02A)

The storefront (a separate Next.js repository) never builds an image URL from a storage key, a path
or an id: a reference that carries only an id renders as nothing. Before this change every category
hero, collection banner, banner placement, wood-finish swatch, navigation icon, store photo and
testimonial avatar was an id only, CMS renditions carried storage paths without URLs, and cards
carried no second image. Every change below is additive: no field was removed, renamed or retyped,
and no migration was needed.

**One resolver.** `modules/media/publicImage.service.ts` turns media ids into `PublicImageDto`
(an alias of `ProductImageDto`, the card image shape: original `url`, `sources[]` with a URL per
rendition, blurhash, LQIP, dominant colour, focal point, alt). One SQL statement
(`mediaRepository.findPublicImages`: `Media LEFT JOIN MediaVariant`, only the requested labels)
loads any number of ids; a media row that is deleted or not `READY` resolves to `null`, as does an
unset id. Every URL comes from `storage.url()`. Which renditions each slot carries is data in
`shared/src/constants.ts` (`PUBLIC_IMAGE_RENDITIONS`), not a per-endpoint literal.

### BC-1 - URLs for CMS media

- **WHY**: `pageRenderer.service` `mediaDto()` returned the stored `Media.url` column and each
  rendition's storage `path`. The storefront could only use the heavy original.
- **ENDPOINTS**: `GET /content/home`, `GET /content/pages/{slug}` (every block's media, `heroMedia`,
  `seo.ogMedia`).
- **RESPONSE CHANGE**: the top-level `url` is `storage.url(path)` (the driver's answer, not a column
  written at upload time, so a base-URL or CDN change applies at once); every `sources[]` entry
  gains `url`. `path` stays.
- **Fixed on the way**: category icons (`CATEGORY_CIRCLES`), collection banners
  (`FEATURED_COLLECTION`, `COUNTDOWN_DEAL`), testimonial avatars and brand logos were never
  hydrated: those rows were loaded in the same phase as the media query, so their ids never reached
  it and the fields were always `null`. They are now loaded one phase earlier (the same statements,
  in a different order), so the hydration count is unchanged and they resolve.
- **BACKWARD COMPATIBILITY**: additive (`url` on sources); the top-level `url` is the same string
  unless the storage base URL changed since upload.
- **TESTS**: `tests/storefront-media-contract.test.ts` walks every media object in `/content/home`
  and a page and requires an absolute URL under the driver's public base on the original and every
  source, with `path` kept; a stale `Media.url` column is not served; icons, banners, avatars and
  logos resolve; `cms-hydration.test.ts` and `query-budgets.test.ts` hold the count.

### BC-2 - a secondary (hover) image on product cards, and BC-2b

- **WHY**: admins can set HOVER images and `/gallery` returns them, but cards carried the PRIMARY
  only, so the storefront had no crossfade.
- **ENDPOINTS**: every card surface built on `toProductCard`: listings, curated strips, search,
  related, `products/batch`, CMS product blocks, wishlist, recently viewed.
- **RESPONSE CHANGE**: `ProductCardDto.hoverImage: ProductImageDto | null`. The card query loads the
  PRIMARY (unchanged, whatever its scope) and the first generic HOVER - no variant, no colour, a
  media row not deleted, lowest `position`, then id - in the SAME statement
  (`primaryMark desc, position asc, id asc`, take 2). The mapper picks each by role, never by index.
- **BC-2b**: `CARD_RENDITION_LABELS` gains `SQUARE`, the only `cover` preset, so a 1:1 card frame
  gets a true 800 x 800 crop from any product image (product gallery images are at least
  `MIN_PRODUCT_IMAGE_DIMENSION`, 1024, on the shortest side). Kept because the 24-card JSON grew
  within the 35% gzip budget (measured below).
- **BACKWARD COMPATIBILITY**: one new key on the card and extra `sources[]` entries; nothing moved.
- **TESTS**: a card with and without a HOVER; variant- and colour-scoped HOVERs never reach a card;
  both card key-set tests list `hoverImage` deliberately; SQUARE sources on card images; query
  budgets unchanged.

### BC-10 - list settings (`site.usp_lines`)

- **WHY**: `contentSettingsSchema` accepted only scalars, so `PUT /admin/content/settings` could not
  write the JSON array the seed stores in `site.usp_lines`, and the owner could not correct the
  selling-point lines the storefront footer renders.
- **ENDPOINTS**: `PUT /admin/content/settings`; read back through `GET /settings/public` and
  `GET /admin/content/settings`.
- **RESPONSE CHANGE**: none. The request may now carry a list of up to 20 strings (each trimmed,
  1-200 characters). It is stored as JSON, so the public payload is the same real array. A list
  sent to a key whose stored `valueType` is not `json` is refused with 422 `VALIDATION_ERROR`
  (`details: { key, valueType }`) rather than stringified. Nested objects remain unsupported.
- **BACKWARD COMPATIBILITY**: every scalar request that was valid still is, and is stored the same.
- **TESTS**: `site.usp_lines` round-trips end to end; a 21-entry list and a 201-character entry are
  422; a string setting still round-trips; a list for a string key is 422 and changes nothing; every
  other public key is unchanged.

### BC-3 - media wherever a public DTO returned only an id

- **WHY**: public DTOs returned ids no public endpoint resolved.
- **RESPONSE CHANGE** (a sibling next to every existing id; no id changed):

  | DTO (endpoint)                                                          | New fields                         | Renditions                             |
  | ----------------------------------------------------------------------- | ---------------------------------- | -------------------------------------- |
  | `CategoryLandingDto.category` (`/catalog/categories/{slug}/landing`)    | `bannerMedia`, `mobileBannerMedia` | DESKTOP, MOBILE, LARGE, XLARGE         |
  | `CategoryLandingDto.children[]`                                         | `iconMediaId`, `iconMedia`         | SMALL, MEDIUM                          |
  | `CategoryNode` (`/catalog/categories/tree`, a detail and its children)  | `iconMedia`                        | THUMB, SMALL                           |
  | `CategoryDetail` (`/catalog/categories/{slug}`)                         | `bannerMedia`, `mobileBannerMedia` | DESKTOP, MOBILE, LARGE, XLARGE         |
  | `CollectionDto` (`/catalog/collections`, `/catalog/collections/{slug}`) | `image` / `banner`, `mobileBanner` | MEDIUM, LARGE / DESKTOP, MOBILE, LARGE |
  | Banner (`/content/banners`, `HERO_SLIDER` `data.banners`)               | `media`, `mobileMedia`             | DESKTOP, MOBILE, LARGE, XLARGE         |
  | `ProductSwatchDto`, `FacetValueDto`, `OptionValueAvailabilityDto`       | `swatchImage`                      | THUMB                                  |
  | `NavigationNode` (`/navigation/{key}`)                                  | `icon`                             | THUMB, SMALL                           |
  | Stores (`/content/stores`, `STORE_LOCATOR` `data.stores`)               | `images` (in `mediaIdsJson` order) | MEDIUM, LARGE                          |
  | Testimonials (`/content/testimonials`)                                  | `avatar`                           | THUMB, SMALL                           |

- **Statements**: each payload resolves all of its ids in one batched statement, or none when it
  has no id. Swatches are attribute-value configuration read by three payloads (the grid, the
  facets, the option matrix), so they come from one cached map of every swatch image
  (`attr:swatch:`, one statement when cold, shared by every payload in the request). In the CMS the
  banner, store, icon, avatar and logo ids join the page's existing media statement: no new one.
  A landing or a collection page needs its own images AND the swatch map for its cards and facets,
  so it resolves its images first with `loadWithSwatches`: while the map is cold, that one
  statement also reads it (flagged `isSwatch`) and the cards and facets join it. Every response
  therefore adds at most one statement (`tests/storefront-media-contract.test.ts` measures every
  path).
- **Invalidation**: a media write (replace, reprocess, soft or hard delete, restore, alt text, focal
  point) asks which cached references resolve the asset (`mediaRepository.findReferences`: three
  one-row reads) and drops exactly those payloads: category icons and banners (`cat:tree:`,
  `cat:slug:`, landings under `sf:list:`), navigation icons (`nav:`), swatches (`attr:swatch:`,
  listings, facets, PDPs); CMS pages and `cms:banner:` always, as before. Collections, banners,
  stores and testimonials are read live outside the CMS. An attribute write drops `attr:swatch:`
  with the rest of its caches.
- **BACKWARD COMPATIBILITY**: additive; every `*MediaId` field is unchanged. `toProductCard` takes
  the swatch map as a fourth argument (`publicImageService.swatchesForCards`).
- **TESTS**: every field resolves when set and is `null` when unset, deleted or not `READY`, with
  exactly its slot's renditions; ids unchanged; the statements each path adds; replacing, deleting
  and restoring an asset show on the next public read without a manual cache drop.

### Measured

`tests/media-contract-measure.test.ts` (opt-in: `CLEARWOOD_MEDIA_MEASURE=1`, plus
`CLEARWOOD_MEDIA_MEASURE_OUT=<file>` for a JSON report) reads every path COLD, with each catalog
cache dropped except pricing and settings: first on the seed, then with a READY image on every
reference BC-3 resolves ("media": root and child category icons, the landing's banners, every
collection's images, main-menu icons, swatches, store photos, avatars, banner mobile images).
Statements come from the query counter and match `x-query-count`; bytes are the JSON body. Before
is `main` at `c553f92`, after is this change.

| Path (cold)                            | Statements seed | Statements media | Raw seed                  | Gzip seed                | Raw media                  | Gzip media               |
| -------------------------------------- | --------------- | ---------------- | ------------------------- | ------------------------ | -------------------------- | ------------------------ |
| `/catalog/products?limit=24`           | 30 → 30         | 30 → 31          | 77,688 → 126,645 (+63.0%) | 11,943 → 15,868 (+32.9%) | 79,551 → 186,909 (+135.0%) | 11,983 → 17,178 (+43.4%) |
| `/catalog/categories/{slug}/landing`   | 43 → 43         | 43 → 44          | 37,839 → 55,912 (+47.8%)  | 6,887 → 8,106 (+17.7%)   | 38,621 → 98,368 (+154.7%)  | 6,940 → 9,413 (+35.6%)   |
| `/catalog/categories/{slug}`           | 10 → 10         | 10 → 11          | 24,761 → 25,179 (+1.7%)   | 4,389 → 4,421 (+0.7%)    | 25,589 → 51,903 (+102.8%)  | 4,479 → 5,430 (+21.2%)   |
| `/catalog/categories/tree`             | 1 → 1           | 1 → 2            | 60,923 → 63,643 (+4.5%)   | 6,443 → 6,488 (+0.7%)    | 61,774 → 102,826 (+66.5%)  | 6,492 → 7,327 (+12.9%)   |
| `/navigation/MAIN`                     | 4 → 4           | 4 → 5            | 54,045 → 56,025 (+3.7%)   | 5,643 → 5,671 (+0.5%)    | 54,183 → 62,379 (+15.1%)   | 5,692 → 6,508 (+14.3%)   |
| `/catalog/collections`                 | 1 → 1           | 1 → 2            | 1,681 → 1,916 (+14.0%)    | 576 → 591 (+2.6%)        | 2,026 → 16,436 (+711.3%)   | 627 → 1,336 (+113.1%)    |
| `/catalog/collections/{slug}`          | 33 → 33         | 33 → 34          | 58,233 → 91,315 (+56.8%)  | 9,253 → 11,830 (+27.9%)  | 59,567 → 135,139 (+126.9%) | 9,340 → 13,100 (+40.3%)  |
| `/content/banners?placement=HOME_HERO` | 1 → 2           | 1 → 2            | 885 → 3,315 (+274.6%)     | 452 → 995 (+120.1%)      | 931 → 6,139 (+559.4%)      | 469 → 1,226 (+161.4%)    |
| `/content/home`                        | 36 → 36         | 36 → 37          | 94,813 → 158,378 (+67.0%) | 12,483 → 20,108 (+61.1%) | 96,262 → 246,328 (+155.9%) | 12,535 → 22,536 (+79.8%) |
| `/catalog/products/{slug}`             | 73 → 73         | 73 → 74          | 26,732 → 32,581 (+21.9%)  | 4,722 → 5,133 (+8.7%)    | 26,893 → 37,789 (+40.5%)   | 4,741 → 5,437 (+14.7%)   |
| `/catalog/products/{slug}/options`     | 35 → 35         | 35 → 36          | 1,200 → 1,238 (+3.2%)     | 464 → 472 (+1.7%)        | 1,223 → 1,982 (+62.1%)     | 484 → 789 (+63.0%)       |
| `/catalog/filters?categorySlug={slug}` | 12 → 12         | 12 → 13          | 13,721 → 15,298 (+11.5%)  | 2,570 → 2,583 (+0.5%)    | 13,997 → 24,226 (+73.1%)   | 2,590 → 3,020 (+16.6%)   |
| `/content/stores`                      | 1 → 1           | 1 → 2            | 3,321 → 3,357 (+1.1%)     | 697 → 705 (+1.1%)        | 3,408 → 6,591 (+93.4%)     | 723 → 1,102 (+52.4%)     |
| `/content/testimonials`                | 1 → 1           | 1 → 2            | 4,314 → 4,426 (+2.6%)     | 1,260 → 1,261 (+0.1%)    | 4,498 → 12,978 (+188.5%)   | 1,261 → 1,701 (+34.9%)   |

- On the seed one count changes: `/content/banners` now resolves the seeded hero images (+1). With
  media every path adds at most one statement cold, and none warm (the tree, navigation, landing
  and swatch map are cached). The query budgets, measured on the seed, are unchanged; one more
  statement fits every ceiling (the tree is then at its ceiling, 2 of 2), so the tree keeps
  `iconMedia`.
- The 24-card listing grows 32.9% gzip on the seed: the hover image 26.6%, then `SQUARE` 4.97% on
  top (15,116 → 15,867 bytes). That is inside the 35% BC-2b budget, so `SQUARE` stays.
- Most raw growth is absolute URLs and each image's `lqip` data URI, which gzip largely absorbs.
  The home page grows most on the seed (61.1% gzip): URLs on every CMS source, and cards with a
  hover image and `SQUARE`.

**Not settable yet** (an admin task the owner must approve): the admin UI has no field for the
category icon and banners, the collection image and banners, or `SWATCH_IMAGE` attribute values,
and store photos are a raw "Photo IDs" box. BC-3 makes these images readable, not settable.

**Known limitations**, deliberately not fixed here:

- `SQUARE` is cropped by sharp's saliency detector (`position: 'attention'`,
  `image.processor.ts`), so it ignores the admin's focal point. Harmless for the square PRIMARY
  images the storefront brief asks for; a focal-point-aware square crop is a later change.
- `withoutEnlargement` keeps `SQUARE` at `min(width, 800) x min(height, 800)`: a source under 800 px
  on one side yields a non-square rendition (1000 x 700 gives 800 x 700). Product gallery images
  cannot be that small (1024 minimum), so cards always get 800 x 800.

## 52. Storefront URLs, SEO, caching and limits (Prompt 02B, production program Phase 2)

The storefront's 02B asks (`frontend_clearwood/docs/prompts/02B-backend-urls-seo-limits.md`),
delivered in Phase 2 of the program in `docs/AUDIT.md` (A-058, A-102, A-103, A-104). Each entry
records WHY / ENDPOINTS / RESPONSE CHANGE / BACKWARD COMPATIBILITY / TESTS, and where the code
differed from what 02B assumed.

### BC-4 - one category URL scheme

- **WHY**: `navigation.service` `resolveUrl()` emitted `/c/{slug}` for CATEGORY items, while the
  sitemap, `seoService.metaFor` canonicals, the landing `canonicalPath` and the resolver use
  `/{slug}`; the storefront answered every menu click with a 301.
- **ENDPOINTS**: `GET /navigation/{key}` (every menu).
- **RESPONSE CHANGE**: a CATEGORY item's `url` is `/{slug}`. COLLECTION (`/collections/{slug}`),
  URL, PAGE and LEAD_FORM items are unchanged.
- **BACKWARD COMPATIBILITY**: a value change, not a shape change. Neither client reads it: the
  storefront builds category links from `categorySlug` (`src/lib/urls.ts`) and keeps its `/c/` 301
  for old links; the admin has no `/c/` anywhere in `src` (checked with `git grep`).
- **TESTS**: `catalog.test.ts` - the seeded MAIN menu's sofas item is `/sofas`, and every CATEGORY
  item's URL is exactly the path of its entry in `/sitemap-categories.xml`.

### BC-6 - a sitemap that lists only real pages

- **WHY**: the products section listed every ACTIVE, undeleted product (HIDDEN and scheduled ones
  included), categories ignored an inactive ancestor and collections ignored their window, so
  slugs of hidden and future products reached search engines (§45). Any `/sitemap-products-<n>.xml`
  was built and cached; `-0` answered 500 (a negative offset), found on the way.
- **ENDPOINTS**: `GET /sitemap.xml`, `GET /sitemap-{section}[-{page}].xml` (root-mounted).
- **RESPONSE CHANGE**: products by `reachableWhere` (ACTIVE, not deleted, not HIDDEN, published),
  categories by `categoryService.liveIds()`, collections by `liveCollectionWhere`, through
  repository reads (`storefrontRepository.findReachableForSitemap`, `findLiveCollectionsForSitemap`,
  `categoryRepository.findForSitemap`). Each section's entry count is cached once
  (`cms:sitemap:{section}:count`) and `seoService.servePage` refuses a page past the last one, or
  below 1, with the same 404 as an unknown section BEFORE any page is built or cached. The index
  uses the same counts, so it never links a page the sections refuse. Pages and help are unchanged
  (live scheduled pages are A-101, Phase 5).
- **BACKWARD COMPATIBILITY**: fewer URLs, no shape change. Crawlers only; neither client reads the
  sitemap.
- **TESTS**: `sitemap-live.test.ts` - one test per state (draft, archived, hidden, scheduled and
  soft-deleted products; a child of an inactive parent; a collection before and after its window,
  and an inactive one), each absent while a live one is present; CATALOG_ONLY and SEARCH_ONLY
  products stay; page 7 is 404 with no cache key written; page 0 is 404; every page the index
  lists answers 200.

### BC-7 - never let a shared cache store a personalised answer

- **WHY**: catalog and CMS reads are priced per customer group (`pricingAudience`) and CMS pages,
  banners and the announcement bar are chosen per device, but every one was sent
  `Cache-Control: public` and varied only on `Origin, Accept-Encoding`. The day a CDN or an nginx
  cache sits in front of the API, one group's prices or the mobile layout reach everybody.
- **ENDPOINTS**: `GET /catalog/products`, `/catalog/products/{slug}`, `/catalog/categories/{slug}/landing`,
  `/catalog/filters`; `GET /content/home`, `/content/pages/{slug}`, `/content/banners`,
  `/content/announcement`.
- **RESPONSE CHANGE**: one helper (`utils/httpCache.sendCacheHeaders`) for both controllers. A
  signed-in request (`req.auth` set by `optionalAuth`) gets `private, max-age=<same>`; anonymous
  answers keep `public, max-age=<same>` (with `stale-while-revalidate=60` on catalog reads, as
  before). When the device came from the User-Agent (no `device` query) the answer carries
  `Vary: User-Agent`; with an explicit `device` it does not. The ETag and the 304 are unchanged,
  and a 304 repeats the same headers. Beyond 02B: banners get the same `Vary` rule (they are
  chosen per device too); catalog answers never vary on the User-Agent (nothing in them depends
  on it).
- **BACKWARD COMPATIBILITY**: headers only, no body change.
- **TESTS**: `http-cache-headers.test.ts` - six cacheable reads public when anonymous and private,
  with the same max-age, when signed in; home, a page and banners vary on the User-Agent only when
  the device was inferred; the announcement always does; catalog reads never do; a repeat with
  `If-None-Match` is 304 with the same ETag, `Cache-Control` and `Vary`, signed in or not.

### BC-11 - category images big enough to be tiles

- **WHY**: tree nodes carried `icon` (THUMB, SMALL: 320 px at most) and landing children
  `categoryTile` (SMALL, MEDIUM: 640 px), but the storefront shows both as 4:5 tiles about 330 CSS
  px wide, which need about 660 px at 2x; tree tiles were visibly soft.
- **ENDPOINTS**: `GET /catalog/categories/tree`, `GET /catalog/categories/{slug}` (the detail and
  its children), `GET /catalog/categories/{slug}/landing` (children). Navigation is untouched.
- **RESPONSE CHANGE**: `PUBLIC_IMAGE_RENDITIONS.treeTile = ['SMALL', 'MEDIUM', 'LARGE']` (new, in
  `shared/src/constants.ts`) for every `CategoryNode.iconMedia`; `categoryTile` gains `LARGE`.
  Navigation icons keep `icon` (THUMB, SMALL). This supersedes the `CategoryNode` and landing
  `children[]` rows of §51's table. No new statement: only the label filter of the existing batched
  media read widened.
- **BACKWARD COMPATIBILITY**: `iconMedia` keeps its shape; its `sources[]` lists SMALL, MEDIUM and
  LARGE (each in every format the ladder produced) where it listed THUMB and SMALL. A client
  choosing by width (srcset) is unaffected; one that looked for THUMB on a tree node must use
  SMALL. `shared/src/constants.ts` changed: a re-pin for both clients.
- **MEASURED** (`CLEARWOOD_MEDIA_MEASURE=1 npx vitest run tests/media-contract-measure.test.ts`,
  every read cold; bytes raw / gzip; statements in brackets). `seed`: the seed as it is (no
  category icons). `media`: 02A's scenario, a 400 x 400 icon (too small for MEDIUM or LARGE).
  `tiles`: a 1200 x 1500 tile on every root, the landing's children and the MAIN top-level items.

  | Path (cold)                 | Scenario | Before               | After                | Change         |
  | --------------------------- | -------- | -------------------- | -------------------- | -------------- |
  | `/catalog/categories/tree`  | seed     | 63,643 / 6,501 (1)   | 63,643 / 6,501 (1)   | 0 / 0          |
  | `/catalog/categories/tree`  | media    | 102,826 / 7,349 (2)  | 90,949 / 7,177 (2)   | −11.6% / −2.3% |
  | `/catalog/categories/tree`  | tiles    | 102,900 / 7,352 (2)  | 115,073 / 7,545 (2)  | +11.8% / +2.6% |
  | landing (`sofas`)           | seed     | 55,912 / 8,125 (43)  | 55,912 / 8,125 (43)  | 0 / 0          |
  | landing (`sofas`)           | tiles    | 105,235 / 9,525 (44) | 112,060 / 9,583 (44) | +6.5% / +0.6%  |
  | `/catalog/categories/sofas` | tiles    | 51,947 / 5,421 (11)  | 59,185 / 5,505 (11)  | +13.9% / +1.5% |
  | `/navigation/MAIN`          | tiles    | 62,071 / 6,538 (5)   | 62,071 / 6,539 (5)   | 0 / 0          |

  No statement count moved on any of the fourteen paths in either scenario; the tree is still at 2
  statements with icons set (its ceiling).

- **TESTS**: `storefront-media-contract.test.ts` - a tree node, a category detail and its child
  carry exactly SMALL, MEDIUM and LARGE; a landing child tile gains LARGE; a navigation icon keeps
  THUMB and SMALL; the tree stays at two statements with icons set; the BC-3 surface table expects
  `treeTile` on the tree and detail-child surfaces.

### BC-12 - category counts that include sub-categories

- **WHY**: `productCountCache` counts products linked directly to a category
  (`productRepository.countByCategory`), so a parent showed 0 or too few in the storefront's menu
  and cards while its listing (which includes descendants) had many products - live `sofas` read 0
  against 18 listed (AUDIT A-104).
- **ENDPOINTS**: `GET /catalog/categories/tree` and `GET /catalog/categories/{slug}` (every
  `CategoryNode`), `GET /catalog/categories/{slug}/landing` (`children[]`).
- **RESPONSE CHANGE**: `listingCount: number` beside `productCountCache` (unchanged): the distinct
  products the category's own listing shows with no filter - itself and its live descendants, the
  listing's visibility, publication and out-of-stock rules - so it equals that listing's
  `totalCount` by construction. It is stored in `Category.listingCountCache` (migration 4h) by the
  existing count refresh (`categoryService.recomputeProductCounts`: the seed, the listing
  reconciler, the per-process recount after catalog writes), never computed per request: one
  grouped statement (`listingRepository.countByScope`, the listing's own `where`) for every plain
  category, one summary per rule category (reused when it is the productCountCache filter). The
  reconciler also counts on a quiet pass when any category was never counted, so a deploy shows
  real numbers within a minute (until then `listingCount` falls back to `productCountCache`).
- **Where 02B differed from the code**: 02B asked for the count "in the same refresh as
  `productCountCache`" - that refresh runs only after a catalog write, a schedule boundary or the
  UTC day change, so the quiet-pass trigger above was added for the deploy transition.
- **BACKWARD COMPATIBILITY**: additive (a new field on `CategoryNode` and landing children; the
  shared type and the response schema gain it). A re-pin for both clients.
- **TESTS**: `category-listing-count.test.ts` - a product in two sibling categories counts once for
  the parent; draft, hidden, scheduled and search-only products and a child under an inactive
  parent are left out; `listingCount` equals the listing `totalCount` for four categories; landing
  children agree; the tree stays one cold statement; a category never counted is filled by the
  next quiet reconcile pass. `query-budgets.test.ts` holds every ceiling.

### BC-5 - rate limits that work behind a server-rendered storefront and carrier NAT

- **WHY**: every storefront server render and proxy check reaches the API from 127.0.0.1, so they
  all shared one `RATE_LIMIT_MAX` bucket (the storefront's `x-cw-internal` header was ignored), and
  shoppers behind one carrier NAT shared one cart-write and product-view budget (AUDIT A-058).
- **ENDPOINTS**: every `/api` route (the global limiter); `POST /cart/items` (`cart-write`) and
  `POST /catalog/products/{slug}/view` (`product-view`).
- **RESPONSE CHANGE**: none in shape. New optional `INTERNAL_SSR_TOKEN` (32+ characters when set,
  `[TUNE]` in `.env.example`, refused by the production guard when short or a shipped placeholder).
  `apiRateLimiter` skips a request only when the token is configured, `x-cw-internal` equals it
  (`timingSafeEqual`, equal lengths) AND the TCP peer is loopback (`127.0.0.1`, `::1`, or its
  IPv4-mapped form) - the socket, never `req.ip`, so `X-Forwarded-For` cannot fake it
  (`middleware/rateLimitKeys.isTrustedSsrRequest`). With the token unset nothing changes. The
  named limiters are never skipped. `authRateLimit(bucket, { keyBy: 'principal' })` keys on the
  customer id when signed in, else on a valid signed `cw_cart` session (verified by
  `parseCartCookie`, digested so the id never sits in a key), else on the client IP; only
  `cart-write` and `product-view` use it. Production values and the nginx lines: `infra/README.md`
  ("Rate limits behind nginx and the storefront").
- **BACKWARD COMPATIBILITY**: unchanged until the token is configured on both sides.
- **TESTS**: `rate-limit-bc5.test.ts` - the skip holds only with the token on a loopback socket;
  not from a non-loopback socket; not when `X-Forwarded-For` claims loopback; not with a wrong,
  different-length or unconfigured token; a render with the token passes a limit of one while
  others are counted; with the token unset the limiter counts exactly as before; a named limiter
  is enforced token or not; two guest carts behind one IP get a budget each and each is still
  limited; forged cart cookies share the IP's budget; a customer keys on the customer; the
  production guard accepts an unset or real token and refuses a short or placeholder one.

### A-019 - credential limits an attacker cannot reset per request

- **WHY**: the credential limiters keyed on the raw body before validation (`email ?? identifier ??
phone ?? destination ?? token`, lower-cased only) and the schemas dropped unknown keys, so a decoy
  field, padding or a new IPv6 address inside one /64 bought a fresh allowance on sign-in, OTP
  verification (feeding A-002), reset and order tracking; change-password had no limit and no
  failure count, so a hijacked session could guess the current password freely (AUDIT A-019).
- **ENDPOINTS**: `POST /auth/{register,login,otp/request,otp/verify,refresh,forgot-password,
reset-password,email/verify,change-password}`, `POST /admin/auth/{login,refresh,forgot-password,
reset-password,change-password}`, `POST /orders/track`, `POST /enquiries`; every route for the
  IPv6 /64 rule (the global limiter too).
- **RESPONSE CHANGE**: every credential schema is `.strict()`: an unknown key answers 422
  `VALIDATION_ERROR` (this is the one tightening, A7 of Phase 2). An identifier-keyed limiter runs
  after `validate()` and keys on `canonicalIdentifier` of the one field the route acts on
  (`IDENTIFY.email|contact|identifier|destination|token`): trimmed, an email lower-cased, a phone
  without spaces, brackets, dashes or `+`; digested, never in clear. Sign-in (both realms) and OTP
  verification add a bucket per identifier alone (`identifierOnly`), so ten tries per account per
  window whatever the client. Order tracking and enquiries key on the client only (`keyBy: 'ip'`).
  IPv6 clients are one client per /64 (`clientKey`). Change-password is limited per signed-in
  account (`keyBy: 'principal'`) and a wrong current password counts toward the sign-in lock
  (atomic count, `LOGIN_MAX_ATTEMPTS`, then `LOGIN_LOCK_MINUTES`; a `LoginAttempt` row with reason
  `CHANGE_PASSWORD_BAD_CURRENT` or `CHANGE_PASSWORD_LOCKED_OUT`); the right password clears the
  count. A body that fails validation no longer uses up a credential allowance (the global limiter
  still counts it). Every limiter and every `validate()` carries a marker (`RATE_LIMIT_META`,
  `VALIDATES`) so a test can read how each mounted route is limited. The seven credential routes
  that were still OpenAPI debt are documented now (`docs/openapi-debt.json` 171 → 164).
- **BACKWARD COMPATIBILITY**: both clients send only the schema keys (storefront `forms.ts`, admin
  sign-in and both password forms send `currentPassword` and `newPassword` only) and already word
  429 and `ACCOUNT_LOCKED`. The lock rules themselves are A-020's (Phase 5).
- **TESTS**: `rate-limit-credentials.test.ts` - each of the 16 limited routes has exactly one
  limiter of the expected bucket and mode; every identifier-keyed limiter on every mounted route
  sits after body validation; one key for every spelling of an email and of a phone number; a decoy
  beside the field changes nothing; no identifier in clear; one IPv6 /64 is one client; a decoy
  field is a 422 on nine credential routes; the 11th OTP verification for one destination from 11
  clients in three spellings is a 429 while another destination passes; the 11th sign-in to one
  account from 11 IPv6 clients is a 429; five wrong current passwords lock the account in both
  realms (the right one then answers 401 `ACCOUNT_LOCKED`, and so does sign-in) with five recorded
  attempts; two wrong then the right one clears the count.

### BC-8 - one cached page for every device

- **WHY**: the storefront's page cache keeps a desktop and a mobile copy of every CMS page because
  the API drops the other device's blocks; asking for all of them once, each marked with the devices
  that show it, lets one copy serve both and the browser hide blocks with CSS (storefront 02B,
  optional; AUDIT A-104).
- **ENDPOINTS**: `GET /content/home`, `GET /content/pages/{slug}`, `GET /content/announcement`.
- **RESPONSE CHANGE**: additive. `contentPageQuerySchema.device` accepts `ALL` (new
  `CONTENT_DEVICES` in `shared/src/enums.ts`; `DEVICE_KINDS` is unchanged, so banners and the
  admin preview are too). With `device=ALL` the renderer keeps every block whatever its
  `deviceVisibility`, and the HERO_SLIDER gets every live HOME_HERO banner (its banner DTOs already
  carry `deviceVisibility`). Every rendered block now carries `deviceVisibility` (`ALL`,
  `DESKTOP_ONLY` or `MOBILE_ONLY`), whatever the device asked for. An explicit device - `ALL`
  included - never says `Vary: User-Agent`, so `device=ALL` is one ETag for every device. The
  page cache keys on the device as before (`ALL` is a third key; invalidation is by prefix).
  `GET /content/announcement` validates `?device=DESKTOP|MOBILE` (`contentAnnouncementQuerySchema`,
  deliberately not strict: the route never validated its query, so other parameters are still
  ignored); explicit, it picks that device's bar and drops `Vary: User-Agent`; `ALL` is a 422 there
  (one bar per answer).
- **BACKWARD COMPATIBILITY**: without `device` nothing changes (the device is read from the
  User-Agent, the other device's blocks are dropped); the new block field is additive.
- **TESTS**: `cms-hydration.test.ts` - `device=ALL` renders exactly the union of the desktop and
  mobile blocks, a mobile-only and a desktop-only block each with its visibility, while each device
  still drops the other's; the hero carries a mobile-only banner under `ALL` and not on desktop;
  home and a page over HTTP with every block's visibility, `device=TABLET` 422; the announcement
  picks the bar of the device asked for whatever the User-Agent, unchanged without it, ignores other
  keys, refuses `ALL`. `http-cache-headers.test.ts` - `device=ALL` and the announcement's explicit
  device do not vary on User-Agent, and `device=ALL` has one ETag for an iPhone and a desktop.

### BC-9 + A-039 - an order says whether it can be cancelled, and a cancel gives its units back

- **WHY**: the storefront's cancel page (12B) needs to know before it offers the button whether the
  cancel endpoint would accept the order, from the same rule, not a copied status list (02B BC-9);
  and once shoppers can cancel, a cancelled confirmed order must not keep its units off sale: its
  holds became a sale at confirmation, so releasing holds gave nothing back (AUDIT A-039, moved from
  Phase 5 for this reason).
- **ENDPOINTS**: every `OrderDto` (`GET /me/orders/{orderNumber}`, `POST …/cancel`, the admin order
  reads and status change); `POST /me/orders/{orderNumber}/cancel`, `POST /admin/orders/{id}/cancel`.
- **RESPONSE CHANGE**: `OrderDto.cancellable: boolean` and `OrderDto.cancelBlockedReason`
  (`CANCEL_BLOCKED_REASONS`: NOT_PLACED, PAYMENT_FAILED, DISPATCHED, DELIVERED, REFUNDED, CANCELLED,
  EXPIRED; null when cancellable), both from `modules/orders/cancelRule.cancelDecision`, the one
  function the cancel endpoint also enforces. **Deviation from 02B:** 02B named the reason
  `cancelReason`, which already exists (why an order WAS cancelled) and keeps that meaning. The rule
  is the old status list (PENDING_PAYMENT, CONFIRMED, PROCESSING) plus nothing handed to a courier:
  an order's status can lag its parcels (CONFIRMED and PROCESSING cannot jump to SHIPPED), so
  `fulfillmentStatus` PARTIALLY_FULFILLED or FULFILLED blocks it as DISPATCHED, and the cancel's
  compare-and-set re-checks that. The refusal is still 409 `ORDER_NOT_CANCELLABLE`, now with
  `details.reason` (the same code) beside `status` and `cancellable` (the statuses). A cancel of a
  confirmed order puts its sold units back inside the status change's own transaction
  (`TransitionContext.within`): per CONSUMED hold, in variant id order under the variant's row
  lock, CONSUMED → RETURNED (new `RESERVATION_STATUSES` value) by a predicated update, `stockQty` up
  and one CANCELLATION ledger row naming the order and the actor (`inventoryService.returnSold`);
  the storefront caches drop after the commit. Only the cancel that wins the compare-and-set moves
  anything, so cancels racing return the units once. Paid orders still get their REQUESTED refund
  exactly as before; the customer's and the admin's cancel are the same call.
- **BACKWARD COMPATIBILITY**: additive fields and an additive status value; the refusal keeps its
  code. A confirmed order whose units already left with a courier while its status lagged is now
  refused (it used to be cancelled and refunded with the goods on the road).
- **NOT HERE**: A-030 (the admin status endpoint can still set CANCELLED without returning or
  refunding anything) stays in Phase 5; the unpushed `work/phase1-2` branch's A-039 commit
  (`db3b51f`, the return after the status change with a repair sweep) is superseded by this one.
- **TESTS**: `orders-api.test.ts` (cancellation) - a paid order cancelled by its customer: flag
  true before, false/CANCELLED after, stock 4 → 5, one CANCELLATION row (+1, actor the customer),
  the hold RETURNED, the full refund REQUESTED, a second cancel 409 with nothing moved; a COD order
  cancelled by an admin: stock back, one row, the ledger check passes; four cancels racing on a
  two-unit order: stock back once (+2), one row, one refund; eleven blocked status/fulfilment pairs
  report `cancellable: false` with the reason both cancel endpoints answer in their 409, and the
  three cancellable statuses report true.

### A-153 - a malformed path is nothing there, not an error

- **WHY**: `GET /catalog/resolve` validated `path` against the slug grammar and answered 422 to
  anything else (`/sofá`, a scanner's URL), and the storefront treats every answer but a 404 from
  it as an outage: a mistyped URL showed the retry page and cost two API calls (AUDIT A-153).
- **ENDPOINTS**: `GET /catalog/resolve`.
- **RESPONSE CHANGE**: any `path` is accepted (`resolvePathSchema.path` is now any string; it is
  still required). A path outside the grammar - letters, digits, `-`, `_`, `/`
  (`RESOLVABLE_PATH_PATTERN`), at most 300 characters (`RESOLVABLE_PATH_MAX_LENGTH`) - answers 200
  `{ type: NOT_FOUND, entity: null, redirectTo: null, statusCode: 404 }` without touching the
  database. Valid paths resolve exactly as before.
- **BACKWARD COMPATIBILITY**: a loosening: what was a 422 is the NOT_FOUND both clients already
  handle. A request with no `path` is still 422.
- **TESTS**: `storefront-api.test.ts` - an injection string, `/sofá`, a 301-character path, a path
  with spaces and an empty path each answer 200 NOT_FOUND with no statement run; no `path` is 422.

### A-147 - public settings say what they mean, once

- **WHY**: the fulfilment seed stored its settings as `INT` and `STRING`, names `setting.service`
  does not decode, so `fulfilment.return_window_days` reached clients as the string `"7"`; and two
  public free-shipping figures disagreed - `site.free_shipping_threshold` (₹9,999, read by nothing)
  and `pricing.free_shipping_threshold_paise` (₹50,000, what the engine applies) (AUDIT A-147).
- **ENDPOINTS**: `GET /settings/public`.
- **RESPONSE CHANGE**: `fulfilment.return_window_days` is the number `7`; `site.free_shipping_threshold`
  is gone (retired, not hidden). Data only: migration `20261206100000_public_settings_contract`
  (DB_MIGRATION_PLAN §4i) renames the stored types to `number`/`boolean`/`string`/`json` and
  deletes the retired key on existing installs - the seed is create-only (A-008) - and the seeds
  now write the canonical names and no longer create the key. The README's example is corrected.
- **BACKWARD COMPATIBILITY**: the storefront reads the return window as a number and the engine's
  threshold already; nothing reads the retired key (its test fixture lists it only to prove it is
  ignored), and the admin never shows it.
- **TESTS**: `api.test.ts` - the return window is the number 7, the retired key is absent, the
  engine's threshold is a number. `settings-contract-migration.test.ts` - on a database seeded the
  old way the migration stores every type under a decoded name, deletes the retired key, leaves the
  rest alone and changes nothing the second time.

### A-059 - a collection's order survives membership edits

- **WHY**: the admin built a MANUAL collection's product list from the product list (sorted by name)
  and PUT that whole list back on every add or remove, and the PUT deleted every member and
  renumbered from the array, so each edit silently re-sorted the storefront collection
  alphabetically and the merchandiser's order was lost (AUDIT A-059).
- **ENDPOINTS**: new `GET /admin/catalog/collections/{id}/products`; `PUT
/admin/catalog/collections/{id}/products` (changed); `POST …/products/reorder` (documented).
- **RESPONSE CHANGE**: the GET answers the members in the collection's own order (position, then
  id), paginated, as `AdminCollectionProductDto` (`productId`, `sku`, `name`, `slug`, `status`,
  `visibility`, `publication`, `position`), MANUAL and AUTOMATIC alike (`catalog.collection.read`).
  The PUT now says who is in, never the order: a retained product keeps its position, a new one is
  appended after the last retained one in the order given, an absent one leaves; it runs under the
  collection's row lock, and a product listed twice is 422 (it was a database error). The reorder
  endpoint is how the order changes. OpenAPI debt 164 → 162.
- **BACKWARD COMPATIBILITY**: additive endpoint; the PUT keeps its body and answer. An admin that
  still sends its whole list on every edit now keeps the order instead of destroying it; one that
  meant to reorder by PUT must use the reorder endpoint.
- **TESTS**: `catalog-hardening.test.ts` - order C, A, B; a PUT of A, B, C, D leaves the storefront
  collection and the GET at C, A, B, D (it was A, B, C, D); the GET pages with `total` and
  `hasNext`; removing A keeps C, B, D in place; a repeated id is 422 and changes nothing.

### A-155 - every public route is documented, and the debt count is exact

- **WHY**: the OpenAPI ratchet asserted `count <= 176` while the debt was 172, so new debt could hide
  in the slack and documenting a route never had to lower the recorded count; and 23 routes the
  storefront calls (cart, wishlists, addresses, recently viewed, sign-out, email verification) had
  no OpenAPI entry, so their contract was the code (AUDIT A-155 counted 19 at audit time).
- **ENDPOINTS**: none added or changed. Documented: `DELETE /cart`, `DELETE /cart/coupon`,
  `POST /cart/reorder`, `POST /cart/items/{lineId}/save-for-later|move-to-cart|move-to-wishlist`,
  `POST /wishlists`, `PATCH|DELETE /wishlists/{id}`, `POST /wishlists/{id}/items`,
  `PATCH|DELETE /wishlists/{id}/items/{itemId}`, `POST /wishlists/{id}/items/{itemId}/move-to-cart`,
  `POST|DELETE /wishlists/{id}/share`, `DELETE /me/recently-viewed`, `POST /me/addresses`,
  `GET|PATCH|DELETE /me/addresses/{id}`, `POST /me/addresses/{id}/default`, `POST /auth/logout`,
  `POST /auth/email/send-verification`, with their `If-Match`/`version` conflicts (409
  `CART_CONFLICT`, 409 `STALE_RESOURCE`) and their real error codes (a full address book is 422
  `ADDRESS_LIMIT_REACHED`; deleting the default list is 422 `WISHLIST_DEFAULT`).
- **RATCHET**: `api.test.ts` pins `openapiDebt.count` to exactly `DEBT_CEILING` (139), so
  documenting a route lowers both in the same change, and asserts that nothing outside
  `/api/v1/admin` is in the debt except `GET /openapi.json` and `GET /media-signed/*` (neither is
  an API call). Every route Phase 2 adds or changes is documented. OpenAPI debt 162 → 139: 137
  admin routes remain for the Phase 8 burn-down.
- **BACKWARD COMPATIBILITY**: documentation only.
- **TESTS**: `api.test.ts` - the documented-path list (252 paths), the exact count, and the
  public-route guard; all three fail on the previous commit. `docs/api/08-cart.http` and
  `03-auth.http` gained an example for each of the 13 routes that had none.

### A-157 - one register of cross-repo asks, and a living handoff per client

- **WHY**: the asks lived in several places with colliding ids ("BC-11" named both the tile
  renditions and the CMS DTO export; BC-26 to BC-29 existed only in a storefront prompt), the
  audit kept a copy of its own, and neither client had one place listing what changed since its
  pin (AUDIT A-157).
- **REGISTER**: `docs/BC_REGISTER.md` - BC-1 to BC-39, AG-1 and AG-2, each with its ask, owner
  repo, status (`DONE`, `OPEN`, `DECISION`), closing commit and phase. BC-39 is the CMS DTO export
  (the storefront's D13 called it "BC-11"). AUDIT Appendix F points to it and keeps no table of its
  own. The commit that closes an ask sets its row to `DONE` in the same change.
- **HANDOFFS**: `docs/handoff/STOREFRONT.md` and `docs/handoff/ADMIN.md` - the pins (pushed
  `41c3394` and `e37609f`; both clients' unpushed `main` re-pinned `dcd74fa`), the re-pin steps,
  every contract change since the pin in the client's own words, the production configuration,
  and for the admin the exact fix for `e2e-real/backend-alignment.spec.ts:69` (its local `befafb0`
  makes it). The change tables are generated: `npm run docs:handoff` (`scripts/handoff.ts`) copies
  every CONTRACT_CHANGES row newer than the handoff's `pinned-through` marker and splits its client
  action by the `Storefront:`, `Admin:` and `Owner:` labels, so every new row addresses the clients
  with those labels (stated at the top of CONTRACT_CHANGES).
- **BACKWARD COMPATIBILITY**: documentation only.
- **TESTS**: `contract-registers.test.ts` - the register's ids are exactly BC-1 to BC-39, AG-1,
  AG-2 in order, each row has six cells, a known status and a closing commit exactly when `DONE`;
  Appendix F points to the register and holds no BC table; each handoff's table equals the rows
  generated from CONTRACT_CHANGES; the label split keeps every word. Five of the six fail on
  `585c22d`.

### BC-19 to BC-25 - regression tests, each proven by breaking its fix

- **WHY**: the audit promised regression tests for the seven storefront asks closed before Phase 0
  (`d75b0f7`, `2c9ff81`, `fc67b3e`, `b358026`, `bf82c0b`), and Phase 2 changed code next to them
  (device=ALL rendering, the resolver's path rule, If-Match documented on every cart write).
- **FINDING**: each fix commit already shipped a behaviour test, so each was checked the hard way:
  break the fix on today's code and the test must go red. Reverting `d75b0f7` fails the BC-19
  resolver tests and the BC-20 selection test; `2c9ff81` the THUMB suggestion test; `b358026` both
  republish tests. BC-22's logic is `prisma/seed/backfill-category-attributes.ts` (a backfill that
  never creates links fails its test). BC-24: ignoring `If-Match` fails 11 tests, freezing the
  version on item changes fails 8. BC-25: a `droppedCoupon` that is never named fails its test.
  Nothing was red on today's code, so no fix was needed.
- **ADDED**: BC-24 had If-Match tests for two writes only: `cart-api.test.ts` now sends a stale
  `If-Match` to every cart write the storefront may send it with (quantity, remove, save for later,
  move to cart, move to wishlist, reorder, empty, pincode, apply and remove coupon): 409
  `CART_CONFLICT` with `details.currentVersion` and the cart unchanged, then the current version
  succeeds and moves it. Dropping `assertFresh` from `reorder` alone is caught only by this test.
  BC-20's selection test runs for the default, `MOBILE` and `ALL` answers.
- **REGISTER**: `docs/BC_REGISTER.md` names the test that guards each of BC-19 to BC-25.
- **BACKWARD COMPATIBILITY**: tests only.

### Part D - the admin's backend gaps and this phase's findings, recorded (not fixed)

- **RECORDED** in `docs/AUDIT.md` with evidence, impact, fix and test: A-170 (navigation,
  product-relation and tier-price writes carry no version), A-171 (`GET /admin/pricing/settings`
  omits `shippingTaxClassCode`), A-172 (cart clean-up has no dry run), A-175 (three permission codes
  guard nothing) - Phase 8; A-173 (enquiry quote, history and order link) and A-174 (staff cannot
  create an order) - waiting for a product decision; A-177 (every rendition stored twice, source
  format and WebP) - Phase 6, found by the Phase 2 system design (A-176 was recorded and closed
  in `8ad5b33`).
- **LINKED**: the admin's C5 to A-128, C7 to A-152 and C10 to A-066 (an "Admin." line in each).
  `docs/handoff/ADMIN.md` maps every risk in the admin's register to its backend id.
- **AUDIT**: 177 findings (116 P2); the phase plan and index carry the new ids; §8 has the Phase 2
  closure table (Part C adds its rows).

### The Phase 2 coverage gate - every touched file at 85 % of lines or more

- **WHY**: the gate asks for at least 85 % of lines in every source file a phase touches (A-159).
  The first full run with coverage found nine below it, all code no test reached over HTTP:
  `cms.controller` 37 %, `content.controller` 45 %, `collection.repository` 51 %,
  `adminUser.repository` 65 %, `env` 72 %, `catalogAdmin.controller` 73 %, `banner.service` 74 %,
  `cmsCache.service` 77 %, `seo.service` 77 %.
- **TESTS** (`e191d58`): `admin-content-walk.test.ts` (a CMS page's whole life, banners with their
  beacons and stats, announcements, testimonials, stores, the navigation editor, the sitemap
  rebuild, the SEO preview of every entity type), `admin-catalog-walk.test.ts` (attribute groups,
  attributes and values, category links, brands, tax classes, variants, inventory bulk adjust,
  price adjustments, import templates and jobs, the admin user directory), `env-validation.test.ts`
  (the boot-time refusal of a driver without its keys, `TRUST_PROXY=true`, and production with
  development secrets).
- **DEAD CODE**: what stayed uncovered in `collection.repository`, `cmsCache.service` and
  `adminUser.repository` had no caller at all, so it was removed rather than tested (A-139, part).
- **RESULT**: all 43 touched source files are at 86 % or more; lines 89.06 % overall (85.57 %
  before).

### BC-30 - a checkout session names the order it placed

- **WHY**: a session that made its order carried `orderId` but not the number, so the storefront's
  confirmation had to trust the number in its own address and a guest's confirmation could not
  check that the number belongs to this session.
- **ENDPOINTS**: `GET /checkout/{sessionId}` and every `CheckoutSessionDto` (init, PATCH).
- **RESPONSE CHANGE**: `orderNumber: string | null` beside `orderId`. Stored on the session in the
  same conditional update that links the order (`linkOrder`), so a read costs no extra statement;
  migration `20261206110000_checkout_session_order_number` adds the column and backfills linked
  sessions (DB_MIGRATION_PLAN §4j).
- **BACKWARD COMPATIBILITY**: additive.
- **TESTS**: `checkout-session.test.ts` - null before place, the placed number after it, and the
  migration's backfill restores a session linked before the column existed (fails on `073dffb`:
  the field is absent).

### BC-36 - the shopper's note is part of the checkout session

- **WHY**: `CheckoutSessionDto` had no note, so the storefront could neither show nor prefill it
  after "Change", and `POST /checkout/{id}/place` accepted a `customerNote` and ignored it while
  the order copied the session's.
- **ENDPOINTS**: init, `PATCH /checkout/{sessionId}`, `POST /checkout/{sessionId}/place`, and every
  `CheckoutSessionDto`.
- **RESPONSE CHANGE**: `customerNote: string | null` on the session. Place stores a note it is sent
  (an empty one clears it) before the order is created, so the order copies the last note given;
  one extra statement only when place carries a different note.
- **BACKWARD COMPATIBILITY**: additive; a client that sent a note with place now has it kept.
- **TESTS**: `checkout-session.test.ts` - the init note, the PATCHed note, and the note sent with
  place on the order and the session (fails on `bc5b092`: no field, and the order kept the
  PATCHed note).

### BC-37 - a payment method says why it is not offered, as a code

- **WHY**: `codAvailable` folded the pincode's COD flag and the store-wide switch together, and a
  method's reason was English text, so the storefront could not tell "not at this address" from
  "switched off" without parsing words; it said both as the address case (D59).
- **ENDPOINTS**: every `CheckoutSessionDto` (init, GET, PATCH).
- **RESPONSE CHANGE**: `methods[].unavailableCode` - `DISABLED` (COD switched off), `PINCODE` (not
  offered at the delivery pincode), `LIMIT` (above `COD_MAX_ORDER_PAISE`), `ONLINE_UNAVAILABLE`
  (online payment off); null when available. The values are `CHECKOUT_UNAVAILABLE_CODES` in
  `shared/src/enums.ts` (D2). Reasons and `codAvailable` are unchanged.
- **BACKWARD COMPATIBILITY**: additive.
- **TESTS**: `checkout-session.test.ts` (null when available, `LIMIT` for four storage benches,
  `PINCODE` at 751001) and `checkout-method-codes.test.ts` (`DISABLED` and `ONLINE_UNAVAILABLE`
  with the two switches off for that file); three fail on `795eb82`.

### BC-31 - a guest checkout must be reachable (the tightening of Phase 2)

- **WHY**: init accepted a guest with no email and no phone, so a guest order could exist that
  nobody could track or reach (AUDIT A-026; the storefront requires both, but the API is the only
  real gate).
- **ENDPOINT**: `POST /checkout/init` without a customer session.
- **RESPONSE CHANGE**: neither `contact.email` nor `contact.phone` is 422 `CONTACT_REQUIRED`
  (`details.field: "contact.email"`), checked after the addresses resolve (so a guest who names a
  saved address still hears 401 `AUTH_REQUIRED` first) and before anything is written. A phone
  must be an Indian mobile, which the contact rule already enforced (422 `VALIDATION_ERROR`).
- **BACKWARD COMPATIBILITY**: a tightening, logged as such: a guest client that sent no contact
  now gets a 422. A signed-in customer's init is unchanged. The rest of A-026 (verifying a guest's
  contact, caps for guest COD) stays in Phase 3.
- **TESTS**: `checkout-session.test.ts` - no contact and an empty contact are 422 and open nothing;
  a landline is `VALIDATION_ERROR`; an email alone or a mobile alone opens the checkout (fails on
  `7cc19f1`: 201). Every test file that opens a checkout passes unchanged (265 tests).

### BC-33 - the delivery address decides, at init and at PATCH

- **WHY**: `PATCH /checkout/{id}` accepted a delivery address the shop does not serve (the refusal
  came only at place), so the storefront re-ran init from the details for every change; and init
  validated the cart against the cart's own older pincode before it looked at the address, so a
  pincode typed into the cart's delivery check blocked checkout to a good address (D58).
- **ENDPOINTS**: `PATCH /checkout/{sessionId}`, `POST /checkout/init`.
- **RESPONSE CHANGE**: PATCH with a new shipping pincode the shop does not deliver to is 422
  `NOT_SERVICEABLE` (`details.pincode`) before anything is written. Init resolves the addresses
  first, refuses an unserviceable one, sets the cart's pincode to the shipping pincode and only
  then validates the cart; the one check lives in `checkoutService.assertServiceable`. The init
  statement count is unchanged (the same steps in a new order; `query-budgets.test.ts`).
- **BACKWARD COMPATIBILITY**: PATCH refuses what place refused anyway; init accepts carts it
  wrongly refused.
- **TESTS**: `checkout-session.test.ts` - a cart holding an undelivered pincode opens a ready
  checkout to Mumbai and the cart's pincode follows; PATCH to the undelivered pincode is 422 and
  the session and cart keep Mumbai. Both fail on `0f61136`.

### BC-32 - the public AWB page has a limiter of its own

- **WHY**: `GET /track/shipments/{awb}` had no named limiter, so tracking numbers could be
  enumerated at the global rate; the storefront would build no public AWB page until it had one.
- **ENDPOINT**: `GET /track/shipments/{awb}` (public).
- **RESPONSE CHANGE**: `authRateLimit('shipment-track', { keyBy: 'ip' })` in front of validation,
  as on `/orders/track`, so every lookup counts, malformed or not: 429 `RATE_LIMITED` with
  draft-7 headers past `AUTH_RATE_LIMIT_MAX` per window, per client (IPv6 by /64). Key cardinality
  is bounded by clients; the Redis store holds it in production.
- **BACKWARD COMPATIBILITY**: unchanged below the limit.
- **TESTS**: `rate-limit-credentials.test.ts` - the route's chain carries the `shipment-track`
  limiter keyed on the client (fails on `8e8f0db`), and the limiter stops the 11th lookup from
  one client with draft-7 headers while another client is answered.

### BC-34 - the customer shipments and documents types follow the responses

- **WHY**: `ShipmentTrackingDto` declared `events` while `GET /me/orders/{n}/shipments` has always
  answered `timeline`, and `OrderDocumentDto` declared a `downloadUrl`, `mimeType`, `orderId` and
  `shipmentId` no route sends; the storefront kept hand-written boundary types (D62) instead.
- **ENDPOINT**: `GET /me/orders/{orderNumber}/shipments`, `GET /me/orders/{orderNumber}/documents`
  (the admin document routes share the document DTO).
- **RESPONSE CHANGE**: none. The types were corrected to the responses, and the producers
  (`shipmentService.toCustomerDto`, the document controller's `toDto`) now return the shared types,
  so a drift is a compile error. OpenAPI registers `ShipmentTracking` and an exact `OrderDocument`.
- **BACKWARD COMPATIBILITY**: no response changed; the removed type fields were never sent.
- **TESTS**: `fulfilment-api.test.ts` and `documents.test.ts` pin the response keys, the shared type
  (`satisfies Record<keyof T, true>`) and the `/openapi.json` schema to the same set. With the old
  shared types the tests and the producers do not compile (8 `tsc` errors).

### BC-35 + BC-38 - the assisted-order enquiry form and a typical delivery estimate

- **WHY**: the checkout's assisted-order panel had no way to name the bulk-order enquiry form, and
  the product page and the cart could give no delivery estimate before a pincode (UX_AUDIT_12
  finding 25). Both are values an admin sets (R8), not code.
- **ENDPOINT**: `PUT`/`GET /admin/content/settings` (`system.setting.update`, CSRF, audited), read
  through `GET /settings/public`; `POST /enquiries` accepts the assisted form's key.
- **RESPONSE CHANGE**: `checkout.assisted_enquiry_form` (a lead form key) and
  `shipping.typical_eta_days` (`{min, max}` whole days, 1-365, min <= max) are optional settings:
  absent until set, and `null` removes the row so they are absent again (other content keys keep
  storing `""`). Their shapes are checked per key in `contentSettingsSchema` (only the estimate takes
  an object). The assisted form counts as a live surface for `POST /enquiries` through the cached
  `settingService.getValue`, so a warm submit adds no query.
- **BACKWARD COMPATIBILITY**: additive; no key changes for anyone who never sets them, and
  `/settings/public` keeps no HTTP caching and its 60 s server cache, invalidated by every write.
- **TESTS**: `cms-seo-navigation.test.ts` - absent, set (public and admin read-back), absent again
  on `null` with the row gone and every other key unchanged; eight wrong shapes are 422 and write
  nothing; the named form is accepted by `POST /enquiries` only while set. The set cases fail on
  `29227b1`.

### BC-26 - the cart-merge report in the sign-in answer

- **WHY**: sign-in merged the guest cart and threw the report away, so the storefront signed in
  without its guest cookie and merged again to tell the shopper what happened: two calls, and a
  window in which the guest cart was neither merged nor shown.
- **ENDPOINT**: `POST /auth/login`, `POST /auth/register`, `POST /auth/otp/verify`.
- **RESPONSE CHANGE**: `mergeReport: CartMergeReportDto | null` beside `customer` and `tokens`, typed
  as the new shared `CustomerSignInResponse`; the controller builds all three answers through one
  helper that `satisfies` it. Null when no guest cart cookie was sent, or when the best-effort merge
  failed (the cookie is then kept, as before). OpenAPI registers `CustomerSignIn` and
  `CartMergeReport` (now also `POST /cart/merge`'s answer).
- **BACKWARD COMPATIBILITY**: additive; the refresh answer and every other field are unchanged.
- **TESTS**: `auth-account.test.ts` - register, login and OTP verify each answer a report with the
  shared type's exact keys and clear the cookie; a sign-in without the cookie answers `null`; a
  failed merge answers `null` and keeps the cookie; `/openapi.json` documents both schemas. Both
  fail on `2fb2c74`.

### BC-27 - customer sessions: list them, end one, end the others

- **WHY**: a customer could not see where they were signed in, nor sign out a lost phone without
  changing the password.
- **ENDPOINT**: `GET /auth/sessions`, `DELETE /auth/sessions/{id}`, `POST /auth/sessions/revoke-others`
  (customer auth; CSRF on the writes; audited SESSION_REVOKED).
- **RESPONSE CHANGE**: new routes. The list is the shared `SessionDto`, paginated (R5), and reads a
  session the way rotation stores it: rotation marks a token used, never revoked, so a family's
  oldest token on record is the sign-in (`createdAt`) and its newest the latest renewal
  (`lastUsedAt`, null until one). Revoke-others counts distinct live sessions, not token rows.
  Ending this device's own session also clears its cookies. The admin list still shows the latest
  renewal as `createdAt` and no `lastUsedAt`, and its logout-all counts token rows: recorded as
  AUDIT A-178 (Phase 7), not fixed here.
- **BACKWARD COMPATIBILITY**: new routes; `SessionDto` is unchanged (its docs now say what each
  field means). An ended session cannot renew, but its access token stays valid until it expires
  (15 minutes by default): A-061, Phase 7, stated in the DTO and the OpenAPI descriptions.
- **NO LOAD**: one indexed read per list (`RefreshToken (principalType, principalId)`), selecting
  seven columns; the rows are one customer's own tokens.
- **TESTS**: `auth-account.test.ts` - two sign-ins list two sessions with the shared type's keys,
  one `isCurrent`, `meta` and `limit=1` paging, sorting both ways; a renewal moves `lastUsedAt` and
  not `createdAt`; revoke-others answers `sessionsRevoked: 2` with a renewed session among them,
  their refreshes are 401 `TOKEN_INVALID`, this one still renews, and one audit row; ending one
  session, a stranger's (404), without CSRF (403) and this device's own (cookies cleared). All
  three fail on `1270f13` (the routes do not exist).

### BC-28 - a development outbox for the log mail and OTP drivers

- **WHY**: with mail and one-time codes on `log` locally, an end-to-end test could read a reset token
  or a code only from the database or the API's logs, so reset and code sign-in were proved on the
  storefront's fake API only.
- **ENDPOINT**: `GET /dev/outbox?to=&page=&limit=` (development and test only, no auth).
- **RESPONSE CHANGE**: new route and env key `DEV_OUTBOX_ENABLED` (default false, in `.env.example`
  and `env.ts`). The log drivers record each message in a bounded in-memory list (the last 200)
  only while the outbox is on; a token-bearing mail (customer reset and confirmation, admin reset
  and invite) passes its token as `MailMessage.devToken`, as `OtpMessage.code` already did, so the
  outbox never parses mail text. `Cache-Control: no-store`.
- **SECURITY**: three locks. The route is mounted and documented only when `NODE_ENV` is not
  production and the flag is true (`resolveDevOutbox`); production refuses to start with the flag
  on (`env.ts`); `npm run check:production` (and the boot check in `productionSecrets.ts`) names it.
- **BACKWARD COMPATIBILITY**: additive; off by default, so nothing changes for anyone who does not
  switch it on.
- **TESTS**: `dev-outbox.test.ts` (flag on for that file) - a forgot-password mail's token, found by
  an upper-cased, padded address, resets the password; a code is found by the number with `+91` and
  spaces, newest first, paged, `limit` over 100 is 422; production never resolves it on and
  check:production names it. `api.test.ts` - off by default: 404 and nothing recorded.
  `env-validation.test.ts` - production refuses the flag. All fail on `ffd202b`.

### BC-29 - close my account

- **LEAD DECISION (2026-12-06).** Erasure under India's Digital Personal Data Protection Act 2023
  meets GST record retention (CGST Act s.36: at least 72 months after the annual return's due
  date). A customer who closes their account is **anonymised, never hard-deleted**, and orders are
  **never** hard-deleted: their personal data goes; orders, order addresses and tax documents stay
  as statutory records, which the DPDP Act allows where a law requires retention (s.8(7)). See
  `docs/SYSTEM_DESIGN.md` §9. Since A-179 (lead decision D8, Phases 4–5 D6) the closure also anonymises the customer's closed
  enquiries in its transaction (an open one loses the person as it closes) and deletes their
  search history; an enquiry is anonymised `RETENTION_ENQUIRY_MONTHS` (24) after its last change
  once closed (the `retention-purge` job); the logs leave by A-114's purge. Audit rows keep what
  they recorded before the closure (statutory; A-231).
- **WHY**: shoppers could not close their own account, and every end-to-end run left an account
  behind.
- **ENDPOINT**: `POST /auth/me/close` (customer auth, CSRF, limited per account as a credential
  path).
- **RESPONSE CHANGE**: new route; `CLOSED` customer status and `ACCOUNT_CLOSE` OTP purpose (shared,
  additive). The typed confirmation is `CLOSE MY ACCOUNT` (any case). Re-authentication: the
  password (a wrong one counts toward the lock, as change-password does) or a fresh `ACCOUNT_CLOSE`
  code to the account's own email or phone; such a code never signs in. One transaction
  (`customerRepository.closeAccount`): refresh tokens revoked, reset tokens and codes deleted, the
  row anonymised (email, phone, name, password, referral code, notes; `deletedAt` set, so every
  token of the account is refused at once), addresses, wishlists and recently viewed deleted, carts
  and their checkout sessions unlinked and stripped of contact details, and the audit row (no
  contact details in it) written inside the same transaction. Every statement finds its rows
  through an index (checkout sessions through their carts), so it locks nothing a live checkout
  needs.
- **BACKWARD COMPATIBILITY**: additive; clients that list statuses or OTP purposes see one new
  value each.
- **TESTS**: `auth-account.test.ts` - with a password: refused anonymously (401), without CSRF
  (403), without the typed words (422) and with a wrong password (401); then the person is gone,
  every session ends, the old sign-in fails, the order and its addresses are byte-for-byte as
  before, one audit row without the email, and the email registers anew. A failed audit insert
  rolls everything back. With a code: an account without a password cannot use one, the code never
  signs in, another number is refused, and the number signs up anew afterwards. All fail on
  `41903e2` (the route does not exist).

### AG-1 - customers in the admin (the backend half)

- **WHY**: staff could not find, block or unblock a customer, so a block could only be made in the
  database.
- **ENDPOINT**: `GET /admin/customers`, `GET /admin/customers/{id}` (`order.customer.read`),
  `POST /admin/customers/{id}/status` (`order.customer.block`, CSRF, audited, version-checked).
- **RESPONSE CHANGE**: new routes, `AdminCustomerSummaryDto` and `AdminCustomerDto`, and migration
  `20261206120000_customer_admin_directory` (`Customer.version`, `statusReason`,
  `statusChangedAt`; indexes on `name` and `createdAt`; DB_MIGRATION_PLAN §4k). Search is a prefix
  match on an index for every shape: an @ means the email's unique index, digits the phone's (with
  and without 91, as phones are stored as typed), anything else the name or email (an index merge).
  Newest first walks `Customer_createdAt_idx` backwards because the tiebreak runs in the same
  direction (`id DESC`) - the shared `orderBy` helper's `id ASC` would force a filesort. Blocking
  and its consequence are one transaction: the versioned update, then every refresh token revoked;
  the auth guard already refuses a BLOCKED account on every call, so the block is immediate. A
  CLOSED account cannot be changed (409 `CUSTOMER_CLOSED`). The detail leaves order counts out (no
  per-request aggregates): the orders list already filters by `customerId`.
- **BACKWARD COMPATIBILITY**: additive; `order.customer.block` now guards an endpoint (part of
  A-175's list).
- **NO LOAD**: one indexed range or a 20-row index walk per page, plus one count on the same index;
  the EXPLAIN at shop size is in DB_MIGRATION_PLAN §4k and pinned by the test.
- **TESTS**: `admin-customers.test.ts` - name, email (whole and partial, any case) and phone (with
  `+91` and spaces, and without the country code) searches with the shared type's keys, paging,
  filters, sorting, 422 for an unindexed sort, 401 and 403; EXPLAIN over 3,000 customers after
  `ANALYZE TABLE` offers the index for every shape and walks `Customer_createdAt_idx` backwards;
  block without CSRF (403), without the permission (403), without a reason (422) and with a stale
  version (409), then the block ends the customer's sessions at once (401 `ACCOUNT_DISABLED`,
  every refresh token revoked, sign-in refused) with one CRITICAL audit row, and unblocking lets
  them sign in; a closed account is 409 `CUSTOMER_CLOSED`. The three API tests fail on `657f09d`
  (the routes do not exist).

### Phase 2 Part C - closed

- **CLOSED**: BC-26 to BC-38 and AG-1's API, one commit each (`bc5b092` to `fc5f5e2`), each with
  a test that failed without it; AUDIT §8 has the Part C rows. BC-31 is the phase's only
  tightening (a guest checkout needs an email or a mobile number).
- **FOUND**: A-178 (the admin's session list and logout-all count, Phase 7) and A-179 (closure does
  not reach enquiries, and logs outlive their retention until A-114's purge; Phase 5). AUDIT now
  holds 179 findings (118 P2).
- **MIGRATIONS** (Part C): `20261206110000_checkout_session_order_number` (§4j) and
  `20261206120000_customer_admin_directory` (§4k).
- **HANDOFFS**: the storefront's open asks are down to the product decisions, BC-15 and BC-39; the
  admin's AG-1 API is done and its screen is the admin's final prompt.

## 53. Production program Phases 4–5: the shop that runs today

The brief is `clearwood-next/07-BACKEND-PHASES-4-5-PROMPT.txt`; its lead decisions D1 – D12 are in
`docs/AUDIT.md` §3 and its checklist and closures in §8 "Phases 4–5". The rules below are binding on
every later change.

### A-132 - deadlines and long work (S7)

- Code that calls out takes the request's signal from `backend/src/utils/deadline.ts`
  (`currentDeadline()`, `remainingMs()`, `attemptSignal(ms)`), never a threaded parameter. Every
  request runs under `REQUEST_DEADLINE_MS` (`middleware/requestDeadline.ts`); outside a request
  there is no deadline unless the caller opens one (`withDeadline`). A batched send that serves many
  requests runs `outsideDeadline`.
- The deadline never answers the request and never cuts database work: it ends outbound calls, and a
  provider call cut short is classified as A-011 says (UNKNOWN when a write may have been sent, read
  back later; RETRYABLE when nothing was sent).
- Work that can outgrow a request is a kind in `backend/src/modules/jobs/adminJobKinds.ts` (an
  options schema, the permission of the route it replaces, a timeout, and `run(context)` calling
  `keepAlive()` and `progress()` between batches), reached through `POST /api/v1/admin/jobs` (lead
  decision D12), never a new synchronous route. An older synchronous route keeps its status code and
  shape, is marked `deprecated` in OpenAPI, and goes after the admin's final pass (Phase 8).

### A-129 - the outbox (S2, lead decision D4)

- Work that follows a business write (a search document, a cache drop or revalidation, a recount, a
  counter) is an `OutboxEvent` row written in that write's transaction:
  `runInTransaction(async (tx) => { …; await outbox.enqueue(tx, { topic, aggregateType, aggregateId,
payload, dedupeKey }) })`, or through the catalogue's helpers in `events/catalogOutbox.ts`. Never
  call a handler, drop a cache or revalidate directly after a commit. There is no event bus:
  `catalogEvents.settled()` only waits for this process's deliveries (tests call it after a write).
- A new topic is an entry in `events/outboxTopics.ts`: its payload type, its handler, and whether it
  is transactional (its writes run inside the acknowledgement, for counters) or worker-only.
  Handlers are idempotent: running one twice leaves the same state. A counter is keyed on its source
  row (`dedupeKey` such as `order.confirmed:<orderItemId>`) or recounts from source.
- A write whose handler may run long marks its row worker-only when it enqueues (the bounds in
  `catalogOutbox.ts`); the API's fast path never runs it (S7).
- An order's own follow-ups stay on `Order.followUpAt` (A-029). SYSTEM_DESIGN §3 describes the two
  side by side; a third mechanism is never added.
- Tests that write and then read a document or a count call `catalogEvents.settled()`; a test of a
  worker-only row drives the drain (`deliver({ includeWorkerOnly: true, … })`), as production's
  `outbox-drain` does.

### The Part A sweep's rules (S4, S5, S6, overflow)

- **Dates in requests (S4).** A request date is read only as ISO 8601, through `shared/src/time.ts`,
  never `z.coerce.date()` on a raw string. A date-time without a zone is IST wall-clock time; one
  with `Z` or an offset is the instant it names; a day or a time that does not exist is 422. Choose
  the schema by what the field means:
  - `istInstantSchema`: a moment or the start of a window (a date-only value is 00:00 IST);
  - `istWindowEndSchema`: the end of a window kept open while `end > now` (a date-only day keeps
    that whole IST day, up to 00:00 IST the next);
  - `istWindowEndInclusiveSchema`: an end kept open while `end >= now` (the pricing windows; up to
    23:59:59.999 IST);
  - `istRangeStartSchema` and `istRangeEndSchema`: list and report filters (half-open).

  Every new date field is classified in `shared/tests/entered-instants.test.ts`, which fails on a
  request date it does not know.

- **`details.field` (S5, UX-58).** A refusal about one value the client sent names it: the request
  key, dotted for a list row (`items.0.qty`). A refusal about the record's state, a stale version, a
  header or a path parameter, or a line the server derived itself, names none.
- **Column limits (A-023 class).** Every write schema's cap is at most its column; the guard
  (`backend/tests/request-column-limits.test.ts`) maps each write schema to its model, so a new
  write schema is added to its `WRITES` map. A field kept in a `TEXT` column whose cap exceeds
  21,845 characters adds `.superRefine(fitsTextColumn)` (a Hindi character takes three bytes). A
  derived column (rendered HTML, a path, a generated name) is measured before the write and refused
  on the request field that made it too long.
- **Fail closed (S6).** Production refuses at boot, and `npm run check:production` refuses,
  `CSRF_ENABLED` other than `true` and `SEED_DEMO=true`, beside the development switches (A-022).

### A-114 - every table has a lifecycle (S8)

- Every Prisma model has an entry in `backend/src/db/retentionRegister.ts`: its class (operational,
  customer, statutory, configuration, derived), its retention and what enforces it.
  `tests/retention-register.test.ts` fails on a model without one, so a new table ships with its
  retention; a table whose purge is not built yet says so as a TARGET under the job that runs it.
- Operational rows are deleted by `retention-purge`: a `PURGE_TARGETS` entry
  (`modules/lifecycle/retention.service.ts`, `repositories/lifecycle.repository.ts`) deleting in
  bounded batches by id, with its window as an env value (`RETENTION_*`) and a test that the expired
  rows go and the live ones stay (a row in use is never "expired": a live session's sign-in row, a
  COD guard a placement just prepared, a PENDING outbox event).
- Work a crash can leave in progress (RUNNING, IMPORTING, PROCESSING, QUEUED) is recovered by its own
  job's lease or by `stuck-job-reaper`, and settled with words that say what to do; never a row
  stuck forever, and never work a live lease still holds.
- Customer data is anonymised at account closure (BC-29); statutory records are never deleted.
- A guest's cookie is renewed only by a request that succeeds (`onSuccess` in `utils/response.ts`,
  run by `ok` and every helper built on it; never by the error middleware), and every success stores
  something or records the visit, so the activity the guest purge reads keeps pace with the cookie
  (A-202). A controller answers through those helpers, never `res.json` directly.

### B5 – B7 - settings, delivery areas and what a shopper reads about a parcel

- **Every seeded setting is read by something (A-185).** `tests/settings-register.test.ts` fails on
  a seeded key no code reads; a key kept for a later phase names its AUDIT item in the register.
  Shipping settings have their route (`GET`/`PUT /api/v1/admin/shipping/settings`) and hold only
  what the server reads: the default courier, the default pickup point and the return window
  (`fulfilment.return_window_days`, which the returns service enforces in whole IST days from the
  delivery day, A-090). `RETURN_WINDOW_DAYS` only seeds it.
- **The mock courier never runs in production (A-089, S6).** Production refuses
  `SHIPPING_DRIVER=mock` at boot and in `npm run check:production`, seeds the MOCK courier switched
  off, and refuses it wherever a courier is resolved (422 `SHIPPING_PROVIDER_DISABLED`).
- **Delivery areas (A-152).** Where a pincode has no row of its own, the narrowest range holding it
  decides the zone, then the newest; ranges are listed, edited from their `version` and deleted.
- **The default zone (A-218).** A pincode with no row and no range of its own falls back to the
  default zone: the active zone with the highest `priority` number, the oldest of equal ones
  (REST_OF_INDIA, 100, in the seed). A new zone takes 100 by default and never displaces it; a zone
  becomes the default only with a higher priority.
- **Free delivery is said, never inferred (BC-44).** When a delivery rate applies and costs
  nothing, the breakdown carries a zero-amount SHIPPING component `SHIP_<method>` with `meta.free`
  (THRESHOLD, COUPON, RATE); no component when there is no delivery.
- **A shopper reads standard words about a parcel (BC-47, A-200).** Both shopper timelines
  (`GET /api/v1/track/shipments/{awb}`, `GET /api/v1/me/orders/{orderNumber}/shipments`) answer a
  staff or system entry as the standard sentence for its status, with no place; courier scans keep
  their own words (Phase 10). No shopper answer names a member of staff, and a note staff typed on
  an order reaches the shopper only when staff marked it for the customer.
- **A shopper's order history (A-200).** A shopper's answers never name staff. An entry the customer did not write answers `actorName` null to a shopper, and `POST /api/v1/orders/track` answers it null on every entry (a semi-public route); `actorType` stays. A note reaches a shopper when its entry is marked (`noteIsCustomerVisible` in the row's `metaJson` through `jsonColumn`, `backend/src/modules/orders/orderHistory.ts`). Unmarked, the customer's, a guest's and the system's notes show and staff's do not; an unmarked cancellation (the entry that moved the order into CANCELLED) shows its note only when the customer cancelled, because before UX-45 staff cancels were written as SYSTEM. The shopper's `cancelReason` follows that cancellation entry's rule. The admin status route: `isCustomerVisible` omitted shows the entry and keeps its note with the team; true shows both; false hides the entry. The admin cancel is always on the customer's timeline; its reason and note only with `isCustomerVisible: true`.

### A-106, A-115 - every list sorts by its allowlist and pages per R5 (H2)

Every list orders through its own allowlist of sort keys: `orderBy(sort, order, ALLOWED, fallback)`
in its repository, or an enum in its query schema. Both answer an unknown key the same way:
422 `VALIDATION_ERROR` "Cannot sort by "x"" with `details { field: "sort", allowed }` (`sortKey()`
in `repositories/helpers.ts`; `validate()` maps a lone enum `sort` issue to it). Every ordering ends
with `id`, so equal keys page in one fixed order. Every list that can grow pages per R5: `page`,
`limit` 1–100 and `meta { page, limit, total, totalPages, hasNext }`. A list that answered every row
before it paged takes `largePageListQuerySchema` (default `limit` 100), so a caller that sends none
keeps its answer while the list fits. `totalPages` has one rule, `buildPaginationMeta` in
`shared/src/types/api.ts`: `ceil(total / limit)`, so it is 0 for an empty list, the storefront listing
included. The storefront listing family (`/catalog/products`, the curated rails) names its direction
in `sort` and takes no `order`; a rail keeps its own order unless `sort` is sent.
`tests/list-contract.test.ts` holds the register: every mounted GET that pages or answers an array is
PAGED, LISTINGS, NOT_LISTS or BOUNDED (unpaged, with the reason it cannot grow). A new list goes into
one of them.

**Each paged list's `sort` keys and default `limit`** (read from the running API's 422s at landing; `tests/list-contract.test.ts` sorts every list by each of its keys both ways):

| List                                                                                 | `sort` keys                                                                                          | default `limit` |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- | --------------- |
| `GET /catalog/attributes`                                                            | code, name, position, createdAt, updatedAt                                                           | 20              |
| `GET /catalog/collections`                                                           | name, position, createdAt                                                                            | 100             |
| `GET /content/faqs`                                                                  | position, createdAt, updatedAt                                                                       | 50              |
| `GET /content/faq-categories`                                                        | name, slug, position, createdAt, updatedAt                                                           | 100             |
| `GET /content/testimonials`                                                          | position, ratingBp, capturedAt, createdAt, updatedAt                                                 | 100             |
| `GET /content/stores`                                                                | name, city, position, createdAt, updatedAt                                                           | 100             |
| `GET /me/orders`, `GET /admin/orders`                                                | createdAt, placedAt, grandTotalPaise, orderNumber                                                    | 20              |
| `GET /auth/sessions`                                                                 | lastUsedAt, createdAt                                                                                | 20              |
| `GET /admin/auth/sessions`                                                           | lastUsedAt, createdAt                                                                                | 100             |
| `GET /admin/users`                                                                   | name, email, status, lastLoginAt, createdAt, updatedAt                                               | 20              |
| `GET /admin/users/{id}/sign-in-throttles`, `/admin/customers/{id}/sign-in-throttles` | lastFailureAt, cooldownUntil, level                                                                  | 20              |
| `GET /admin/roles`                                                                   | code, name, position, createdAt, updatedAt                                                           | 100             |
| `GET /admin/audit-logs`                                                              | createdAt, action, entity, severity                                                                  | 20              |
| `GET /admin/media`                                                                   | originalName, sizeBytes, usageCount, createdAt, updatedAt                                            | 20              |
| `GET /admin/catalog/categories`                                                      | name, slug, position, depth, createdAt, updatedAt                                                    | 20              |
| `GET /admin/catalog/categories/{id}/products`, `/collections/{id}/products`          | position, createdAt                                                                                  | 20              |
| `GET /admin/catalog/attribute-groups`                                                | code, name, position, createdAt, updatedAt                                                           | 100             |
| `GET /admin/catalog/attributes`                                                      | code, name, position, createdAt, updatedAt                                                           | 20              |
| `GET /admin/catalog/brands`                                                          | name, slug, position, createdAt, updatedAt                                                           | 20              |
| `GET /admin/catalog/tax-classes`                                                     | code, name, rateBp, createdAt, updatedAt                                                             | 20              |
| `GET /admin/catalog/products`                                                        | name, sku, slug, basePricePaise, position, publishedAt, soldCount, ratingAvgBp, createdAt, updatedAt | 20              |
| `GET /admin/catalog/products/{id}/variants`                                          | sku, name, position, pricePaise, stockQty, createdAt, updatedAt                                      | 100             |
| `GET /admin/catalog/inventory/low-stock`                                             | stockQty, reservedQty, lowStockThreshold, sku, name                                                  | 20              |
| `GET /admin/catalog/variants/{id}/inventory`                                         | createdAt, delta, balanceAfter, reason                                                               | 20              |
| `GET /admin/catalog/collections`                                                     | name, slug, type, position, createdAt, updatedAt                                                     | 20              |
| `GET /admin/catalog/price-adjustments`                                               | name, priority, scope, startsAt, endsAt, createdAt, updatedAt                                        | 20              |
| `GET /admin/catalog/import/jobs`                                                     | createdAt, startedAt, finishedAt, entity, status                                                     | 20              |
| `GET /admin/pricing/customer-groups`                                                 | code, name, priority, createdAt, updatedAt                                                           | 20              |
| `GET /admin/pricing/customer-groups/{id}/members`                                    | assignedAt                                                                                           | 100             |
| `GET /admin/pricing/price-lists`                                                     | code, name, priority, startsAt, endsAt, createdAt, updatedAt                                         | 20              |
| `GET /admin/pricing/tier-prices`                                                     | minQty, pricePaise, discountBp, createdAt, updatedAt                                                 | 20              |
| `GET /admin/pricing/coupons`                                                         | code, name, usedCount, startsAt, endsAt, createdAt, updatedAt                                        | 20              |
| `GET /admin/pricing/coupons/{id}/redemptions`                                        | reservedAt, confirmedAt, releasedAt, amountPaise, status                                             | 100             |
| `GET /admin/pricing/discount-rules`                                                  | priority, code, name, startsAt, endsAt, createdAt, updatedAt                                         | 20              |
| `GET /admin/pricing/shipping-zones`                                                  | code, name, priority, createdAt, updatedAt                                                           | 100             |
| `GET /admin/pricing/shipping-rates`                                                  | name, method, priority, basePaise, createdAt, updatedAt                                              | 100             |
| `GET /admin/pricing/shipping-pincodes`                                               | pincode, city, state, createdAt, updatedAt                                                           | 100             |
| `GET /admin/pricing/shipping-pincode-ranges`                                         | fromPincode, toPincode, createdAt, updatedAt                                                         | 20              |
| `GET /admin/search/synonyms`                                                         | term, isActive, createdAt, updatedAt                                                                 | 20              |
| `GET /admin/carts`                                                                   | lastActivityAt, createdAt, lastQuotedTotalPaise, itemCount, quantityTotal                            | 20              |
| `GET /admin/payments/split-rules`                                                    | priority, code, createdAt                                                                            | 20              |
| `GET /admin/payments/split-accounts`                                                 | key, name, createdAt, updatedAt                                                                      | 100             |
| `GET /admin/webhooks`                                                                | receivedAt, processedAt, eventType, status, attempts                                                 | 20              |
| `GET /admin/shipments`                                                               | createdAt, shippedAt, deliveredAt, shipmentNumber                                                    | 20              |
| `GET /admin/ndr`                                                                     | raisedAt, status, attemptCount, actedAt                                                              | 20              |
| `GET /admin/returns`                                                                 | createdAt, returnNumber, requestedAmountPaise                                                        | 20              |
| `GET /admin/notifications/logs`                                                      | createdAt, sentAt, event, channel, status                                                            | 20              |
| `GET /admin/cms/pages`                                                               | title, slug, type, status, publishedAt, createdAt, updatedAt                                         | 20              |
| `GET /admin/cms/banners`                                                             | name, placement, position, startsAt, endsAt, createdAt, updatedAt                                    | 20              |
| `GET /admin/cms/announcements`                                                       | position, startsAt, endsAt, createdAt, updatedAt                                                     | 100             |
| `GET /admin/cms/faq-categories`                                                      | name, slug, position, createdAt, updatedAt                                                           | 100             |
| `GET /admin/cms/faqs`                                                                | position, visibility, helpfulYes, createdAt, updatedAt                                               | 100             |
| `GET /admin/cms/help/articles`                                                       | title, slug, status, position, viewCount, publishedAt, createdAt, updatedAt                          | 100             |
| `GET /admin/cms/testimonials`                                                        | position, ratingBp, capturedAt, createdAt, updatedAt                                                 | 100             |
| `GET /admin/cms/stores`                                                              | name, city, position, createdAt, updatedAt                                                           | 100             |
| `GET /admin/enquiries`                                                               | createdAt, updatedAt, status                                                                         | 20              |
| `GET /admin/customers`                                                               | createdAt, name, email, phone                                                                        | 20              |
| `GET /admin/customers/{id}/status-history`                                           | createdAt                                                                                            | 20              |
| `GET /admin/customers/{id}/addresses`                                                | createdAt, updatedAt                                                                                 | 20              |
| `GET /admin/customers/{id}/groups`                                                   | priority, assignedAt                                                                                 | 20              |
| `GET /admin/customers/{id}/wishlists`                                                | createdAt, updatedAt, name                                                                           | 20              |
| `GET /admin/jobs`                                                                    | queuedAt, startedAt, finishedAt                                                                      | 20              |

The listing family (`/catalog/products` and the four curated rails) keeps its direction-in-`sort` values (`NEWEST`, `PRICE_ASC` and so on) with no `order`.

A list that stops at a cap says so (A-318): its read goes through `cappedRows` (`repositories/helpers.ts`), a `count()` with the read's own `where` beside it, and the answer carries `{ total, truncated }` (the attention queue's `counts`); a total that counts what was read is never answered as the number that exists. The register also walks the GETs OpenAPI does not document (`docs/openapi-debt.json`): each is classified, or listed in `UNDOCUMENTED_RECORDS` as answering one record.

### A-150, A-175 - CSV downloads and the record exports (H3, D7)

Every CSV download goes through `sendCsv()`
(`modules/catalog-admin/import-export/csvDownload.ts`). Rows are read `EXPORT_BATCH_ROWS` at a time by
a keyset on the id (`inBatches`), never the whole table. The first batch is read before the status
and headers go out, so a failure there is an ordinary error answer (503 with Retry-After when the
database is unavailable, else 500). A failure after it destroys the socket: the client sees an
incomplete download, never a short file that looks whole. The error middleware destroys, and never
cleanly ends, any answer whose headers were sent. D7's record exports (`services/recordExport.service.ts`)
are the customer list, the enquiry queue and the audit trail. They take the list's filters and read
newest first. They count first and refuse more than `RECORD_EXPORT_MAX_ROWS` before reading
(422 `EXPORT_TOO_LARGE`, `details { cap, matched }`). They carry only what the list shows: a closed
account is its ID, status and joining date; the audit export names staff actors only and never
carries the address, browser, `meta` or changes. Dates are IST, and each header says so
(`istDateTimeString`). Each export needs the list's read code and its export code, is rate limited
per admin, and is audited whatever its outcome; a search is recorded as `searched: true`, never its
text. Permission guards carry what they require (`GUARD_META`), and
`tests/permission-register.test.ts` proves every seeded code guards a mounted route or is listed as
reserved with a reason.

The catalog export never cuts at `EXPORT_MAX_ROWS` (A-319): it counts with the export's own `where` (`catalogExportRepository`) and refuses more before the first byte with D7's 422 `EXPORT_TOO_LARGE { cap, matched }`; a `limit` within the cap is the cut asked for, and a refusal records no export. Each entity also needs the code that reads it (`EXPORT_PERMISSIONS`, mirroring `IMPORT_PERMISSIONS`), and personal data in a list guarded by another domain's code (the coupon redemptions) is answered only to staff holding `order.customer.read`.

### UX-62 - the GSTIN rule (BC-59)

One GSTIN rule, `gstinSchema` in `shared/src/schemas/common.ts`, for every GSTIN the API takes. A
GSTIN is 15 characters in capitals: a GST state code (every state's and union territory's, 28 and 97;
not 25, retired in 2020), a PAN, the entity number (1–9 or A–Z), `Z`, and the Luhn mod 36 check
character. Each failure answers in its own words, on the field's path. It proves a GSTIN is well
formed, never that it is registered. A value stored before the rule is shown as stored until it is
edited.

The shop's phone numbers have shared rules beside it: `phoneNumberSchema` (a number a shopper dials: 8 to 15 digits, with spaces, dashes, dots, brackets and a leading +) for `site.contact_phone`, and `indianMobileSchema` (+91 and ten digits starting 6-9; a chat link needs the country code) for `site.whatsapp_number`; both as typed, each failure in its own words.
