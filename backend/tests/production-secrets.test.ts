import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { logEnvironmentAtBoot } from '../src/config/bootReport';
import { resolveOtpDevCode } from '../src/config/env';
import { logger } from '../src/config/logger';

import {
  GUARDED_SECRETS,
  assertProductionSecrets,
  findEnvironmentProblems,
  findPlaceholderSecrets,
  findPreflightSecretProblems,
  readExamplePlaceholders,
} from '../src/config/productionSecrets';
import { MOCK_KEY_ID, MOCK_KEY_SECRET } from '../src/drivers/payment';

/**
 * Production must not start while a secret is still the value shipped in `.env.example`.
 *
 * The placeholders are knowingly in place during development, which is why this cannot be a note
 * in a document: the note would be true and ignored. The process refuses to start, and it names
 * EVERY offending key at once because the person reading it is usually mid-deploy.
 */

const exampleFile = path.resolve(__dirname, '..', '.env.example');
const placeholders = readExamplePlaceholders(exampleFile);

/** The values actually shipped, so the test cannot drift from what the guard reads. */
const shipped = Object.fromEntries(
  GUARDED_SECRETS.map((key) => [key, placeholders.get(key) ?? '']),
);

describe('production refuses to boot on a placeholder secret', () => {
  it('derives the placeholders from .env.example rather than a second copy', () => {
    // G1: an empty map would make every rejection below vacuous.
    expect(placeholders.size).toBeGreaterThan(20);
    expect(GUARDED_SECRETS.length).toBeGreaterThan(5);

    for (const key of GUARDED_SECRETS) {
      expect(placeholders.get(key), `${key} has no placeholder in .env.example`).toBeTruthy();
    }
  });

  it('names every offending key, not just the first', () => {
    const problems = findPlaceholderSecrets({ NODE_ENV: 'production', ...shipped }, placeholders);

    expect(problems.length).toBe(GUARDED_SECRETS.length);
    expect(problems.map((problem) => problem.key).sort()).toEqual([...GUARDED_SECRETS].sort());

    for (const problem of problems) {
      expect(problem.reason).toBe('still the placeholder from .env.example');
    }
  });

  it('refuses a short replacement, so swapping a placeholder for "abc" does not pass', () => {
    const problems = findPlaceholderSecrets({ ...shipped, JWT_ACCESS_SECRET: 'abc' }, placeholders);

    const jwt = problems.find((problem) => problem.key === 'JWT_ACCESS_SECRET');
    expect(jwt?.reason).toBe('too short to be a real secret');
  });

  it('accepts real values', () => {
    const real = Object.fromEntries(
      GUARDED_SECRETS.map((key) => [
        key,
        key === 'ADMIN_SEED_EMAIL' ? 'owner@clearwoodfurnitures.com' : 'x'.repeat(48),
      ]),
    );

    expect(findPlaceholderSecrets(real, placeholders)).toEqual([]);
  });

  it('throws in production, and the message carries no value', () => {
    let message = '';

    try {
      assertProductionSecrets({ NODE_ENV: 'production', ...shipped }, exampleFile);
    } catch (error) {
      message = String((error as Error).message);
    }

    // G1: the guard must have fired, or the absences below prove nothing.
    expect(message).not.toBe('');

    for (const key of GUARDED_SECRETS) expect(message).toContain(key);

    for (const value of Object.values(shipped)) {
      // The email placeholder is also a key-shaped word; only secrets must be absent.
      if (value === shipped.ADMIN_SEED_EMAIL) continue;
      expect(message, 'the refusal leaked a secret value').not.toContain(value);
    }
  });

  it('does nothing outside production', () => {
    for (const nodeEnv of ['development', 'test', 'staging']) {
      expect(() =>
        assertProductionSecrets({ NODE_ENV: nodeEnv, ...shipped }, exampleFile),
      ).not.toThrow();
    }
  });

  it('lets the app boot in development with the placeholders still in place', async () => {
    const { createApp } = await import('../src/app');

    // G1: proves the boot reached app construction, not merely that nothing threw.
    const app = createApp();
    expect(typeof app.listen).toBe('function');
  });
});

