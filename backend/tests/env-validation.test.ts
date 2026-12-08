import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * The API refuses to boot on a configuration that cannot work (`src/config/env.ts`): a driver
 * without the keys it needs, a TRUST_PROXY that lets clients pick their IP, or production with
 * development secrets. The module validates once, at import, so each case re-imports it with the
 * variables changed and `process.exit` stubbed; the printed report must name every offending key.
 */

const original = { ...process.env };

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in original)) delete process.env[key];
  }
  Object.assign(process.env, original);
  vi.restoreAllMocks();
  vi.resetModules();
});

/** The report printed when env.ts refuses `overrides` (an empty string means "not provided"). */
async function refusal(overrides: Record<string, string>): Promise<string> {
  Object.assign(process.env, overrides);
  vi.resetModules();

  const printed: string[] = [];
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    printed.push(args.map(String).join(' '));
  });
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new Error(`exit ${code}`);
  }) as never);

  await expect(import('../src/config/env')).rejects.toThrow('exit 1');
  return printed.join('\n');
}

describe('the environment check at boot', () => {
  it('names every key a chosen driver needs, and refuses a TRUST_PROXY that trusts anyone', async () => {
    const report = await refusal({
      TRUST_PROXY: 'true',
      CACHE_DRIVER: 'redis',
      REDIS_URL: '',
      APP_RELEASE: 'release 7@main',
      STOREFRONT_REVALIDATE_URL: 'http://localhost:3001/_cw/revalidate',
      STOREFRONT_REVALIDATE_SECRET: '',
      SEARCH_DRIVER: 'meili',
      MEILI_HOST: '',
      MEILI_API_KEY: '',
      STORAGE_DRIVER: 's3',
      AWS_REGION: '',
      AWS_ACCESS_KEY_ID: '',
      AWS_SECRET_ACCESS_KEY: '',
      S3_BUCKET: '',
      S3_PUBLIC_BASE_URL: '',
      MAIL_DRIVER: 'smtp',
      SMTP_HOST: '',
      SMTP_PORT: '',
      SMTP_USER: '',
      SMTP_PASS: '',
      PAYMENT_DRIVER: 'razorpay',
      RAZORPAY_ENABLED: 'false',
      RAZORPAY_KEY_ID: '',
      RAZORPAY_KEY_SECRET: '',
      RAZORPAY_WEBHOOK_SECRET: '',
      RAZORPAY_ACCOUNT_PRIMARY: '',
      RAZORPAY_ACCOUNT_SECONDARY: '',
      SPLIT_ENABLED: 'true',
      OTP_DRIVER: 'sms',
      SMS_API_KEY: '',
      SMS_SENDER_ID: '',
    });

    expect(report).toContain('Invalid environment configuration:');
    expect(report).toContain('TRUST_PROXY: "true" is not allowed');
    for (const line of [
      'REDIS_URL: required when CACHE_DRIVER=redis',
      'APP_RELEASE: letters, digits, ".", "_", "+" or "-", at most 64',
      'STOREFRONT_REVALIDATE_SECRET: required when STOREFRONT_REVALIDATE_URL is set',
      'MEILI_HOST: required when SEARCH_DRIVER=meili',
      'MEILI_API_KEY: required when SEARCH_DRIVER=meili',
      'AWS_REGION: required when STORAGE_DRIVER=s3',
      'S3_PUBLIC_BASE_URL: required when STORAGE_DRIVER=s3',
      'SMTP_HOST: required when MAIL_DRIVER=smtp',
      'SMTP_PASS: required when MAIL_DRIVER=smtp',
      'RAZORPAY_ENABLED: Razorpay is ON HOLD',
      'RAZORPAY_KEY_ID: required when PAYMENT_DRIVER=razorpay',
      'RAZORPAY_WEBHOOK_SECRET: required when PAYMENT_DRIVER=razorpay',
      'RAZORPAY_ACCOUNT_PRIMARY: required when PAYMENT_DRIVER=razorpay',
      'RAZORPAY_ACCOUNT_SECONDARY: required when SPLIT_ENABLED=true',
      'SMS_API_KEY: required when OTP_DRIVER=sms',
      'SMS_SENDER_ID: required when OTP_DRIVER=sms',
    ]) {
      expect(report).toContain(line);
    }
  });

  it('refuses development secrets, shared realm secrets and insecure cookies in production', async () => {
    const report = await refusal({
      NODE_ENV: 'production',
      JWT_ACCESS_SECRET: 'dev_access_secret_change_me',
      JWT_REFRESH_SECRET: 'dev_refresh_secret_change_me',
      ADMIN_JWT_ACCESS_SECRET: 'one-short-admin-secret',
      ADMIN_JWT_REFRESH_SECRET: 'one-short-admin-secret',
      ADMIN_SEED_PASSWORD: 'ChangeMe@12345',
      ADMIN_SEED_EMAIL: ' Admin@Clearwood.local ',
      AUTH_COOKIE_SECURE: 'false',
      MEDIA_SIGNING_SECRET: 'dev_media_signing_secret_change_me',
      CART_COOKIE_SECRET: 'dev_cart_secret_change_me',
      PAYMENT_DRIVER: 'razorpay',
      RAZORPAY_ENABLED: 'true',
      RAZORPAY_KEY_SECRET: 'dev_access_secret_change_me',
      DEV_OUTBOX_ENABLED: 'true',
      JOBS_IN_PROCESS: 'true',
      OTP_DEV_CODE_ENABLED: 'true',
      SHIPPING_DRIVER: 'mock',
    });

    for (const line of [
      'JWT_ACCESS_SECRET: must not use the development default in production',
      'JWT_REFRESH_SECRET: must not use the development default in production',
      'ADMIN_JWT_ACCESS_SECRET: must be at least 32 characters in production',
      'ADMIN_JWT_ACCESS_SECRET: each realm needs its own access and refresh secret',
      'ADMIN_SEED_PASSWORD: must be changed before running in production',
      'ADMIN_SEED_EMAIL: must be a real address before running in production',
      'AUTH_COOKIE_SECURE: auth cookies must be Secure in production',
      'MEDIA_SIGNING_SECRET: must not use the development default in production',
      'CART_COOKIE_SECRET: must not use the development default in production',
      'RAZORPAY_KEY_SECRET: must not use the development default in production',
      'DEV_OUTBOX_ENABLED: must be false in production',
      'JOBS_IN_PROCESS: must be false in production (the clearwood-worker runs the jobs)',
      'OTP_DEV_CODE_ENABLED: must be false in production',
      // A-089: the mock courier moves no parcel; production must never offer it.
      'SHIPPING_DRIVER: must not be mock in production',
    ]) {
      expect(report).toContain(line);
    }
  });

  it('refuses to boot without NODE_ENV: nothing defaults to development (A-022)', async () => {
    const report = await refusal({ NODE_ENV: '' });

    expect(report).toContain('Invalid environment configuration:');
    expect(report).toContain(
      'NODE_ENV: required - set it to production, development or test; nothing defaults it',
    );
  });

  it('refuses a request deadline the proxy would outlast (A-132)', async () => {
    const report = await refusal({ REQUEST_DEADLINE_MS: '60000' });

    expect(report).toContain('Invalid environment configuration:');
    expect(report).toContain('REQUEST_DEADLINE_MS: Number must be less than or equal to 55000');
  });

  it('refuses a provider budget the request deadline cannot hold (A-132)', async () => {
    const report = await refusal({
      REQUEST_DEADLINE_MS: '20000',
      PAYMENT_PROVIDER_BUDGET_MS: '20000',
    });

    expect(report).toContain('Invalid environment configuration:');
    expect(report).toContain(
      'PAYMENT_PROVIDER_BUDGET_MS: must be below REQUEST_DEADLINE_MS (20000)',
    );
  });

  it('refuses CSRF protection switched off, and the demo catalog, in production (S6)', async () => {
    const report = await refusal({
      NODE_ENV: 'production',
      CSRF_ENABLED: 'false',
      SEED_DEMO: 'true',
    });

    for (const line of [
      'CSRF_ENABLED: must be true in production',
      'SEED_DEMO: must be false in production (production is seeded structural only)',
    ]) {
      expect(report).toContain(line);
    }
  });

  it('refuses a first sign-in cooldown longer than the longest one (A-020)', async () => {
    const report = await refusal({ LOGIN_COOLDOWN_SECONDS: '120', LOGIN_LOCK_MINUTES: '1' });

    expect(report).toContain('Invalid environment configuration:');
    expect(report).toContain(
      'LOGIN_COOLDOWN_SECONDS: must be at most LOGIN_LOCK_MINUTES (1) in seconds',
    );
  });

  it('refuses a per-requester code budget above the ceilings it sits under (A-020)', async () => {
    const report = await refusal({
      OTP_MAX_PER_HOUR: '10',
      OTP_CLIENT_MAX_PER_HOUR: '8',
      OTP_DESTINATION_MAX_PER_HOUR: '6',
    });

    expect(report).toContain('Invalid environment configuration:');
    expect(report).toContain(
      'OTP_MAX_PER_HOUR: must be at most OTP_DESTINATION_MAX_PER_HOUR (6), the ceiling for one number or address',
    );
    expect(report).toContain(
      'OTP_MAX_PER_HOUR: must be at most OTP_CLIENT_MAX_PER_HOUR (8), the budget of one client',
    );
  });
});
