import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

import express from 'express';
import rateLimit from 'express-rate-limit';
import type { Redis } from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { RELEASE_SHARED_PREFIXES } from '../src/drivers/cache/cache.driver';
import { RedisCacheDriver } from '../src/drivers/cache/redis.cache';
import { closeRedisClient, createRedisClient } from '../src/drivers/cache/redis.connection';
import { RedisRateLimitStore } from '../src/middleware/rateLimitStore';

/**
 * Prompt 2 — the cache and the rate-limit store against a REAL Redis, including a second OS
 * process standing in for a second PM2 worker.
 *
 * Runs only when CLEARWOOD_TEST_REDIS_URL is set (e.g. redis://127.0.0.1:6380) and refuses any
 * host but this machine. Every key carries a per-run prefix and is removed afterwards; nothing
 * here ever flushes a database.
 */

const redisUrl = process.env.CLEARWOOD_TEST_REDIS_URL;
const backendRoot = path.resolve(__dirname, '..');
const tsxCli = path.resolve(backendRoot, '..', 'node_modules', 'tsx', 'dist', 'cli.mjs');
const runPrefix = `cwtest-${randomBytes(4).toString('hex')}:`;
/** The release every driver here runs, unless a test plays a deploy (A-180). */
const RELEASE = '1.0.0+test';

function assertLocal(url: string): void {
  const host = new URL(url).hostname;
  if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(host)) {
    throw new Error(`Refusing to run Redis tests against ${host}: localhost only.`);
  }
}

function connect(name: string): Redis {
  return createRedisClient(
    { REDIS_URL: redisUrl!, REDIS_CONNECT_TIMEOUT_MS: 5_000, REDIS_COMMAND_TIMEOUT_MS: 5_000 },
    name,
  );
}

async function ready(client: Redis): Promise<void> {
  if (client.status === 'ready') return;
  await new Promise<void>((resolve) => client.once('ready', () => resolve()));
}

const drivers = new Map<string, RedisCacheDriver>();

/** One driver per connection, prefix and release, as in production (one per process). */
function cacheOn(client: Redis, keyPrefix = runPrefix, release = RELEASE): RedisCacheDriver {
  const id = `${client.options.connectionName}|${keyPrefix}|${release}`;
  let driver = drivers.get(id);
  if (!driver) {
    driver = new RedisCacheDriver(client, {
      keyPrefix,
      release,
      sharedPrefixes: RELEASE_SHARED_PREFIXES,
      maxValueBytes: 64 * 1024,
      onClose: async () => undefined,
    });
    drivers.set(id, driver);
  }
  return driver;
}

/** The Redis key a driver keeps `key` under (A-180: it ends with the release). */
function stored(key: string, keyPrefix = runPrefix, release = RELEASE): string {
  return `${keyPrefix}${key}@${release}`;
}

async function keysUnder(client: Redis, prefix: string): Promise<string[]> {
  const found: string[] = [];
  let cursor = '0';
  do {
    const [next, keys] = await client.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 500);
    cursor = next;
    found.push(...keys);
  } while (cursor !== '0');
  return found.sort();
}

/** Runs `body` in a separate Node process with its own Redis connection: a second worker. */
function inAnotherProcess(body: string): string {
  const script = `
    (async () => {
      const { createRedisClient, closeRedisClient } = await import('./src/drivers/cache/redis.connection');
      const { RedisCacheDriver } = await import('./src/drivers/cache/redis.cache');
      const { RedisRateLimitStore } = await import('./src/middleware/rateLimitStore');
      const client = createRedisClient(
        { REDIS_URL: process.env.CW_REDIS, REDIS_CONNECT_TIMEOUT_MS: 5000, REDIS_COMMAND_TIMEOUT_MS: 5000 },
        'cw-test-other-process',
      );
      await new Promise((resolve) => client.once('ready', resolve));
      const cache = new RedisCacheDriver(client, {
        keyPrefix: process.env.CW_PREFIX, release: process.env.CW_RELEASE,
        maxValueBytes: 65536, onClose: async () => undefined,
      });
      ${body}
      await closeRedisClient(client);
    })().catch((error) => { console.error(error); process.exit(1); });
  `;

  return execFileSync(process.execPath, [tsxCli, '-e', script], {
    cwd: backendRoot,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      CW_REDIS: redisUrl,
      CW_PREFIX: runPrefix,
      CW_RELEASE: RELEASE,
    },
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: 60_000,
  });
}

