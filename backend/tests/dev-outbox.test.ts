import { randomInt, randomUUID } from 'node:crypto';

import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { DevOutboxMessageDto } from '@shared/types/dev';

import { createApp } from '../src/app';
import type * as envModule from '../src/config/env';
import { resolveDevOutbox } from '../src/config/env';
import { findPlaceholderSecrets } from '../src/config/productionSecrets';
import { devOutbox } from '../src/modules/dev/devOutbox';

/**
 * BC-28: the development outbox, switched on for this file alone (the suite leaves it off, and
 * `api.test.ts` proves that off means not mounted). Mail and OTP go through the real log drivers.
 */
vi.mock('../src/config/env', async (importOriginal) => ({
  ...(await importOriginal<typeof envModule>()),
  devOutboxEnabled: true,
}));

const app = createApp();
const API = '/api/v1';
const PASSWORD = 'Walnut-Dovetail-2026';
const NEW_PASSWORD = 'Sheesham-Mortise-2027';

const outbox = (query: Record<string, string | number>) =>
  request(app).get(`${API}/dev/outbox`).query(query);

beforeEach(() => devOutbox.clear());

describe('the development outbox (BC-28)', () => {
  it('holds the token a reset mail carries, and that token resets the password', async () => {
    const email = `outbox.${randomUUID()}@example.com`;
    const registered = await request(app)
      .post(`${API}/auth/register`)
      .send({ name: 'Outbox Reader', email, password: PASSWORD });
    expect(registered.status, JSON.stringify(registered.body)).toBe(201);
    expect((await request(app).post(`${API}/auth/forgot-password`).send({ email })).status).toBe(
      200,
    );

    // Found however the address is typed; nothing is cached.
    const read = await outbox({ to: ` ${email.toUpperCase()} `, limit: 1 });
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    expect(read.headers['cache-control']).toBe('no-store');
    expect(read.body.meta).toMatchObject({ page: 1, limit: 1, total: 1, hasNext: false });
    const [mail] = read.body.data as DevOutboxMessageDto[];
    expect(mail).toMatchObject({
      kind: 'MAIL',
      to: email,
      subject: 'Reset your ClearWood password',
      code: null,
    });
    expect(mail!.token).toEqual(expect.any(String));
    expect(mail!.text).toContain(mail!.token);

    const reset = await request(app)
      .post(`${API}/auth/reset-password`)
      .send({ token: mail!.token, newPassword: NEW_PASSWORD });
    expect(reset.status, JSON.stringify(reset.body)).toBe(200);
    const signedIn = await request(app)
      .post(`${API}/auth/login`)
      .send({ identifier: email, password: NEW_PASSWORD });
    expect(signedIn.status).toBe(200);
  });

  it('holds the code a one-time-code message carries, newest first and paginated', async () => {
    const phone = `91${randomInt(6_000_000_000, 10_000_000_000)}`;
    const first = await request(app)
      .post(`${API}/auth/otp/request`)
      .send({ phone, purpose: 'LOGIN' });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const other = `91${randomInt(6_000_000_000, 10_000_000_000)}`;
    expect(
      (await request(app).post(`${API}/auth/otp/request`).send({ phone: other, purpose: 'LOGIN' }))
        .status,
    ).toBe(200);

    // The number as a person writes it: +91 and spaces.
    const spelled = `+${phone.slice(0, 2)} ${phone.slice(2, 7)} ${phone.slice(7)}`;
    const mine = (await outbox({ to: spelled })).body.data as DevOutboxMessageDto[];
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({
      kind: 'OTP',
      to: phone,
      subject: null,
      token: null,
      code: first.body.data.devCode,
    });
    expect(mine[0]!.text).toContain(first.body.data.devCode as string);

    const everything = await outbox({ limit: 1 });
    expect(everything.body.meta).toMatchObject({ total: 2, totalPages: 2, hasNext: true });
    expect((everything.body.data as DevOutboxMessageDto[])[0]!.to).toBe(other);

    expect((await outbox({ limit: 101 })).status).toBe(422);
  });

  it('can never be on in production, and check:production names the switch', () => {
    expect(resolveDevOutbox('production', 'true')).toBe(false);
    expect(resolveDevOutbox('development', 'true')).toBe(true);
    expect(resolveDevOutbox('test', 'true')).toBe(true);
    expect(resolveDevOutbox('development', 'false')).toBe(false);

    expect(findPlaceholderSecrets({ DEV_OUTBOX_ENABLED: 'true' }, new Map())).toContainEqual({
      key: 'DEV_OUTBOX_ENABLED',
      reason: 'must be false in production',
    });
    expect(
      findPlaceholderSecrets({ DEV_OUTBOX_ENABLED: 'false' }, new Map()).map(
        (problem) => problem.key,
      ),
    ).not.toContain('DEV_OUTBOX_ENABLED');
  });
});