describe('production is a choice, never a default (A-022)', () => {
  const real = Object.fromEntries(
    GUARDED_SECRETS.map((key) => [
      key,
      key === 'ADMIN_SEED_EMAIL' ? 'owner@clearwoodfurnitures.com' : 'x'.repeat(48),
    ]),
  );

  /** A-021: a production configuration's realm origins - public, https, one per realm. */
  const PUBLIC_ORIGINS = {
    WEB_ORIGIN: 'https://www.clearwood.example',
    WEB_ORIGINS: 'https://www.clearwood.example,https://clearwood.example',
    ADMIN_ORIGIN: 'https://admin.clearwood.example',
  };

  it('check:production refuses an environment that does not say production', () => {
    for (const nodeEnv of [undefined, '', 'development', 'test', 'staging']) {
      expect(
        findEnvironmentProblems({ NODE_ENV: nodeEnv, ...PUBLIC_ORIGINS }),
        String(nodeEnv),
      ).toEqual([{ key: 'NODE_ENV', reason: 'must be production' }]);
    }
    expect(findEnvironmentProblems({ NODE_ENV: 'production', ...PUBLIC_ORIGINS })).toEqual([]);
  });

  it('check:production refuses local, http and wildcard origins, and a realm origin left unset (A-021)', () => {
    expect(
      findEnvironmentProblems({
        NODE_ENV: 'production',
        WEB_ORIGIN: 'http://localhost:3001',
        WEB_ORIGINS: 'https://www.clearwood.example,https://127.0.0.1:3101',
        ADMIN_ORIGINS: 'https://admin.clearwood.example,*',
        CORS_ORIGINS: 'http://admin.clearwood.example',
      }),
    ).toEqual([
      { key: 'WEB_ORIGIN', reason: 'must be https in production' },
      { key: 'WEB_ORIGIN', reason: 'must not be a local address in production' },
      { key: 'WEB_ORIGINS', reason: 'must not be a local address in production' },
      { key: 'ADMIN_ORIGIN', reason: 'not set' },
      { key: 'ADMIN_ORIGINS', reason: 'must list exact origins, never *' },
      { key: 'CORS_ORIGINS', reason: 'must be https in production' },
    ]);

    // Every spelling of this machine is local: IPv6 loopback, a *.localhost name, 127.0.0.0/8.
    for (const origin of ['https://[::1]:3000', 'https://admin.localhost', 'https://127.1.2.3']) {
      expect(
        findEnvironmentProblems({
          NODE_ENV: 'production',
          ...PUBLIC_ORIGINS,
          ADMIN_ORIGIN: origin,
        }),
        origin,
      ).toEqual([{ key: 'ADMIN_ORIGIN', reason: 'must not be a local address in production' }]);
    }
  });

  it('echoes an OTP code only when its own switch is on, and never in production', () => {
    expect(resolveOtpDevCode('development', 'true')).toBe(true);
    expect(resolveOtpDevCode('test', 'true')).toBe(true);
    expect(resolveOtpDevCode('development', 'false')).toBe(false);
    expect(resolveOtpDevCode('production', 'true')).toBe(false);

    expect(findPlaceholderSecrets({ ...real, OTP_DEV_CODE_ENABLED: 'true' }, placeholders)).toEqual(
      [{ key: 'OTP_DEV_CODE_ENABLED', reason: 'must be false in production' }],
    );
  });

  it('says loudly at boot that a process is not production, naming the switches that are on', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      logEnvironmentAtBoot('clearwood-api');

      expect(warn).toHaveBeenCalledTimes(1);
      const [fields, message] = warn.mock.calls[0] as unknown as [Record<string, unknown>, string];
      expect(fields).toMatchObject({ process: 'clearwood-api', nodeEnv: 'test' });
      // The suite runs with the echoed code on (vitest.config.mts), so the report names it.
      expect(fields.developmentSwitches).toContain('OTP_DEV_CODE_ENABLED');
      expect(message).toContain('NODE_ENV=test');
    } finally {
      warn.mockRestore();
    }
  });

  it('check:production refuses CSRF protection switched off, and the demo catalog (S6)', () => {
    const unsafe = { CSRF_ENABLED: 'false', SEED_DEMO: 'true' };

    // G1: the same environment passes with both left alone.
    expect(findPlaceholderSecrets(real, placeholders)).toEqual([]);
    expect(
      findPlaceholderSecrets({ ...real, ...unsafe }, placeholders).sort((a, b) =>
        a.key.localeCompare(b.key),
      ),
    ).toEqual([
      { key: 'CSRF_ENABLED', reason: 'must be true in production' },
      { key: 'SEED_DEMO', reason: 'must be false in production' },
    ]);
    // The local stack may run either way: preflight refuses them for production only.
    expect(
      findPreflightSecretProblems({ ...real, ...unsafe, NODE_ENV: 'development' }, placeholders),
    ).toEqual([]);
  });

  it('preflight refuses the development switches only for production', () => {
    const switches = { DEV_OUTBOX_ENABLED: 'true', JOBS_IN_PROCESS: 'true' };

    // G1: the switches are on in both cases; only NODE_ENV decides.
    expect(
      findPreflightSecretProblems({ ...real, ...switches, NODE_ENV: 'development' }, placeholders),
    ).toEqual([]);
    expect(
      findPreflightSecretProblems({ ...real, ...switches, NODE_ENV: 'production' }, placeholders)
        .map((problem) => problem.key)
        .sort(),
    ).toEqual(['DEV_OUTBOX_ENABLED', 'JOBS_IN_PROCESS']);
    // A placeholder is refused whatever NODE_ENV says.
    expect(
      findPreflightSecretProblems(
        {
          ...real,
          JWT_ACCESS_SECRET: placeholders.get('JWT_ACCESS_SECRET'),
          NODE_ENV: 'development',
        },
        placeholders,
      ).map((problem) => problem.key),
    ).toEqual(['JWT_ACCESS_SECRET']);
  });

  it('check:production refuses the mock courier as the shipping driver; preflight only for production (A-089)', () => {
    expect(findPlaceholderSecrets({ ...real, SHIPPING_DRIVER: 'mock' }, placeholders)).toEqual([
      { key: 'SHIPPING_DRIVER', reason: 'must not be mock in production' },
    ]);
    // G1: the drivers a production server may run are accepted.
    for (const driver of ['manual', 'shiprocket']) {
      expect(findPlaceholderSecrets({ ...real, SHIPPING_DRIVER: driver }, placeholders)).toEqual(
        [],
      );
    }

    const mock = { ...real, SHIPPING_DRIVER: 'mock' };
    expect(findPreflightSecretProblems({ ...mock, NODE_ENV: 'development' }, placeholders)).toEqual(
      [],
    );
    expect(
      findPreflightSecretProblems({ ...mock, NODE_ENV: 'production' }, placeholders).map(
        (problem) => problem.key,
      ),
    ).toEqual(['SHIPPING_DRIVER']);
  });
});

