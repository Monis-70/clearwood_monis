import request from 'supertest';
import { expect } from 'vitest';

import { createApp } from '../../src/app';
import { prisma } from '../../src/config/prisma';
import { passwordService } from '../../src/modules/auth/password.service';

/**
 * A signed-in SUPER_ADMIN for the admin API, by bearer token (no cookie, no CSRF), as
 * `admin-catalog-walk.test.ts` signs in. Every test file has its own database, so the user it
 * creates touches no other file.
 */

const API = '/api/v1';
const PASSWORD = 'Sheesham-Teak-2031';

export interface AdminClient {
  /** The signed-in admin's id (what an audit or ledger row names as the actor). */
  id: string;
  get(url: string): request.Test;
  post(url: string, body?: object): request.Test;
  patch(url: string, body: object): request.Test;
  put(url: string, body: object): request.Test;
  delete(url: string): request.Test;
  /** A multipart POST: `file` as the `files` part, `fields` beside it. */
  upload(
    url: string,
    file: { buffer: Buffer; name: string },
    fields?: Record<string, string>,
  ): request.Test;
}

export async function superAdminClient(email: string): Promise<AdminClient> {
  const app = createApp();
  const role = await prisma.role.findUniqueOrThrow({ where: { code: 'SUPER_ADMIN' } });
  const user = await prisma.adminUser.create({
    data: {
      email,
      name: 'Coverage admin',
      status: 'ACTIVE',
      passwordHash: await passwordService.hash(PASSWORD),
      roles: { create: { roleId: role.id } },
    },
  });
  const login = await request(app)
    .post(`${API}/admin/auth/login`)
    .send({ email, password: PASSWORD });
  const token = expectOk(login).tokens.accessToken as string;
  const bearer = `Bearer ${token}`;

  return {
    id: user.id,
    get: (url) => request(app).get(`${API}/admin${url}`).set('Authorization', bearer),
    post: (url, body = {}) =>
      request(app).post(`${API}/admin${url}`).set('Authorization', bearer).send(body),
    patch: (url, body) =>
      request(app).patch(`${API}/admin${url}`).set('Authorization', bearer).send(body),
    put: (url, body) =>
      request(app).put(`${API}/admin${url}`).set('Authorization', bearer).send(body),
    delete: (url) => request(app).delete(`${API}/admin${url}`).set('Authorization', bearer),
    upload: (url, file, fields = {}) => {
      let test = request(app).post(`${API}/admin${url}`).set('Authorization', bearer);
      for (const [key, value] of Object.entries(fields)) test = test.field(key, value);
      return test.attach('files', file.buffer, file.name);
    },
  };
}

/** The envelope's `data`, after asserting the status (the body is the failure message). */
export function expectOk(response: request.Response, status = 200) {
  expect(response.status, JSON.stringify(response.body)).toBe(status);
  expect(response.body.success).toBe(true);
  return response.body.data;
}

/** The envelope's `error`, after asserting the status and the stable code. */
export function expectError(
  response: request.Response,
  status: number,
  code: string,
): { code: string; message: string; details: Record<string, unknown> | null } {
  expect(response.status, JSON.stringify(response.body)).toBe(status);
  expect(response.body.success).toBe(false);
  expect(response.body.error.code).toBe(code);
  return response.body.error;
}
