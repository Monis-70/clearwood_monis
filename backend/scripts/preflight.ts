import { readFileSync } from 'node:fs';
import path from 'node:path';

import dotenv from 'dotenv';
import { Redis } from 'ioredis';
import mysql from 'mysql2/promise';

import { RELEASE_PATTERN, RELEASE_STAMP_NAME, resolveRelease } from '../src/config/buildIdentity';
import {
  DEVELOPMENT_ONLY_FLAGS,
  findPreflightSecretProblems,
  readExamplePlaceholders,
} from '../src/config/productionSecrets';
import { CASE_SENSITIVE_COLLATION, compareWithRegister } from '../src/db/caseSensitiveColumns';

/**
 * `npm run preflight` — everything a deployer should confirm before starting the process.
 *
 * One pass/fail list, every failure named at once. A check that stops at the first problem makes
 * the deployer do five round trips to find five things.
 *
 * KEY NAMES ONLY. Never a value, not even masked, and never a connection string.
 */

const backendRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(backendRoot, '..');

dotenv.config({ path: path.join(backendRoot, '.env') });

interface Check {
  name: string;
  ok: boolean;
  detail?: string;
}

const checks: Check[] = [];
const record = (name: string, ok: boolean, detail?: string): void => {
  checks.push(detail === undefined ? { name, ok } : { name, ok, detail });
};

/* ------------------------------------------------------------------ node */

function satisfies(version: string, range: string): boolean {
  const wanted = /(\d+)/.exec(range)?.[1];
  const actual = /(\d+)/.exec(version.replace(/^v/, ''))?.[1];

  return wanted !== undefined && actual !== undefined && Number(actual) >= Number(wanted);
}

const engines = (
  JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
    engines?: { node?: string };
  }
).engines;

if (engines?.node) {
  record(
    `node ${process.version} satisfies engines.node "${engines.node}"`,
    satisfies(process.version, engines.node),
  );
} else {
  record('package.json declares engines.node', false, 'no engines field to check against');
}

/* ------------------------------------------------------------------- env */

const placeholders = readExamplePlaceholders(path.join(backendRoot, '.env.example'));
const declaredKeys = [...placeholders.keys()];

record('.env.example was readable', declaredKeys.length > 0, `${declaredKeys.length} keys`);

const missing = declaredKeys.filter((key) => {
  const value = process.env[key];
  return value === undefined || value === '';
});

// Blank is legitimate for the handful that mean "use the default"; report rather than fail.
record(
  'every key in .env.example is present in .env',
  missing.length === 0,
  missing.length === 0 ? undefined : `not set: ${missing.join(', ')}`,
);

const unsafe = findPreflightSecretProblems(process.env, placeholders);
const switchesOn = DEVELOPMENT_ONLY_FLAGS.filter((key) => process.env[key] === 'true');

record(
  'no guarded secret still holds its .env.example placeholder',
  unsafe.length === 0,
  unsafe.length > 0
    ? unsafe.map((problem) => problem.key).join(', ')
    : switchesOn.length > 0
      ? `development switches on (refused only for production): ${switchesOn.join(', ')}`
      : undefined,
);

/* --------------------------------------------------------------- drivers */

const STUBS: Record<string, string[]> = {
  PAYMENT_DRIVER: ['mock'],
  MAIL_DRIVER: ['log'],
  OTP_DRIVER: ['log'],
  SHIPPING_DRIVER: ['manual'],
  CACHE_DRIVER: ['memory'],
  STORAGE_DRIVER: ['local'],
  SEARCH_DRIVER: [],
};

const stubbed: string[] = [];

for (const [key, stubValues] of Object.entries(STUBS)) {
  const value = process.env[key] ?? '(unset)';
  if (stubValues.includes(value)) stubbed.push(`${key}=${value}`);
}

// Not a failure: stubs are deliberate right now. The deployer simply must know.
record(
  'selected drivers',
  true,
  stubbed.length === 0 ? 'none stubbed' : `STUBS IN USE — ${stubbed.join(', ')}`,
);

