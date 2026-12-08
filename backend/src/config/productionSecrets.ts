import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import {
  MOCK_KEY_ID,
  MOCK_KEY_SECRET,
  MOCK_WEBHOOK_SECRET,
} from '../drivers/payment/mock.credentials';

import { isExactOrigin, isLocalOrigin, originList } from './origins';

/**
 * Production refuses to boot while a secret is still the value shipped in `.env.example`.
 *
 * Several secrets are knowingly placeholders during development, which is fine, and catastrophic
 * in production. A note in a document will not survive the next six prompts, so the process simply
 * does not start.
 *
 * The placeholder list is DERIVED from `.env.example` rather than typed out a second time. A
 * second hardcoded copy would drift, and the copy that drifts is always the one doing the
 * checking.
 *
 * It names EVERY offending key at once. Someone fixing this at two in the morning needs the list,
 * not the first item of it. It prints key NAMES only - never a value, not even masked.
 */

/** Every key that must not still hold its shipped placeholder in production. */
export const GUARDED_SECRETS = [
  'JWT_ACCESS_SECRET',
  'JWT_REFRESH_SECRET',
  'ADMIN_JWT_ACCESS_SECRET',
  'ADMIN_JWT_REFRESH_SECRET',
  'CART_COOKIE_SECRET',
  'MEDIA_SIGNING_SECRET',
  'ADMIN_SEED_PASSWORD',
  'ADMIN_SEED_EMAIL',
] as const;

/**
 * Secrets that may be left unset, but are held to the same rules once set: BC-5's token lets a
 * request past the global rate limit, so a shipped or short value would be a hole, not a default.
 */
export const OPTIONAL_GUARDED_SECRETS = ['INTERNAL_SSR_TOKEN'] as const;

/**
 * Development switches production must never run with (BC-28: the outbox publishes tokens;
 * SEED_DEMO: production is seeded structural only).
 */
export const DEVELOPMENT_ONLY_FLAGS = [
  'DEV_OUTBOX_ENABLED',
  'JOBS_IN_PROCESS',
  'OTP_DEV_CODE_ENABLED',
  'SEED_DEMO',
] as const;

/** Protections production must never run without (A-068: one typo must not switch CSRF off). */
export const PRODUCTION_REQUIRED_FLAGS = ['CSRF_ENABLED'] as const;
/** A-089: drivers production must never run with - the mock courier moves no parcel. */
export const DEVELOPMENT_ONLY_DRIVERS = [{ key: 'SHIPPING_DRIVER', value: 'mock' }] as const;

/**
 * D4 (Phase 3) - Razorpay switched on (`RAZORPAY_ENABLED=true`) needs its key pair and its webhook
 * secret, and never the mock driver's committed ones: production refuses to boot rather than run
 * with no online payment, or with webhooks anybody could sign. Razorpay issues the key pair; the
 * webhook secret is the owner's own choice, so it is held to the app's own length.
 */
export const RAZORPAY_SECRETS = [
  'RAZORPAY_KEY_ID',
  'RAZORPAY_KEY_SECRET',
  'RAZORPAY_WEBHOOK_SECRET',
] as const;

const COMMITTED_RAZORPAY_VALUES: readonly string[] = [
  MOCK_KEY_ID,
  MOCK_KEY_SECRET,
  MOCK_WEBHOOK_SECRET,
];

/** Short enough that swapping a placeholder for "abc" does not pass. */
const MINIMUM_LENGTH: Record<string, number> = {
  ADMIN_SEED_EMAIL: 6,
  ADMIN_SEED_PASSWORD: 12,
  // An identifier, not a secret: it only has to be there.
  RAZORPAY_KEY_ID: 1,
  RAZORPAY_KEY_SECRET: 16,
};

const DEFAULT_MINIMUM_LENGTH = 32;