describe.skipIf(!redisUrl)('Redis integration (real server)', () => {
  let a: Redis;
  let b: Redis;

  beforeAll(async () => {
    assertLocal(redisUrl!);
    a = connect('cw-test-worker-a');
    b = connect('cw-test-worker-b');
    await Promise.all([ready(a), ready(b)]);
  });

  afterAll(async () => {
    if (!a) return;
    const leftovers = await keysUnder(a, runPrefix);
    if (leftovers.length > 0) await a.unlink(...leftovers);
    await Promise.all([closeRedisClient(a), closeRedisClient(b)]);
  });

  describe('RedisCacheDriver', () => {
    it('round-trips JSON and applies the TTL with SET EX', async () => {
      const cache = cacheOn(a);
      await cache.set('sf:pdp:kabir', { name: 'Kabir', pricePaise: 4_999_900 }, 30);

      expect(await cache.get('sf:pdp:kabir')).toEqual({ name: 'Kabir', pricePaise: 4_999_900 });
      const ttl = await a.pttl(stored('sf:pdp:kabir'));
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(30_000);
    });

    it('caps a huge TTL at a day and stores nothing for ttl <= 0 or an oversized value', async () => {
      const cache = cacheOn(a);
      await cache.set('ttl:huge', 1, 10_000_000);
      await cache.set('ttl:zero', 1, 0);
      await cache.set('ttl:big', 'x'.repeat(128 * 1024), 60);

      const huge = await a.ttl(stored('ttl:huge'));
      expect(huge).toBeGreaterThan(0);
      expect(huge).toBeLessThanOrEqual(86_400);
      expect(await a.exists(stored('ttl:zero'), stored('ttl:big'))).toBe(0);
    });

    it('treats a malformed entry as a miss and removes it', async () => {
      const cache = cacheOn(a);
      await a.set(stored('settings:public:all'), '{"half":', 'EX', 60);

      expect(await cache.get('settings:public:all')).toBeNull();
      expect(await a.exists(stored('settings:public:all'))).toBe(0);
    });

    it('drops one namespace only, literally, and never touches another prefix', async () => {
      const mine = cacheOn(a);
      const otherApp = cacheOn(a, `${runPrefix}other:`);

      await mine.set('sf:pdp:1', 1, 60);
      await mine.set('sf:pdp:2', 1, 60);
      await mine.set('sf:list:1', 1, 60);
      await mine.set('sf:sugg:so*:1', 1, 60);
      await mine.set('sf:sugg:sofa:1', 1, 60);
      await otherApp.set('sf:pdp:1', 1, 60);

      await mine.delByPrefix('sf:pdp:');
      await mine.delByPrefix('sf:sugg:so*:');

      expect(await mine.get('sf:pdp:1')).toBeNull();
      expect(await mine.get('sf:pdp:2')).toBeNull();
      expect(await mine.get('sf:list:1')).toBe(1);
      expect(await mine.get('sf:sugg:so*:1')).toBeNull();
      // A glob `*` in the prefix must not have matched "sofa".
      expect(await mine.get('sf:sugg:sofa:1')).toBe(1);
      expect(await otherApp.get('sf:pdp:1')).toBe(1);
    });

    it('sweeps the prefixes of one edit in a single SCAN pass', async () => {
      const cache = cacheOn(a);
      await cache.set('prod:1', 1, 60);
      await cache.set('sf:pdp:1', 1, 60);
      const scan = vi.spyOn(a, 'scan');

      await Promise.all([
        cache.delByPrefix('prod:'),
        cache.delByPrefix('sf:pdp:'),
        cache.delByPrefix('sf:list:'),
      ]);

      const passes = scan.mock.calls.filter((call) => call[0] === '0');
      scan.mockRestore();
      expect(passes).toHaveLength(1);
      expect(await cache.get('prod:1')).toBeNull();
      expect(await cache.get('sf:pdp:1')).toBeNull();
    });

    it('collapses concurrent misses in one process onto a single producer call', async () => {
      const cache = cacheOn(a);
      const producer = vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return { built: true };
      });

      await Promise.all(Array.from({ length: 10 }, () => cache.wrap('hot:key', 60, producer)));
      expect(producer).toHaveBeenCalledTimes(1);
      expect(await cache.get('hot:key')).toEqual({ built: true });
    });

    it('shares invalidation between two connections (two workers in one process)', async () => {
      const workerA = cacheOn(a);
      const workerB = cacheOn(b);

      await workerA.set('sf:pdp:shared', { name: 'before' }, 120);
      expect(await workerB.get('sf:pdp:shared')).toEqual({ name: 'before' });

      await workerB.delByPrefix('sf:pdp:');

      expect(await workerA.get('sf:pdp:shared')).toBeNull();
    });

    it('never caches a read that began before another worker invalidated it', async () => {
      const workerA = cacheOn(a);
      const workerB = cacheOn(b);
      let finish!: (value: { name: string }) => void;
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });

      const racing = workerA.wrap('sf:pdp:race', 120, () => {
        markStarted();
        return new Promise<{ name: string }>((resolve) => {
          finish = resolve;
        });
      });
      await started;
      await workerB.delByPrefix('sf:pdp:');
      finish({ name: 'stale' });

      expect(await racing).toEqual({ name: 'stale' });
      expect(await a.exists(stored('sf:pdp:race'))).toBe(0);

      await workerA.wrap('sf:pdp:race', 120, async () => ({ name: 'fresh' }));
      expect(await workerB.get('sf:pdp:race')).toEqual({ name: 'fresh' });
    });

    it('shares invalidation with a separate OS process', async () => {
      const cache = cacheOn(a);
      await cache.set('sf:pdp:cross', { name: 'before' }, 120);
      await cache.set('sf:list:cross', { keep: true }, 120);

      inAnotherProcess(`await cache.delByPrefix('sf:pdp:');`);

      expect(await cache.get('sf:pdp:cross')).toBeNull();
      expect(await cache.get('sf:list:cross')).toEqual({ keep: true });
    }, 60_000);

    it('reads a value written by a separate OS process', async () => {
      inAnotherProcess(`await cache.set('sf:set:v1', { defaultPageSize: 24 }, 120);`);
      expect(await cacheOn(a).get('sf:set:v1')).toEqual({ defaultPageSize: 24 });
    }, 60_000);

    it('reports up to the readiness probe', async () => {
      expect(await cacheOn(a).ping()).toBe(true);
    });
  });

  describe("a deploy never serves the previous release's entries (A-180)", () => {
    // Two releases side by side, as during `pm2 reload`: the old release's workers still serve.
    const PREVIOUS = '1.0.0+aaaaaaaaaaaa';
    const NEXT = '1.0.1+bbbbbbbbbbbb';

    it('reads only what its own release cached, and an edit from either release drops both', async () => {
      const previous = cacheOn(a, runPrefix, PREVIOUS);
      const next = cacheOn(b, runPrefix, NEXT);

      await previous.set('cat:tree:all', { shape: 'without listingCount' }, 300);
      expect(await next.get('cat:tree:all')).toBeNull();
      expect(
        await next.wrap('cat:tree:all', 300, async () => ({ shape: 'with listingCount' })),
      ).toEqual({ shape: 'with listingCount' });
      expect(await next.get('cat:tree:all')).toEqual({ shape: 'with listingCount' });
      expect(await previous.get('cat:tree:all')).toEqual({ shape: 'without listingCount' });
      expect(
        await a.exists(
          stored('cat:tree:all', runPrefix, PREVIOUS),
          stored('cat:tree:all', runPrefix, NEXT),
        ),
      ).toBe(2);

      await previous.delByPrefix('cat:tree:');

      expect(
        await a.exists(
          stored('cat:tree:all', runPrefix, PREVIOUS),
          stored('cat:tree:all', runPrefix, NEXT),
        ),
      ).toBe(0);
      expect(await next.get('cat:tree:all')).toBeNull();
    });

    it('shares one invalidation epoch: an edit by the old release stops a stale write by the new', async () => {
      const previous = cacheOn(a, runPrefix, PREVIOUS);
      const next = cacheOn(b, runPrefix, NEXT);
      let finish!: (value: string) => void;
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });

      const building = next.wrap('sf:pdp:epoch', 120, () => {
        markStarted();
        return new Promise<string>((resolve) => {
          finish = resolve;
        });
      });
      await started;
      await previous.delByPrefix('sf:pdp:');
      finish('stale');

      expect(await building).toBe('stale');
      expect(await a.exists(stored('sf:pdp:epoch', runPrefix, NEXT))).toBe(0);

      await next.wrap('sf:pdp:epoch', 120, async () => 'fresh');
      expect(await a.exists(stored('sf:pdp:epoch', runPrefix, NEXT))).toBe(1);
    });

    it('keeps one view window for every release, so a deploy does not count a view twice', async () => {
      const previous = cacheOn(a, runPrefix, PREVIOUS);
      const next = cacheOn(b, runPrefix, NEXT);

      await previous.set('sf:view:session-1:product-1', 1, 60);

      expect(await next.get('sf:view:session-1:product-1')).toBe(1);
      expect(await a.exists(`${runPrefix}sf:view:session-1:product-1`)).toBe(1);
    });
  });

  describe('RedisRateLimitStore', () => {
    const windowMs = 60_000;
    const init = (store: RedisRateLimitStore) =>
      store.init({ windowMs } as Parameters<RedisRateLimitStore['init']>[0]);

    it('counts hits from two workers against one limit and bounds the counter by the window', async () => {
      const prefix = `${runPrefix}rl:two-workers:`;
      const workerA = new RedisRateLimitStore(a, prefix);
      const workerB = new RedisRateLimitStore(b, prefix);
      init(workerA);
      init(workerB);

      expect((await workerA.increment('198.51.100.7')).totalHits).toBe(1);
      expect((await workerB.increment('198.51.100.7')).totalHits).toBe(2);
      expect((await workerA.increment('198.51.100.7')).totalHits).toBe(3);

      const ttl = await a.pttl(`${prefix}198.51.100.7`);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(windowMs);
    });

    it('counts hits from a separate OS process against the same limit', async () => {
      const prefix = `${runPrefix}rl:cross-process:`;
      const output = inAnotherProcess(`
        const store = new RedisRateLimitStore(client, process.env.CW_PREFIX + 'rl:cross-process:');
        store.init({ windowMs: ${windowMs} });
        let info;
        for (let i = 0; i < 3; i += 1) info = await store.increment('198.51.100.8');
        console.log(JSON.stringify({ totalHits: info.totalHits }));
      `);
      expect(output).toContain('"totalHits":3');

      const store = new RedisRateLimitStore(a, prefix);
      init(store);
      expect((await store.increment('198.51.100.8')).totalHits).toBe(4);
    }, 60_000);

    it('makes express-rate-limit refuse the request that crosses the shared limit', async () => {
      const prefix = `${runPrefix}rl:http:`;
      const worker = (client: Redis) => {
        const app = express();
        app.use(
          rateLimit({
            windowMs,
            limit: 3,
            standardHeaders: 'draft-7',
            legacyHeaders: false,
            store: new RedisRateLimitStore(client, prefix),
            keyGenerator: () => 'same-client',
          }),
        );
        app.get('/', (_req, res) => {
          res.json({ ok: true });
        });
        return app;
      };
      const workerA = worker(a);
      const workerB = worker(b);

      const statuses = [];
      for (const app of [workerA, workerB, workerA, workerB]) {
        statuses.push((await request(app).get('/')).status);
      }
      expect(statuses).toEqual([200, 200, 200, 429]);
    });

    it('never creates a counter on decrement and removes it on reset', async () => {
      const prefix = `${runPrefix}rl:housekeeping:`;
      const store = new RedisRateLimitStore(a, prefix);
      init(store);

      await store.decrement('never-seen');
      expect(await a.exists(`${prefix}never-seen`)).toBe(0);

      await store.increment('seen');
      await store.increment('seen');
      await store.decrement('seen');
      expect(await a.get(`${prefix}seen`)).toBe('1');

      await store.resetKey('seen');
      expect(await a.exists(`${prefix}seen`)).toBe(0);
    });
  });

  describe('every key expires, and Redis never evicts (A-176)', () => {
    it('leaves no key without a TTL, the invalidation epoch included', async () => {
      const prefix = `${runPrefix}ttl:`;
      const cache = cacheOn(a, prefix);
      await cache.set('sf:pdp:a', { a: 1 }, 30);
      await cache.wrap('cat:tree:all', 60, async () => ['tree']);
      await cache.del('sf:pdp:a');
      await cache.delByPrefix('cat:');
      await cache.wrap('cat:tree:all', 60, async () => ['tree, again']);

      const store = new RedisRateLimitStore(a, `${prefix}rl:auth:customer-login:`);
      store.init({ windowMs: 60_000 } as Parameters<RedisRateLimitStore['init']>[0]);
      await store.increment('198.51.100.9');

      const keys = await keysUnder(a, prefix);
      // G1: every family is there to be checked - cache entries, the epoch and a counter.
      expect(keys).toEqual(
        expect.arrayContaining([
          `${prefix}!epoch`,
          stored('cat:tree:all', prefix),
          `${prefix}rl:auth:customer-login:198.51.100.9`,
        ]),
      );
      const ttls = await Promise.all(keys.map(async (key) => [key, await a.pttl(key)] as const));
      expect(ttls.filter(([, ttl]) => ttl <= 0)).toEqual([]);
      expect(await a.pttl(`${prefix}!epoch`)).toBeLessThanOrEqual(86_400_000);
    });

    it('still refuses a value built before an invalidation, whatever became of the epoch', async () => {
      const prefix = `${runPrefix}ttl-guard:`;
      const cache = cacheOn(a, prefix);
      await cache.delByPrefix('sf:');

      // A builder reads the epoch, the epoch expires, an invalidation lands: no stale write. A
      // counter would have come back as the same number (ABA) and let it through.
      let started = false;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const building = cache.wrap('sf:pdp:x', 60, async () => {
        started = true;
        await gate;
        return 'stale';
      });
      await vi.waitFor(() => expect(started).toBe(true));
      await a.unlink(`${prefix}!epoch`);
      await cache.delByPrefix('sf:');
      release();

      expect(await building).toBe('stale');
      expect(await a.exists(stored('sf:pdp:x', prefix))).toBe(0);
    });

    function preflightWith(env: NodeJS.ProcessEnv): string {
      try {
        return execFileSync('npx', ['tsx', 'scripts/preflight.ts'], {
          cwd: backendRoot,
          env: { ...process.env, CACHE_DRIVER: 'redis', REDIS_URL: redisUrl, ...env },
          encoding: 'utf8',
          shell: true,
        });
      } catch (error) {
        const failure = error as { stdout?: string; stderr?: string };
        return `${failure.stdout ?? ''}${failure.stderr ?? ''}`;
      }
    }

    const policyLine = (output: string) =>
      output.split(/\r?\n/).find((line) => line.includes('redis never evicts'));

    it('npm run preflight refuses an evicting policy in production and accepts noeviction', async () => {
      const [, original = 'noeviction'] = (await a.config('GET', 'maxmemory-policy')) as string[];

      try {
        await a.config('SET', 'maxmemory-policy', 'allkeys-lru');
        expect(policyLine(preflightWith({ NODE_ENV: 'production' }))).toMatch(
          /^FAIL .*allkeys-lru; set maxmemory-policy noeviction/,
        );
        // Elsewhere it is reported, not refused, so a development stack still starts.
        expect(policyLine(preflightWith({ NODE_ENV: 'development' }))).toMatch(
          /^PASS .*allkeys-lru \(refused in production\)/,
        );

        await a.config('SET', 'maxmemory-policy', 'noeviction');
        expect(policyLine(preflightWith({ NODE_ENV: 'production' }))).toMatch(
          /^PASS .*maxmemory \d+ bytes/,
        );
      } finally {
        await a.config('SET', 'maxmemory-policy', original);
      }
    }, 180_000);
  });
});