/* -------------------------------------------------------------- database */

async function checkDatabase(): Promise<void> {
  const url = process.env.DATABASE_URL;

  if (!url) {
    record('DATABASE_URL is set', false);
    return;
  }

  let parsed: URL;

  try {
    parsed = new URL(url);
  } catch {
    record('DATABASE_URL parses', false);
    return;
  }

  // The host and port only. The rest of the URL never appears in output.
  const where = `${parsed.hostname}:${parsed.port || 3306}`;
  let connection: mysql.Connection | undefined;

  try {
    connection = await mysql.createConnection({
      host: parsed.hostname,
      port: Number(parsed.port || 3306),
      user: decodeURIComponent(parsed.username),
      password: decodeURIComponent(parsed.password),
      database: parsed.pathname.replace(/^\//, ''),
      connectTimeout: 10_000,
    });

    record(`the database at ${where} is reachable`, true);

    const [tables] = await connection.query<mysql.RowDataPacket[]>(
      "SELECT COUNT(*) n FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE'",
    );
    const tableCount = Number(tables[0]!.n);
    record('the schema is present', tableCount >= 108, `${tableCount} tables`);

    const [ledger] = await connection.query<mysql.RowDataPacket[]>(
      "SELECT COUNT(*) n FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = '_prisma_migrations'",
    );

    if (Number(ledger[0]!.n) === 0) {
      record('the migration ledger exists', false, 'no _prisma_migrations table');
      return;
    }

    const [rows] = await connection.query<mysql.RowDataPacket[]>(
      'SELECT COUNT(*) total, SUM(finished_at IS NULL) pending, SUM(rolled_back_at IS NOT NULL) rolled FROM `_prisma_migrations`',
    );

    const total = Number(rows[0]!.total);
    const pending = Number(rows[0]!.pending ?? 0);
    const rolled = Number(rows[0]!.rolled ?? 0);

    record(
      'every migration is applied and none rolled back',
      total > 0 && pending === 0 && rolled === 0,
      `${total} applied, ${pending} unfinished, ${rolled} rolled back`,
    );

    // The collation contract (PROJECT_CONTEXT §38): exactly the registered columns are
    // byte-compared. A bare count passes a database that lost one column and gained another.
    const [collated] = await connection.query<mysql.RowDataPacket[]>(
      'SELECT TABLE_NAME AS t, COLUMN_NAME AS c FROM information_schema.columns WHERE table_schema = DATABASE() AND collation_name = ?',
      [CASE_SENSITIVE_COLLATION],
    );
    const binary = collated.map((row) => `${String(row.t)}.${String(row.c)}`);
    const { notBinary, unregistered } = compareWithRegister(binary);

    record(
      `case-sensitive columns are collated ${CASE_SENSITIVE_COLLATION}`,
      notBinary.length === 0 && unregistered.length === 0,
      [
        `${binary.length} columns`,
        ...(notBinary.length > 0
          ? [`registered but not ${CASE_SENSITIVE_COLLATION}: ${notBinary.join(', ')}`]
          : []),
        ...(unregistered.length > 0 ? [`not in the register: ${unregistered.join(', ')}`] : []),
      ].join('; '),
    );
  } catch (error) {
    // The message can carry the host but never the credentials.
    record(
      `the database at ${where} is reachable`,
      false,
      (error as { code?: string }).code ?? 'connection failed',
    );
  } finally {
    await connection?.end();
  }
}

/* ----------------------------------------------------------------- redis */

/**
 * A-176 — Redis holds the rate-limit counters as well as the cache, so it must never evict: under
 * an LRU policy a full Redis drops counters and every limit silently resets. Every key the API
 * writes expires instead (docs/SYSTEM_DESIGN.md §5). Production refuses any other policy; other
 * environments are told what production would say.
 */
async function checkRedis(): Promise<void> {
  if (process.env.CACHE_DRIVER !== 'redis') return;

  const url = process.env.REDIS_URL;
  if (!url) {
    record('REDIS_URL is set (CACHE_DRIVER=redis)', false);
    return;
  }

  let where: string;
  try {
    const parsed = new URL(url);
    where = `${parsed.hostname}:${parsed.port || 6379}`;
  } catch {
    record('REDIS_URL parses', false);
    return;
  }

  const client = new Redis(url, {
    lazyConnect: true,
    connectTimeout: 5_000,
    maxRetriesPerRequest: 0,
    enableOfflineQueue: false,
    retryStrategy: () => null,
  });
  // A refused connection is reported below; it must not also crash the process.
  client.on('error', () => undefined);

  try {
    await client.connect();
    record(`redis at ${where} is reachable`, true);
  } catch (error) {
    record(
      `redis at ${where} is reachable`,
      false,
      (error as { code?: string }).code ?? 'connection failed',
    );
    client.disconnect();
    return;
  }

  const production = process.env.NODE_ENV === 'production';
  const name = 'redis never evicts (maxmemory-policy noeviction)';
  try {
    const [, policy = ''] = (await client.config('GET', 'maxmemory-policy')) as string[];
    const [, maxmemory = '0'] = (await client.config('GET', 'maxmemory')) as string[];
    const ok = policy === 'noeviction';
    record(
      name,
      ok || !production,
      ok
        ? `maxmemory ${maxmemory} bytes`
        : `${policy}${production ? '' : ' (refused in production)'}; set maxmemory-policy noeviction`,
    );
  } catch (error) {
    record(
      name,
      !production,
      `could not read it (${(error as Error).message.split('\n')[0]}): allow CONFIG GET or check it by hand`,
    );
  } finally {
    client.disconnect();
  }
}

/* --------------------------------------------------------------- release */

const RELEASE_FROM = {
  APP_RELEASE: 'APP_RELEASE',
  build: 'stamped by npm run build',
  checkout: 'read from the git checkout: no build stamp',
  version: 'the version alone: every deploy would share it',
} as const;

/**
 * A-180 — the release every cache key of the deployed build ends with, worked out exactly as the
 * compiled server will: APP_RELEASE, else dist/release.json, else the checkout. Production refuses
 * a build it cannot name, and a malformed APP_RELEASE (the server would not start).
 */
function checkRelease(): void {
  if (process.env.CACHE_DRIVER !== 'redis') return;

  const name = 'cache keys carry the release (A-180)';
  const appRelease = process.env.APP_RELEASE || undefined;
  if (appRelease !== undefined && !RELEASE_PATTERN.test(appRelease)) {
    record(name, false, 'APP_RELEASE: letters, digits, ".", "_", "+" or "-", at most 64');
    return;
  }

  const { version = '0.0.0' } = JSON.parse(
    readFileSync(path.join(backendRoot, 'package.json'), 'utf8'),
  ) as { version?: string };
  try {
    const release = resolveRelease({
      appRelease,
      stampFile: path.join(backendRoot, 'dist', RELEASE_STAMP_NAME),
      checkoutDir: backendRoot,
      version,
      production: process.env.NODE_ENV === 'production',
    });
    record(name, true, `${release.value} (${RELEASE_FROM[release.source]})`);
  } catch (error) {
    record(name, false, (error as Error).message);
  }
}

async function main(): Promise<void> {
  await checkDatabase();
  await checkRedis();
  checkRelease();

  const width = Math.max(...checks.map((check) => check.name.length));

  for (const check of checks) {
    const status = check.ok ? 'PASS' : 'FAIL';
    console.log(
      `${status}  ${check.name.padEnd(width)}${check.detail ? `  — ${check.detail}` : ''}`,
    );
  }

  const failed = checks.filter((check) => !check.ok);

  console.log(
    failed.length === 0
      ? `\nAll ${checks.length} checks passed.`
      : `\n${failed.length} of ${checks.length} checks FAILED: ${failed.map((check) => check.name).join('; ')}`,
  );

  process.exit(failed.length === 0 ? 0 : 1);
}

void main();
