# Deploying the ClearWood backend

A runbook. Follow it top to bottom on a fresh Ubuntu server. It brings up the **backend API
only** — see [What is deliberately not configured](#what-is-deliberately-not-configured) at the
end.

---

## 0. Prerequisites

| Thing   | Version                                                                                                   | Why                                                                     |
| ------- | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Ubuntu  | 22.04 or 24.04                                                                                            | what the commands below assume                                          |
| Node.js | **22.12 or newer** (`engines.node` is `>=22.12.0`: sanitize-html declares it, and its parser is ESM-only) | the app is built and run with it                                        |
| MySQL   | **8.0**                                                                                                   | `utf8mb4_0900_*` collations, `SET PERSIST`                              |
| Redis   | **7.x**                                                                                                   | shared cache and rate limits for the four PM2 workers ([2b](#2b-redis)) |
| pm2     | latest                                                                                                    | process manager                                                         |

`sharp` and `argon2` are **native modules**: `npm ci` installs the prebuilt binary for the server's
platform. sharp's binary carries its own libvips, so the libvips that runs is the one
`package-lock.json` pins, never a system copy; on x64 it needs glibc 2.28 or newer and a CPU with
SSE4.2. The build tools below are only argon2's fallback when no prebuilt binary matches.

```bash
sudo apt-get update
sudo apt-get install -y build-essential python3
```

> **Never copy `node_modules` from a development machine.** A Windows or macOS build of `sharp` or
> `argon2` will not load on Linux, and the failure is an opaque loader error at boot. `node_modules`
> is gitignored; always run `npm ci` on the server.

---

## 1. Clone, install, build

```bash
sudo mkdir -p /srv/clearwood /var/log/clearwood
sudo chown "$USER" /srv/clearwood /var/log/clearwood

git clone <your-remote> /srv/clearwood
cd /srv/clearwood

npm ci
npm run build
```

`npm run build` compiles `shared`, then `backend`.

---

## 2. Create `backend/.env`

Start from the example, which lists every key the application reads:

```bash
cp backend/.env.example backend/.env
```

Then edit it. The groups in that file mark each key `[BOOT]`, `[DRIVER]` or `[TUNE]`.

### The database URL

```
DATABASE_PROVIDER=mysql
DATABASE_URL="mysql://clearwood_app:PASSWORD@127.0.0.1:3306/clearwood_prod?connection_limit=8&pool_timeout=20"
```

**`127.0.0.1:3306` — MySQL on this server.** Not port 3307. Port 3307 is the SSH tunnel a laptop
uses for administration; the application must never use it. A product page issues 79 queries, and
at the tunnel's 67 ms round trip that is a five-second page.

`connection_limit=8` is tied to the worker count — see `infra/ecosystem.config.cjs`, which shows
the arithmetic.

### The secrets

Generate each one straight into the file. Do not type them, do not reuse them, do not let one
appear in your shell history:

```bash
cd /srv/clearwood/backend

for KEY in JWT_ACCESS_SECRET JWT_REFRESH_SECRET ADMIN_JWT_ACCESS_SECRET \
           ADMIN_JWT_REFRESH_SECRET CART_COOKIE_SECRET MEDIA_SIGNING_SECRET; do
  VALUE=$(openssl rand -base64 48 | tr -d '\n')
  sed -i "s|^${KEY}=.*|${KEY}=${VALUE}|" .env
done

chmod 600 .env
```

Set `NODE_ENV=production` and a real `SITEMAP_BASE_URL`, `WEB_ORIGIN`, `ADMIN_ORIGIN` (below).
`NODE_ENV` is required (A-022): PM2 sets it for the API and the worker, but the
`npm run` scripts an operator runs by hand (`job`, `preflight`, `check:production`,
`orders:refund-status`, the seeds) read it from this `.env`, and every process refuses to start
without it rather than running as development.

### The browser origins (A-021)

Each realm answers browsers from its own origins only: `/api/v1/admin` the admin panel's, every
other `/api/v1` route the storefront's (the admin also reads four public storefront routes:
`/version`, `/search`, `/catalog/resolve` and `/catalog/products/{slug}/gallery`). Any other origin
is refused with 403 `CORS_ORIGIN_NOT_ALLOWED`. Exact origins - `https://host`, no path, no trailing
slash - comma-separated in the lists; until the domain is known, `<domain>` stands for it:

```
WEB_ORIGIN=https://www.<domain>
WEB_ORIGINS=https://www.<domain>,https://<domain>
ADMIN_ORIGIN=https://admin.<domain>
ADMIN_ORIGINS=https://admin.<domain>
CORS_ORIGINS=
ADMIN_COOKIE_DOMAIN=admin.<domain>
```

- An origin listed for both realms, or a `CORS_ORIGINS` entry neither realm lists, stops the API
  at boot. Leave `CORS_ORIGINS` empty: set, it only narrows what is answered at all.
- `npm run check:production` refuses a local origin (`localhost`, `127.0.0.1`), plain `http:` and
  `*`. The boot does not: while the API is loopback-only it may be reached from a local origin.
- Serve the admin with `/api` proxied on its own host, as planned: its CSRF cookie is host-only.
  Keep `ADMIN_COOKIE_DOMAIN` the admin's host, never the parent domain - a page's request through
  its own host's `/api` proxy carries no `Origin`, so the cookie's scope is what keeps the admin
  session off the storefront's host. The API refuses to boot on one that covers a storefront
  origin.

So admin edits show on the storefront at once instead of after its 1-5 minute caches, set
`STOREFRONT_REVALIDATE_URL=http://localhost:7190/_cw/revalidate` (the storefront's own port; nginx
keeps `/_cw/` off the internet) and `STOREFRONT_REVALIDATE_SECRET` to the same 32+ character value
as the storefront's `CLEARWOOD_REVALIDATE_SECRET`. Leave both blank to rely on the caches expiring.

Leave `TRUST_PROXY=false` while the app is reached directly on loopback. When nginx is put in front
of it on this machine, set `TRUST_PROXY=loopback` - otherwise every shopper shares nginx's IP and
therefore one rate-limit bucket. Never `true`: the app refuses to boot with it, because it lets any
client choose its own IP.

### Rate limits behind nginx and the storefront (BC-5)

Production values (owner decision, docs/SYSTEM_DESIGN.md §4):

| Setting                                             | Value                                                                                                               | Why                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TRUST_PROXY`                                       | `loopback`                                                                                                          | nginx on this machine is the only proxy; `req.ip` is then the client nginx saw, and limits count per shopper, not per nginx                                                                                                                                                                                                                                                         |
| `INTERNAL_SSR_TOKEN`                                | 48 random characters (`openssl rand -base64 48`), the **same** value as the storefront's `CLEARWOOD_INTERNAL_TOKEN` | the storefront's server renders all come from 127.0.0.1; with the token AND a loopback socket they skip the global per-IP limit instead of sharing one bucket. Named limits (sign-in, OTP, cart, checkout, tracking) are never skipped                                                                                                                                              |
| `RATE_LIMIT_MAX` / `RATE_LIMIT_WINDOW_MS`           | `300` / `60000`                                                                                                     | the global budget per client IP (IPv6 per /64). With server renders exempt, one shopper's browser makes well under 30 API calls a minute (cart badge, wishlist, search suggestions, view beacons), so 300 lets about ten shoppers behind one carrier-NAT IPv4 address browse at once while capping a single client at 5 requests a second; nginx's `limit_req` stops floods earlier |
| `AUTH_RATE_LIMIT_MAX` / `AUTH_RATE_LIMIT_WINDOW_MS` | `10` / `60000` (the defaults)                                                                                       | every named limiter: credential routes per IP + the account being tried (and per account alone for sign-in and OTP verify), shopping actions per shopper. No person types ten passwords a minute; ten cart adds a minute per shopper is generous                                                                                                                                    |

nginx, on **every** public `location` that proxies to the API or the storefront:

```nginx
proxy_set_header X-CW-Internal "";          # never let a client present the SSR token
proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
proxy_set_header X-Real-IP $remote_addr;
```

and `listen [::]:443 ssl;` beside `listen 443 ssl;` on the public vhost, so IPv6 shoppers arrive
with their own address (the API keys IPv6 by /64). The storefront sends the header from its server
only, over loopback (`http://127.0.0.1:7180`), never from the browser: its `CLEARWOOD_INTERNAL_TOKEN`
is a server-only variable. Without `INTERNAL_SSR_TOKEN` the API counts every request as before.

### Cash on delivery is off (owner decision O1)

The shop takes online payment only (owner decision O1, 2026-12-09; `docs/AUDIT.md` §3), so go-live
has no cash-on-delivery stage:

- a fresh install sets `COD_ENABLED=false` in `backend/.env` before its first seed, which seeds the
  payment setting `payment.cod.enabled` off (`backend/prisma/seed/30-payment-settings.ts`; seeds are
  create-only, so a later seed never changes it);
- on an install seeded with cash on delivery on, `payment.cod.enabled` is switched off in the admin
  (Payment settings) before the shop opens.

The code's defaults stay as they are: the local stack keeps cash on delivery on for the clients'
end-to-end runs.

---

## 2b. Redis

PM2 runs four workers. With `CACHE_DRIVER=memory` each keeps its own cache and its own rate-limit
counters: an admin edit reaches the other three only when their entries expire, and every limit is
effectively four times looser. Production runs `CACHE_DRIVER=redis`.

```bash
sudo apt-get install -y redis-server
```

In `/etc/redis/redis.conf` (6380 is the port this project reserves for Redis):

```
bind 127.0.0.1 -::1
port 6380
requirepass <openssl rand -base64 36>
maxmemory 768mb
maxmemory-policy noeviction
save ""
appendonly no
```

It is a cache, so it is not persisted: a restart costs a cold cache and fresh rate-limit windows,
nothing else. Every key the app writes has a TTL of at most a day (the cache invalidation epoch
included, A-176), so memory is reclaimed by expiry. **Never an evicting policy:** the rate-limit
counters live here too, and under `allkeys-lru` (what this guide said before Phase 2) or
`volatile-lru` a full Redis silently evicts counters and every limit resets. Under `noeviction` a
full Redis refuses writes instead: the cache serves from MySQL and the limiters count per worker,
and both log it (sizing: `docs/SYSTEM_DESIGN.md` §5; alert at 80 % `used_memory`).
`npm run preflight` with `NODE_ENV=production` fails on any other policy. Then
`sudo systemctl restart redis-server` and, in `backend/.env`:

```
CACHE_DRIVER=redis
REDIS_URL=redis://:THE-REDIS-PASSWORD@127.0.0.1:6380/0
REDIS_KEY_PREFIX=cw:
```

The URL is never logged. Give each environment sharing one Redis its own `REDIS_KEY_PREFIX`. Within
it, every cache entry's key also ends with the release that wrote it (A-180, section 9), so a deploy
never needs the cache cleared by hand.

**When Redis is down the API keeps serving.** Reads fall back to MySQL, rate limits count per worker
until it returns, and `/ready` answers `200` with `status: "degraded"` so the workers stay in
rotation. An invalidation that could not reach Redis is retried when it returns; until then the
affected keys are treated as misses rather than served stale.

To clear the cache, delete this app's keys only - never `FLUSHALL` or `FLUSHDB`:

```bash
export REDISCLI_AUTH='THE-REDIS-PASSWORD'   # keeps the password off the process list
redis-cli -p 6380 --scan --pattern 'cw:*' | xargs -r -n 500 redis-cli -p 6380 unlink
```

---

## 3. The admin credential — read this, do not skip it

**An admin row already exists in `clearwood_prod`:**

```
email:    admin@clearwood.local
password: the placeholder from .env.example, which is public in this repository's history
```

**Setting `ADMIN_SEED_EMAIL` and `ADMIN_SEED_PASSWORD` does NOT change it.** The seed _upserts_ and
deliberately preserves admin edits, so re-running it leaves the existing row exactly as it is.
That behaviour is correct — it is what stops a re-seed trampling production — and it means the
existing credential has to be corrected explicitly.

### Correct it

Put the NEW password in `backend/.env` as `ADMIN_SEED_PASSWORD` (production refuses to start while
it is still the placeholder), then reset the existing row by its email:

```bash
cd /srv/clearwood/backend
npm run admin:reset-password -- --email admin@clearwood.local
```

The script is non-interactive. It writes a fresh argon2 hash of `ADMIN_SEED_PASSWORD` to that one
account, sets `mustChangePassword` (every admin route except the self-service ones answers
`403 PASSWORD_CHANGE_REQUIRED` until the password is changed in the UI), bumps its permission
version and revokes every session. Without `--email` it targets `ADMIN_SEED_EMAIL`. It prints the
email only, never the password, and exits non-zero if no such account exists.

Production also refuses to sign in with the published placeholder password, so the old credential
is unusable from the moment this build is deployed - the reset is what makes the account usable
again. That row was created by an earlier seed as SUPER_ADMIN and keeps that role; the seed now
creates an ordinary ADMIN on a fresh install and never touches an existing account.

Change the email too, so the public placeholder address is not an account that exists. From the
admin UI once you are in, or directly:

```bash
mysql -u clearwood_app -p clearwood_prod \
  -e "UPDATE AdminUser SET email = 'you@yourdomain.com' WHERE email = 'admin@clearwood.local';"
```

### Verify the old password no longer works

```bash
# EXPECT: HTTP 401, and an error code of INVALID_CREDENTIALS
curl -s -o /dev/null -w '%{http_code}\n' \
  -X POST http://127.0.0.1:7180/api/v1/admin/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"admin@clearwood.local","password":"ChangeMe@12345"}'

# EXPECT: HTTP 200
curl -s -o /dev/null -w '%{http_code}\n' \
  -X POST http://127.0.0.1:7180/api/v1/admin/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"you@yourdomain.com","password":"THE-NEW-PASSWORD"}'
```

A `401` on the first and a `200` on the second is the proof. Anything else means the reset did not
take — stop and fix it before exposing the server.

> After five consecutive failures an account locks, which is the progressive lockout working. Wait
> it out rather than assuming the reset failed.

---

## 4. Gate: `npm run check:production`

```bash
cd /srv/clearwood
npm run check:production
```

- **`OK - every production secret has a real value, ...`** → proceed.
- A list of key names → those keys still hold their `.env.example` placeholder, or are too short.
  Fix every one. The application **will refuse to boot** otherwise; the same check runs at startup.
- `WEB_ORIGIN`, `ADMIN_ORIGIN`, their lists or `CORS_ORIGINS` named → an origin is unset, local
  (`localhost`, `127.0.0.1`), plain `http:` or `*` (A-021). Set the public https origins above.
- With `RAZORPAY_ENABLED=true` it also requires `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET` as
  Razorpay issued them and `RAZORPAY_WEBHOOK_SECRET` (32+ random characters, the same on the
  webhook in Razorpay's dashboard), and refuses the mock driver's committed values (D4).

It prints key names only, never values.

---

## 5. Gate: `npm run preflight`

```bash
npm run preflight
```

One pass/fail line per check: Node version, every key present, no placeholder secrets, the database
reachable, the schema present, every migration applied, and exactly the columns registered in
`backend/src/db/caseSensitiveColumns.ts` collated `utf8mb4_bin` (any registered column that is not,
or any binary column that is not registered, is named). With `CACHE_DRIVER=redis` it also checks
that Redis is reachable and never evicts (`maxmemory-policy noeviction`; a failure with
`NODE_ENV=production`, A-176). It also reports which drivers are **stubs**.

Every failure is named at once. Fix them all, then re-run.

---

## 6. Start under pm2

```bash
cd /srv/clearwood
pm2 start infra/ecosystem.config.cjs
pm2 save
pm2 startup          # prints a command — run the command it prints, with sudo
```

`pm2 save` records the current process list; `pm2 startup` installs the systemd unit that restores
it after a reboot. Doing only one of the two is the usual reason a server comes back empty.

```bash
pm2 status
pm2 logs clearwood-api --lines 50
pm2 logs clearwood-worker --lines 50
```

### Scheduled work: the clearwood-worker (A-028)

Everything that has to look at the clock runs in **one** process, `clearwood-worker` (the second
app in `infra/ecosystem.config.cjs`: PM2 fork ×1, the API's flags, 512 MB, a pool of 4 through
`DATABASE_CONNECTION_LIMIT=4`). The four API workers run **no timers** in production. Each job is
one `MaintenanceTask` row (seeded, create-only): a run takes the row's lease with one compare-and-set
UPDATE, so exactly one process runs a job at a time and once per interval, and a run stops itself
at its timeout (shorter than its lease) between items. Every run leaves its metric on the row
(`runCount`, `failCount`, `lastDurationMs`, `lastResultJson`, `lastError`, `nextRunAt`) and one log
line (`job run completed` / `job run failed`); a run that found nothing to do logs it at debug, so
at the default level only the runs that did something show.

| Job (row name)            | Does                                                                                                                                                                                                                                                                                                                                                                                                    | Every             | Lease                 | Timeout               | Batch |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- | --------------------- | --------------------- | ----- |
| `webhook-processing`      | processes stored Razorpay events: new ones, FAILED ones due a retry, and ones whose processor stopped, each on its own lease (A-033)                                                                                                                                                                                                                                                                    | 10 s + 0–5 s      | 300 s                 | 240 s                 | 50    |
| `order-follow-up`         | what follows a confirmation, online or cash on delivery: holds become the sale, the Route transfers, the confirmation email of a paid order; re-run after a failure (A-029)                                                                                                                                                                                                                             | 15 s + 0–5 s      | 300 s                 | 240 s                 | 50    |
| `outbox-drain`            | delivers due outbox events (A-129): the search documents, cache drops, recounts and counters that follow a write, retries whose back-off passed and worker-only (catalogue-wide) updates; DEAD after `OUTBOX_MAX_ATTEMPTS`                                                                                                                                                                              | 5 s + 0–2 s       | 120 s                 | 90 s                  | 100   |
| `payment-reconciliation`  | asks Razorpay about unpaid orders past their hold before releasing anything (A-015); settles transfer legs and reversals; asks for a cancelled order's refund its cancel never got to; gives back holds closed orders still keep; ledger report                                                                                                                                                         | 300 s + 0–30 s    | 600 s                 | 480 s                 | 100   |
| `refund-verification`     | reads back refunds and reversals Razorpay never answered (H4, A-034)                                                                                                                                                                                                                                                                                                                                    | 120 s + 0–15 s    | 300 s                 | 240 s                 | 100   |
| `checkout-session-expiry` | ends checkout sessions past their expiry (orders are never expired on the clock alone)                                                                                                                                                                                                                                                                                                                  | 300 s + 0–30 s    | 120 s                 | 60 s                  | 1000  |
| `listing-index`           | the listing reconciler: price windows that opened or closed (PROJECT_CONTEXT §45, §47); it leases this row itself                                                                                                                                                                                                                                                                                       | 60 s + 0–10 s     | 300 s                 | 300 s                 | —     |
| `admin-jobs`              | runs the long admin work staff queued (`POST /api/v1/admin/jobs`, the search reindex): the reindex, an import's commit, evaluating every automatic collection; one per kind at a time, each on its own lease; a dead worker's job is queued again (A-132)                                                                                                                                               | 5 s + 0–2 s       | 60 s per job, renewed | per kind, 900–1,800 s | 1     |
| `retention-purge`         | deletes what is past its retention (SYSTEM_DESIGN §9, `src/db/retentionRegister.ts`): tokens, logs, journals, finished jobs, settled outbox events, a guest's idle wishlists and views, in bounded batches; stops a minute before its timeout (A-114) Closed enquiries past `RETENTION_ENQUIRY_MONTHS` are anonymised, not deleted (A-179).                                                             | 1 h + 0–5 min     | 900 s                 | 600 s                 | 500   |
| `stuck-job-reaper`        | fails imports, reindexes, uploads and notifications a crash left in progress (no progress for `REAPER_STALE_MINUTES`) with a reason staff read; clears job leases whose holder stopped that long ago (A-114)                                                                                                                                                                                            | 300 s + 0–30 s    | 120 s                 | 60 s                  | 100   |
| `cart-cleanup`            | marks carts with lines idle past `CART_ABANDON_AFTER_HOURS` ABANDONED - their owners keep them and their next change makes them ACTIVE again; expires a guest's cart once no browser can open it (its session stored nothing for `CART_GUEST_TTL_DAYS` and a day); deletes carts no one can open `RETENTION_ANALYTICS_DAYS` after their last change; a customer's cart never expires (A-051, A-116, E3) | 1 h + 0–5 min     | 600 s                 | 300 s                 | 500   |
| `popularity-recompute`    | recomputes the storefront's popularity scores daily from the last seven days of views, carts, purchases and wishlists, 500 products a page (A-187); the admin's click and the job-form kind `popularity.recompute` take the same lease, and the deprecated click answers 409 `POPULARITY_RECOMPUTE_RUNNING` beside a running recompute                                                                  | 1 day + 0–10 min  | 900 s                 | 600 s                 | 500   |
| `cms-snapshot-live`       | gives each page the previous release published, scheduled or unpublished its live revision from its rows (D3); until then such a page is served from its rows, as before; a run that finds none is one read, logged at debug                                                                                                                                                                            | 3,600 s + 0–120 s | 120 s                 | 90 s                  | 100   |
| `search-reconcile`        | finds, per entity type, what should be findable but has no search entry and writes it, and the entries left for what no longer is and removes them (never one written after it looked), at most 1,000 of each per type and run; finding any is logged at warn: a write's search update was lost (A-054). A rebuild (`search.reindex`) never clears the index: search answers throughout                 | 1 day + 0–10 min  | 900 s                 | 600 s                 | 500   |

The admin's **Reconcile** (`POST /api/v1/admin/orders/reconcile`) runs `payment-reconciliation`
now under the same lease: while the worker is running it, the click answers 409
`RECONCILIATION_RUNNING`; the job-form kind `orders.reconcile` (A-191) runs it too, waiting while the worker holds the lease. The admin's cart clean-up (`POST /api/v1/admin/jobs
{"kind":"carts.cleanup"}`, and the deprecated `POST /api/v1/admin/carts/cleanup`) runs
`cart-cleanup` under the same lease: while the hourly run holds it, the route answers 409
`CART_CLEANUP_RUNNING` and the job ends FAILED with that code; a dry run takes the lease as a
preview and leaves the schedule alone. Not scheduled yet: tracking polls (Phase 10).

**Admin jobs need the worker (A-132).** A search reindex, an import's commit and "evaluate every
collection" are queued (`AdminJob` rows) and answered 202 at once; `admin-jobs` runs them. With the
worker stopped they wait QUEUED (a reindex PENDING) and run when it starts; a job whose worker died
is queued again after its 60 s lease and fails `JOB_WORKER_LOST` after 3 attempts.
`GET /api/v1/admin/jobs?status=FAILED` lists what failed.

**CMS pages after the publication release (D3).** Nothing has to be run after deploying it: a page
the previous release published is served from its rows, as before, until `cms-snapshot-live` (its
first run comes within two minutes of the worker's start) or the page's first edit gives it its
live revision; `npm run cms:snapshot-live --workspace backend` settles every page at once. With
the worker stopped, pages stay served from their rows, unchanged, and the first edit of each still
settles it.

**Webhooks, confirmation emails and Route transfers need the worker.** `POST
/api/v1/webhooks/razorpay` only stores a signed event and answers; `webhook-processing` acts on
it, so with the worker stopped events wait (stored, never lost) and online orders confirm through
the shopper's verify call or reconciliation only. What follows a confirmation - the Route
transfers and the confirmation email - is `order-follow-up`'s (A-029): with the worker stopped,
paid orders stay confirmed and wait for both. A confirmation only a webhook brings takes up to
15 s with the worker up (a minute with the cron alternative below).
`GET /api/v1/admin/webhooks?status=FAILED` lists events that ran out of attempts; replay them once
the cause is fixed.

**Search, caches and counters lean on the worker too (A-129).** What follows a write - its search
documents, cache drops, recounts and ProductStat counters - is an outbox row committed with it. The
API delivers what its own requests wrote right after answering; a delivery that failed (retried
after a back-off), a catalogue-wide update (a price list, a customer group, every product's
document) and anything a crash or deploy interrupted wait for `outbox-drain`: with the worker
stopped they wait, stored and never lost. An event that fails `OUTBOX_MAX_ATTEMPTS` times goes
DEAD: logged at error and listed under `outbox` in `GET /api/v1/admin/payments/attention`.

```bash
pm2 logs clearwood-worker --lines 50     # one "job run completed" line per run that did something
```

**The cron alternative.** A host that runs no worker schedules one-shot runs instead; each takes the
same lease, so an overlap with a slow run (or with a worker) is harmless:

```bash
# crontab -e (as the deploy user)
* * * * * cd /srv/clearwood/backend && npm run job -- webhook-processing >> /var/log/clearwood/jobs.log 2>&1
* * * * * cd /srv/clearwood/backend && npm run job -- order-follow-up >> /var/log/clearwood/jobs.log 2>&1
* * * * * cd /srv/clearwood/backend && npm run job -- outbox-drain >> /var/log/clearwood/jobs.log 2>&1
*/5 * * * * cd /srv/clearwood/backend && npm run job -- payment-reconciliation >> /var/log/clearwood/jobs.log 2>&1
*/2 * * * * cd /srv/clearwood/backend && npm run job -- refund-verification >> /var/log/clearwood/jobs.log 2>&1
*/5 * * * * cd /srv/clearwood/backend && npm run job -- checkout-session-expiry >> /var/log/clearwood/jobs.log 2>&1
17 * * * * cd /srv/clearwood/backend && npm run job -- retention-purge >> /var/log/clearwood/jobs.log 2>&1
*/5 * * * * cd /srv/clearwood/backend && npm run job -- stuck-job-reaper >> /var/log/clearwood/jobs.log 2>&1
* * * * * cd /srv/clearwood/backend && npm run listing:reconcile >> /var/log/clearwood/reconcile.log 2>&1
* * * * * cd /srv/clearwood/backend && npm run job -- admin-jobs >> /var/log/clearwood/jobs.log 2>&1
0 * * * * cd /srv/clearwood/backend && npm run job -- cms-snapshot-live >> /var/log/clearwood/jobs.log 2>&1
37 * * * * cd /srv/clearwood/backend && npm run job -- cart-cleanup >> /var/log/clearwood/jobs.log 2>&1
30 21 * * * cd /srv/clearwood/backend && npm run job -- popularity-recompute >> /var/log/clearwood/jobs.log 2>&1
50 21 * * * cd /srv/clearwood/backend && npm run job -- search-reconcile >> /var/log/clearwood/jobs.log 2>&1
```

`npm run job -- <name> --force` runs a job now whatever its schedule (never beside a live lease).
In development the API can host the runner itself with `JOBS_IN_PROCESS=true` (production refuses
it), or run `npm run dev:worker` beside `npm run dev`.

### Private documents: invoices and credit notes

Issued tax invoices and credit notes carry customer names, addresses, phone numbers and GSTINs, so
they are written to **private storage**, never to the folder `/media` serves (docs/AUDIT.md A-009):

- local driver: `<LOCAL_UPLOAD_DIR>-private` (for `./storage/uploads`: `backend/storage/uploads-private`)
- S3 driver: the same bucket under `<S3_UPLOAD_PREFIX>-private/` (`clearwood-private/`), always with
  the `private` ACL. A CDN in front of the bucket must serve only the `S3_UPLOAD_PREFIX` path.

They are downloadable only through `GET /api/v1/admin/documents/{documentNumber}/download` and the
owner's `GET /api/v1/me/orders/{orderNumber}/invoice`. Never point nginx or a CDN at the private
folder, and back it up with the database: these are statutory records.

Once, after deploying the release that introduced it, move documents issued before it:

```bash
cd /srv/clearwood/backend
npm run documents:privatise              # dry run: what would move, nothing changes
npm run documents:privatise -- --apply   # copy, verify the SHA-256, delete the public copy
```

It exits 1 when something needs a person (a public copy that differs from the private one, a
document on record that is in neither store); running it again is harmless.

---

## 7. Verify

```bash
curl -s http://127.0.0.1:7180/health
curl -s http://127.0.0.1:7180/ready
```

`/health` is a liveness probe and answers without touching the database.

`/ready` exercises the dependencies. A healthy response reports `status: "ready"`, the database
`up` with `driver: "mysql"`, and the cache `up` with `driver: "redis"`. `status: "degraded"` (still
HTTP 200) means Redis is down and reads are coming from MySQL - check `REDIS_URL` and
`systemctl status redis-server`. HTTP 503 means the database is down: the API is running but cannot
serve anything - check `DATABASE_URL` and that MySQL is listening on `127.0.0.1:3306`.

From your laptop, confirm the API is **not** reachable from outside:

```bash
curl -s --max-time 5 http://<server-ip>:7180/health   # EXPECT: no answer
```

An answer here means the app bound to `0.0.0.0`. Stop it and fix the bind address before going
further — there is no TLS and no proxy in front of it yet.

---

## 8. Database administration from a laptop

Schema changes and seeding run **through an SSH tunnel**, never from the application:

```bash
ssh -L 3307:127.0.0.1:3306 user@<server> -N
```

Then, on the laptop, with `DATABASE_URL` pointed at `127.0.0.1:3307/clearwood_prod` **for that one
command only**:

```bash
DATABASE_URL="mysql://clearwood_app:PASSWORD@127.0.0.1:3307/clearwood_prod" \
  npx prisma migrate deploy
```

Measured: a schema deploy over the tunnel takes ~128 s, a structural seed ~270 s. Both are
round-trip bound. **Prefer running them on the server**, where the same work is near-instant.

`prisma migrate dev` does **not** work against production: `clearwood_app` cannot create the shadow
database Prisma needs. Use `migrate deploy`.

The test suite refuses to run against anything but `127.0.0.1:3306` or `localhost:3306`, and
refuses the database named `clearwood_prod` outright — it creates and drops databases.

---

## 9. Deploying a new release

```bash
cd /srv/clearwood
git pull --ff-only
npm ci
npm run build              # also writes backend/dist/release.json: "[build] release 0.1.0+<commit>"
cd backend
npm run check:production
npm run db:deploy          # the release's migrations, before the new code (docs/DB_MIGRATION_PLAN.md)
npm run preflight          # PASS  cache keys carry the release (A-180) — 0.1.0+<commit> (stamped by npm run build)
cd ..
pm2 reload infra/ecosystem.config.cjs
pm2 logs clearwood-api --lines 200 | grep 'cache release'    # the new release, on every worker
```

Run the migrations before the reload only when the release's sections in
`docs/DB_MIGRATION_PLAN.md` call them additive and online-safe (Phase 3's all are): the old workers
keep serving on the new schema until the reload. A section that says otherwise gives its own order.

**Every deploy reads a fresh cache (A-180).** Redis outlives the deploy, so every cache entry's key
ends with the release that wrote it (`cw:cat:tree:all@0.1.0+54629f4b7f47`) and a release reads only
its own entries: an answer the previous code cached is never served in a shape the new code - or the
storefront and the admin - do not expect. The release is the backend version and the commit that
`npm run build` stamped into `backend/dist/release.json` (`npm run job` runs from source and reads
the same pair from the checkout). It is one value for every worker of a deploy, never per process,
so the workers share one cache. An edit still reaches every release's entries - during
`pm2 reload` the old and new workers serve side by side - and the rate-limit counters and view
windows carry no release, so a deploy resets neither. The previous release's entries expire by
their TTL (300 s with the defaults). With `NODE_ENV=production` the Redis cache refuses to start on
a build it cannot name (no stamp, no git checkout, no `APP_RELEASE`); `npm run preflight` says so
first.

To name a release yourself, set `APP_RELEASE` (letters, digits, `.`, `_`, `+`, `-`) in the deploy
command - never as a fixed value in `backend/.env`, where every later deploy would share it:

```bash
APP_RELEASE="$(git rev-parse --short=12 HEAD)-$(date +%Y%m%d%H%M)" \
  pm2 reload infra/ecosystem.config.cjs --update-env
```

---

## What is deliberately not configured

| Not configured  | Status                                                                                                                                                                                                                        |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Nginx, TLS, DNS | the domain is not available yet; the app is loopback-only until then                                                                                                                                                          |
| Razorpay        | ON HOLD. `PAYMENT_DRIVER=mock`; the live driver also needs `RAZORPAY_ENABLED=true`. In production the mock refuses every signature and checkout offers cash on delivery only                                                  |
| SMTP            | `MAIL_DRIVER=log` — mail is not sent; in production only the recipient (masked), subject and size are logged, never the body                                                                                                  |
| SMS / OTP       | `OTP_DRIVER=log` — the code is logged in development only; in production it is neither texted nor logged                                                                                                                      |
| Shiprocket      | ON HOLD and **UNVERIFIED**. `SHIPPING_DRIVER=manual`; Shiprocket is used only with `SHIPROCKET_ENABLED=true`, its credentials and `SHIPPING_PROVIDER_VERIFIED=true`, otherwise it falls back to manual with a startup warning |
| Demo catalog    | production is seeded **structural only**; the homepage has zero blocks by design                                                                                                                                              |

`npm run preflight` reports every stub in use, so this table cannot quietly go stale.