export function readExamplePlaceholders(exampleFile: string): Map<string, string> {
  const placeholders = new Map<string, string>();
  if (!existsSync(exampleFile)) return placeholders;

  for (const line of readFileSync(exampleFile, 'utf8').split(/\r?\n/)) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;

    const value = match[2]!.trim().replace(/^["']|["']$/g, '');
    if (value !== '') placeholders.set(match[1]!, value);
  }

  return placeholders;
}

export interface SecretProblem {
  key: string;
  reason:
    | 'still the placeholder from .env.example'
    | 'a development value committed to this repository'
    | 'too short to be a real secret'
    | 'not set'
    | 'must be false in production'
    | 'must be true in production'
    | 'must not be mock in production'
    | 'must be production'
    | 'must list exact origins, never *'
    | 'must be https in production'
    | 'must not be a local address in production';
}

export function findPlaceholderSecrets(
  env: NodeJS.ProcessEnv,
  placeholders: Map<string, string>,
): SecretProblem[] {
  const problems: SecretProblem[] = [];

  for (const key of GUARDED_SECRETS) {
    const value = env[key];

    if (value === undefined || value === '') {
      problems.push({ key, reason: 'not set' });
      continue;
    }

    if (placeholders.get(key) === value) {
      problems.push({ key, reason: 'still the placeholder from .env.example' });
      continue;
    }

    if (value.length < (MINIMUM_LENGTH[key] ?? DEFAULT_MINIMUM_LENGTH)) {
      problems.push({ key, reason: 'too short to be a real secret' });
    }
  }

  for (const key of OPTIONAL_GUARDED_SECRETS) {
    const value = env[key];
    if (value === undefined || value === '') continue;

    if (placeholders.get(key) === value) {
      problems.push({ key, reason: 'still the placeholder from .env.example' });
    } else if (value.length < DEFAULT_MINIMUM_LENGTH) {
      problems.push({ key, reason: 'too short to be a real secret' });
    }
  }

  for (const key of DEVELOPMENT_ONLY_FLAGS) {
    if (env[key] === 'true') problems.push({ key, reason: 'must be false in production' });
  }

  // Unset keeps the protection's default (on); only an explicit other value is refused.
  for (const key of PRODUCTION_REQUIRED_FLAGS) {
    const value = env[key];
    if (value !== undefined && value !== '' && value !== 'true') {
      problems.push({ key, reason: 'must be true in production' });
    }
  }
  for (const { key, value } of DEVELOPMENT_ONLY_DRIVERS) {
    if (env[key] === value) problems.push({ key, reason: 'must not be mock in production' });
  }

  if (env.RAZORPAY_ENABLED === 'true') {
    for (const key of RAZORPAY_SECRETS) {
      const value = env[key];

      if (value === undefined || value === '') {
        problems.push({ key, reason: 'not set' });
      } else if (placeholders.get(key) === value) {
        problems.push({ key, reason: 'still the placeholder from .env.example' });
      } else if (COMMITTED_RAZORPAY_VALUES.includes(value)) {
        problems.push({ key, reason: 'a development value committed to this repository' });
      } else if (value.length < (MINIMUM_LENGTH[key] ?? DEFAULT_MINIMUM_LENGTH)) {
        problems.push({ key, reason: 'too short to be a real secret' });
      }
    }
  }

  return problems;
}

/**
 * A-021: the origin keys, in the order their problems are listed. The first and third fall back
 * to development defaults (http://localhost:7181 and :7182) when unset, so production names them.
 */
const ORIGIN_KEYS = [
  'WEB_ORIGIN',
  'WEB_ORIGINS',
  'ADMIN_ORIGIN',
  'ADMIN_ORIGINS',
  'CORS_ORIGINS',
] as const;
const REQUIRED_ORIGIN_KEYS: readonly string[] = ['WEB_ORIGIN', 'ADMIN_ORIGIN'];

/**
 * A-021: a production configuration's browser origins are public https ones - never a local
 * address, plain http or `*`. Only `npm run check:production` asks this, not the boot: until the
 * domain exists the API runs loopback-only and may be reached from a local origin.
 */
export function findOriginProblems(env: NodeJS.ProcessEnv): SecretProblem[] {
  const problems: SecretProblem[] = [];

  for (const key of ORIGIN_KEYS) {
    const origins = originList(env[key]);
    if (origins.length === 0 && REQUIRED_ORIGIN_KEYS.includes(key)) {
      problems.push({ key, reason: 'not set' });
    }

    const reasons = new Set<SecretProblem['reason']>();
    for (const origin of origins) {
      if (!isExactOrigin(origin)) {
        reasons.add('must list exact origins, never *');
        continue;
      }
      if (!origin.startsWith('https://')) reasons.add('must be https in production');
      if (isLocalOrigin(origin)) reasons.add('must not be a local address in production');
    }
    for (const reason of reasons) problems.push({ key, reason });
  }

  return problems;
}

/**
 * A-022: `npm run check:production` vets a PRODUCTION configuration, so it refuses one that does
 * not say so: a missing NODE_ENV used to boot as development, with every production guard off.
 * A-021: and one whose browser origins are not public https ones.
 */
export function findEnvironmentProblems(env: NodeJS.ProcessEnv): SecretProblem[] {
  const nodeEnv: SecretProblem[] =
    env.NODE_ENV === 'production' ? [] : [{ key: 'NODE_ENV', reason: 'must be production' }];
  return [...nodeEnv, ...findOriginProblems(env)];
}

/**
 * What `npm run preflight` refuses: every placeholder or short secret whatever NODE_ENV says, and
 * the development switches, the development drivers and protections switched off only for
 * production. The local stack runs with them on by design (the development outbox, the jobs in the
 * API), and its preflight must still pass.
 */
export function findPreflightSecretProblems(
  env: NodeJS.ProcessEnv,
  placeholders: Map<string, string>,
): SecretProblem[] {
  const production = env.NODE_ENV === 'production';
  return findPlaceholderSecrets(env, placeholders).filter(
    (problem) =>
      production ||
      (problem.reason !== 'must be false in production' &&
        problem.reason !== 'must be true in production' &&
        problem.reason !== 'must not be mock in production'),
  );
}

export function describeSecretProblems(problems: SecretProblem[]): string {
  const lines = problems.map((problem) => `  - ${problem.key}: ${problem.reason}`);

  return (
    'Refusing to start in production while these secrets or settings are unsafe:\n' +
    `${lines.join('\n')}\n` +
    'Set a real value for each. The placeholders are the ones shipped in backend/.env.example.'
  );
}

/** A no-op outside production. Throws, naming every offending key, inside it. */
export function assertProductionSecrets(
  env: NodeJS.ProcessEnv = process.env,
  exampleFile = path.resolve(__dirname, '..', '..', '.env.example'),
): void {
  if (env.NODE_ENV !== 'production') return;

  const problems = findPlaceholderSecrets(env, readExamplePlaceholders(exampleFile));
  if (problems.length === 0) return;

  throw new Error(describeSecretProblems(problems));
}