describe('Razorpay switched on needs its own keys and webhook secret (D4)', () => {
  const RAZORPAY_KEYS = ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET'];

  const real: Record<string, string> = Object.fromEntries(
    GUARDED_SECRETS.map((key) => [
      key,
      key === 'ADMIN_SEED_EMAIL' ? 'owner@clearwoodfurnitures.com' : 'x'.repeat(48),
    ]),
  );

  it('refuses RAZORPAY_ENABLED=true without the key pair and the webhook secret, naming each', () => {
    expect(findPlaceholderSecrets({ ...real, RAZORPAY_ENABLED: 'true' }, placeholders)).toEqual(
      RAZORPAY_KEYS.map((key) => ({ key, reason: 'not set' })),
    );
    // G1: the same values with Razorpay off pass, so the refusal is the switch's.
    expect(findPlaceholderSecrets({ ...real, RAZORPAY_ENABLED: 'false' }, placeholders)).toEqual(
      [],
    );
  });

  it("refuses the mock's committed credentials and a short webhook secret", () => {
    const problems = findPlaceholderSecrets(
      {
        ...real,
        RAZORPAY_ENABLED: 'true',
        RAZORPAY_KEY_ID: MOCK_KEY_ID,
        RAZORPAY_KEY_SECRET: MOCK_KEY_SECRET,
        RAZORPAY_WEBHOOK_SECRET: 'whsec-too-short',
      },
      placeholders,
    );

    expect(problems).toEqual([
      { key: 'RAZORPAY_KEY_ID', reason: 'a development value committed to this repository' },
      { key: 'RAZORPAY_KEY_SECRET', reason: 'a development value committed to this repository' },
      { key: 'RAZORPAY_WEBHOOK_SECRET', reason: 'too short to be a real secret' },
    ]);
  });

  it('accepts keys Razorpay issued with a long webhook secret, and will not boot without them', () => {
    const issued = {
      RAZORPAY_ENABLED: 'true',
      RAZORPAY_KEY_ID: 'rzp_live_configcheck01',
      RAZORPAY_KEY_SECRET: 'k'.repeat(24),
      RAZORPAY_WEBHOOK_SECRET: 'w'.repeat(40),
    };
    expect(findPlaceholderSecrets({ ...real, ...issued }, placeholders)).toEqual([]);

    let message = '';
    try {
      assertProductionSecrets(
        { NODE_ENV: 'production', ...real, RAZORPAY_ENABLED: 'true' },
        exampleFile,
      );
    } catch (error) {
      message = String((error as Error).message);
    }
    for (const key of RAZORPAY_KEYS) expect(message).toContain(key);
  });
});
