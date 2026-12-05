import { randomUUID } from 'node:crypto';

import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app';
import type * as envModule from '../src/config/env';

/**
 * Production-only rules of the storefront session (PROJECT_CONTEXT §12, AUDIT Appendix H).
 *
 * `isProduction` is forced on for this file alone (`vi.mock` is hoisted above the imports);
 * everything else still comes from the test environment, so no production secret is needed and
 * nothing outside this file is affected.
 */
vi.mock('../src/config/env', async (importOriginal) => ({
  ...(await importOriginal<typeof envModule>()),
  isProduction: true,
}));

const app = createApp();
const API = '/api/v1';

function setCookies(response: request.Response): string[] {
  return (response.headers['set-cookie'] as unknown as string[] | undefined) ?? [];
}

describe('the storefront session in production', () => {
  it('refuses a refresh token sent in the request body; the httpOnly cookie is the only way', async () => {
    const email = `production.${randomUUID()}@example.com`;
    const registered = await request(app)
      .post(`${API}/auth/register`)
      .send({ name: 'Production Shopper', email, password: 'Rosewood-Inlay-2026' });
    expect(registered.status, JSON.stringify(registered.body)).toBe(201);

    const refreshCookie = setCookies(registered).find((cookie) => cookie.startsWith('cw_cus_rt='));
    expect(refreshCookie).toMatch(/;\s*HttpOnly/i);
    expect(refreshCookie).toMatch(/;\s*Secure/i);
    const token = refreshCookie!.split(';')[0]!.slice('cw_cus_rt='.length);
    expect(token.length).toBeGreaterThanOrEqual(20);

    const inBody = await request(app).post(`${API}/auth/refresh`).send({ refreshToken: token });

    expect(inBody.status).toBe(400);
    expect(inBody.body).toMatchObject({
      success: false,
      error: { code: 'REFRESH_TOKEN_IN_BODY_NOT_ALLOWED', details: null },
    });
    expect(setCookies(inBody)).toEqual([]);

    // The token itself was good and is still unspent: presented as the cookie, it rotates.
    const viaCookie = await request(app)
      .post(`${API}/auth/refresh`)
      .set('Cookie', `cw_cus_rt=${token}`)
      .send({});
    expect(viaCookie.status).toBe(200);
    expect(viaCookie.body.data.customer.email).toBe(email);
    expect(setCookies(viaCookie).some((cookie) => cookie.startsWith('cw_cus_rt='))).toBe(true);
  });
});
