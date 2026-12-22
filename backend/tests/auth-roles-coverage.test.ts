import type { Request } from 'express';
import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { RoleCreateInput } from '@shared/schemas/auth';

import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { passwordService } from '../src/modules/auth/password.service';
import { roleService } from '../src/modules/auth/role.service';
import { auditLogRepository } from '../src/repositories/auditLog.repository';
import { loginAttemptRepository } from '../src/repositories/loginAttempt.repository';
import { roleRepository } from '../src/repositories/role.repository';

import { hold, raceAgainst } from './helpers/heldRace';

/**
 * Coverage gate (Phases 4-5): the role screens (permission matrix, role lifecycle, the refusals a
 * role write can meet), the role repository the seed relies on, and the sign-in attempt log.
 * Hermetic: every role, permission and attempt asserted on is created here.
 */

const app = createApp();
const TEST_PASSWORD = 'Rosewood-Teak-2026';

interface Session {
  header: string;
  csrf: string;
  id: string;
}

async function createAdmin(email: string, roleCode: string): Promise<string> {
  const role = await prisma.role.findUniqueOrThrow({ where: { code: roleCode } });
  const user = await prisma.adminUser.upsert({
    where: { email },
    update: { status: 'ACTIVE', failedLoginCount: 0, lockedUntil: null, deletedAt: null },
    create: {
      email,
      name: `Roles ${roleCode}`,
      passwordHash: await passwordService.hash(TEST_PASSWORD),
      status: 'ACTIVE',
    },
  });

  await prisma.adminUserRole.upsert({
    where: { adminUserId_roleId: { adminUserId: user.id, roleId: role.id } },
    update: {},
    create: { adminUserId: user.id, roleId: role.id },
  });
  return user.id;
}

async function signIn(email: string, roleCode: string): Promise<Session> {
  const id = await createAdmin(email, roleCode);
  const login = await request(app)
    .post('/api/v1/admin/auth/login')
    .send({ email, password: TEST_PASSWORD });
  expect(login.status, JSON.stringify(login.body)).toBe(200);

  const raw = login.headers['set-cookie'];
  const cookies = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return {
    header: cookies.map((cookie) => cookie.split(';')[0]).join('; '),
    csrf:
      cookies
        .find((cookie) => cookie.startsWith('cw_adm_csrf='))
        ?.split(';')[0]
        ?.split('=')[1] ?? '',
    id,
  };
}

function as(session: Session) {
  return {
    get: (url: string) => request(app).get(url).set('Cookie', session.header),
    post: (url: string) =>
      request(app).post(url).set('Cookie', session.header).set('X-CSRF-Token', session.csrf),
    patch: (url: string) =>
      request(app).patch(url).set('Cookie', session.header).set('X-CSRF-Token', session.csrf),
    delete: (url: string) =>
      request(app).delete(url).set('Cookie', session.header).set('X-CSRF-Token', session.csrf),
  };
}

/** Audit writes are fire-and-forget, so an assertion on one polls rather than reads once. */
async function auditRow(action: string, entityId: string) {
  const deadline = Date.now() + 4_000;
  for (;;) {
    const row = await prisma.auditLog.findFirst({
      where: { action, entity: 'Role', entityId },
      orderBy: { createdAt: 'desc' },
    });
    if (row || Date.now() > deadline) return row;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

let owner: Session;

beforeAll(async () => {
  owner = await signIn('roles-cov-owner@clearwood.local', 'SUPER_ADMIN');
});

/* ------------------------------------------------------------ role screens */

describe('the permission matrix', () => {
  it('groups every permission by its area and flags the dangerous ones', async () => {
    const response = await as(owner).get('/api/v1/admin/permissions');
    expect(response.status, JSON.stringify(response.body)).toBe(200);

    const grouped = response.body.data as Record<
      string,
      { code: string; group: string; isDangerous: boolean }[]
    >;
    expect(Object.keys(grouped)).toEqual(expect.arrayContaining(['catalog', 'pricing', 'system']));

    const all = Object.values(grouped).flat();
    expect(all.length).toBeGreaterThan(80);
    expect(all).toHaveLength(await roleRepository.countPermissions());
    for (const [group, permissions] of Object.entries(grouped)) {
      for (const permission of permissions) expect(permission.group).toBe(group);
    }

    const byCode = new Map(all.map((permission) => [permission.code, permission]));
    expect(byCode.get('system.role.update')).toMatchObject({ group: 'system', isDangerous: true });
    expect(byCode.get('catalog.product.read')).toMatchObject({
      group: 'catalog',
      isDangerous: false,
    });
  });
});

describe('a custom role, from creation to deletion', () => {
  it('is created with its grants, renamed, re-granted and deleted', async () => {
    const rolesBefore = await roleRepository.countRoles();
    expect(rolesBefore).toBeGreaterThanOrEqual(5);

    const created = await as(owner)
      .post('/api/v1/admin/roles')
      .send({
        code: 'COV_PACKER',
        name: 'Packer',
        description: 'Packs parcels',
        position: 120,
        permissions: ['order.order.read', 'catalog.product.read'],
      });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const roleId = created.body.data.id as string;
    expect(created.body.data).toMatchObject({
      code: 'COV_PACKER',
      isSystem: false,
      position: 120,
      permissionCount: 2,
      adminCount: 0,
      permissions: ['catalog.product.read', 'order.order.read'],
    });
    expect(await roleRepository.countRoles()).toBe(rolesBefore + 1);

    const holderId = await createAdmin('roles-cov-packer@clearwood.local', 'COV_PACKER');
    const versionBefore = (await prisma.adminUser.findUniqueOrThrow({ where: { id: holderId } }))
      .permissionVersion;

    const renamed = await as(owner)
      .patch(`/api/v1/admin/roles/${roleId}`)
      .send({ name: 'Senior packer', position: 110, description: null });
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    expect(renamed.body.data).toMatchObject({
      name: 'Senior packer',
      position: 110,
      description: null,
      adminCount: 1,
      permissions: ['catalog.product.read', 'order.order.read'],
    });

    const renameAudit = await auditRow('UPDATE', roleId);
    expect(JSON.parse(renameAudit?.changesJson ?? 'null')).toEqual({
      before: { name: 'Packer', position: 120 },
      after: { name: 'Senior packer', position: 110 },
    });

    const regranted = await as(owner)
      .patch(`/api/v1/admin/roles/${roleId}`)
      .send({ permissions: ['order.order.read'] });
    expect(regranted.status, JSON.stringify(regranted.body)).toBe(200);
    expect(regranted.body.data).toMatchObject({
      permissionCount: 1,
      permissions: ['order.order.read'],
    });

    // Every holder is re-evaluated at once: the tokens they hold stop working.
    const versionAfter = (await prisma.adminUser.findUniqueOrThrow({ where: { id: holderId } }))
      .permissionVersion;
    expect(versionAfter).toBeGreaterThan(versionBefore);

    const grantAudit = await auditRow('ROLE_ASSIGNED', roleId);
    expect(JSON.parse(grantAudit?.changesJson ?? 'null')).toEqual({
      before: { permissions: ['catalog.product.read', 'order.order.read'] },
      after: { permissions: ['order.order.read'] },
    });
    expect(JSON.parse(grantAudit?.meta ?? 'null')).toMatchObject({ holdersInvalidated: 1 });

    // A deleted admin holds nothing, so the role can go once its only holder has.
    const holderGone = await as(owner).delete(`/api/v1/admin/users/${holderId}`);
    expect(holderGone.status, JSON.stringify(holderGone.body)).toBe(200);
    const deleted = await as(owner).delete(`/api/v1/admin/roles/${roleId}`);
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
    // A role delete is a real delete, not a soft one.
    expect(await prisma.role.findUnique({ where: { id: roleId } })).toBeNull();
    expect(await roleRepository.countRoles()).toBe(rolesBefore);
    expect((await auditRow('DELETE', roleId))?.severity).toBe('WARNING');
  });

  it('refuses a code another role holds, naming the field', async () => {
    const response = await as(owner)
      .post('/api/v1/admin/roles')
      .send({ code: 'ADMIN', name: 'Second admin', permissions: [] });

    expect(response.status).toBe(409);
    expect(response.body.error).toMatchObject({ code: 'CONFLICT', details: { field: 'code' } });
    expect(await prisma.role.count({ where: { code: 'ADMIN' } })).toBe(1);
  });

  it('answers 404 for a role that does not exist, whatever the verb', async () => {
    const missing = 'cmissingrole000000000000';

    const read = await as(owner).get(`/api/v1/admin/roles/${missing}`);
    const edit = await as(owner).patch(`/api/v1/admin/roles/${missing}`).send({ name: 'Ghost' });
    const remove = await as(owner).delete(`/api/v1/admin/roles/${missing}`);

    for (const response of [read, edit, remove]) {
      expect(response.status).toBe(404);
      expect(response.body.error).toMatchObject({ code: 'NOT_FOUND', details: { id: missing } });
    }
  });

  it('never deactivates or deletes a system role', async () => {
    const system = await prisma.role.findUniqueOrThrow({ where: { code: 'CONTENT_MANAGER' } });
    expect(system.isSystem).toBe(true);
    expect(system.isActive).toBe(true);

    const deactivate = await as(owner)
      .patch(`/api/v1/admin/roles/${system.id}`)
      .send({ isActive: false });
    expect(deactivate.status).toBe(403);
    expect(deactivate.body.error.code).toBe('FORBIDDEN');

    const remove = await as(owner).delete(`/api/v1/admin/roles/${system.id}`);
    expect(remove.status).toBe(403);
    expect(remove.body.error.code).toBe('FORBIDDEN');

    const after = await prisma.role.findUniqueOrThrow({ where: { id: system.id } });
    expect(after.isActive).toBe(true);
  });
});

describe('a role is deleted only while nobody holds it, counted under its lock (A-339, S3)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('refuses the delete of a role assigned while the delete was deciding: 409, the role and the assignment stay', async () => {
    const created = await as(owner)
      .post('/api/v1/admin/roles')
      .send({ code: 'COV_RACER', name: 'Racer', permissions: ['order.order.read'] });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const roleId = created.body.data.id as string;
    const holderId = await createAdmin('roles-cov-racer@clearwood.local', 'CATALOG_MANAGER');

    // The assignment is held in its transaction once its row is written - the row holds the
    // role's own row for its foreign key - and before its audit row, until the delete waits.
    const held = hold();
    const write = auditLogRepository.create.bind(auditLogRepository);
    vi.spyOn(auditLogRepository, 'create').mockImplementation(async (data, client) => {
      if (data.action === 'ROLE_ASSIGNED' && data.entityId === holderId) {
        held.reach();
        await held.released;
      }
      return write(data, client);
    });

    const assigned = as(owner)
      .post(`/api/v1/admin/users/${holderId}/roles`)
      .send({ roleCodes: ['CATALOG_MANAGER', 'COV_RACER'] })
      .then((answer) => answer);
    const heldFirst = await Promise.race([
      held.reached.then(() => true),
      assigned.then(() => false),
    ]);
    expect(heldFirst, 'the assignment ended before its audit row').toBe(true);

    // The delete counts nobody yet; the assignment lands while the delete waits for the role.
    const deleted = as(owner)
      .delete(`/api/v1/admin/roles/${roleId}`)
      .then((answer) => answer);
    await raceAgainst(held, [deleted]);

    const assignment = await assigned;
    expect(assignment.status, JSON.stringify(assignment.body)).toBe(200);
    const refused = await deleted;
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.error).toMatchObject({ code: 'CONFLICT', details: { holders: 1 } });
    expect(await prisma.role.findUnique({ where: { id: roleId } })).not.toBeNull();
    expect(await prisma.adminUserRole.count({ where: { roleId, adminUserId: holderId } })).toBe(1);
    expect(
      await prisma.auditLog.count({
        where: { action: 'DELETE', entity: 'Role', entityId: roleId },
      }),
    ).toBe(0);
  });
});

describe('a role is granted as it is when it is granted, under its lock (A-359, S3)', () => {
  const STAFF_MANAGER = [
    'system.user.create',
    'system.user.update',
    'system.role.read',
    'order.order.read',
  ];

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** A role of this case's own, which the staff manager may grant. */
  async function racer(code: string): Promise<string> {
    const created = await as(owner)
      .post('/api/v1/admin/roles')
      .send({ code, name: code, permissions: ['order.order.read'] });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    return created.body.data.id as string;
  }

  /** Lands `change` after the grant read its roles and before its transaction starts. */
  function meanwhile(change: () => Promise<unknown>) {
    const real = roleRepository.withRoleLock.bind(roleRepository);
    let landed = false;
    vi.spyOn(roleRepository, 'withRoleLock').mockImplementation(async (code, work) => {
      if (!landed) {
        landed = true;
        await change();
      }
      return real(code, work);
    });
  }

  let manager: Session;

  beforeAll(async () => {
    const role = await as(owner)
      .post('/api/v1/admin/roles')
      .send({ code: 'COV_STAFF_MANAGER', name: 'Staff manager', permissions: STAFF_MANAGER });
    expect(role.status, JSON.stringify(role.body)).toBe(201);
    const viewer = await as(owner)
      .post('/api/v1/admin/roles')
      .send({ code: 'COV_VIEWER', name: 'Viewer', permissions: ['order.order.read'] });
    expect(viewer.status, JSON.stringify(viewer.body)).toBe(201);
    manager = await signIn('roles-cov-manager@clearwood.local', 'COV_STAFF_MANAGER');
  });

  const cases = [
    {
      what: 'deleted',
      code: 'COV_GRANT_DELETED',
      change: (id: string) => as(owner).delete(`/api/v1/admin/roles/${id}`),
      answer: { status: 422, code: 'VALIDATION_ERROR', message: 'Unknown role' },
    },
    {
      what: 'switched off',
      code: 'COV_GRANT_OFF',
      change: (id: string) =>
        as(owner).patch(`/api/v1/admin/roles/${id}`).send({ isActive: false }),
      answer: { status: 422, code: 'VALIDATION_ERROR', message: 'Inactive role' },
    },
    {
      what: 'given a permission the granting admin does not hold',
      code: 'COV_GRANT_WIDENED',
      change: (id: string) =>
        as(owner)
          .patch(`/api/v1/admin/roles/${id}`)
          .send({ permissions: ['order.order.read', 'catalog.product.read'] }),
      answer: { status: 403, code: 'ROLE_NOT_GRANTABLE' },
    },
  ];

  it.each(cases)(
    'refuses to assign a role $what while the assignment was deciding, and assigns nothing',
    async ({ code, change, answer }) => {
      const roleId = await racer(code);
      const holderId = await createAdmin(`${code.toLowerCase()}@clearwood.local`, 'COV_VIEWER');
      meanwhile(async () => {
        const changed = await change(roleId);
        expect(changed.status, JSON.stringify(changed.body)).toBeLessThan(300);
      });

      const refused = await as(manager)
        .post(`/api/v1/admin/users/${holderId}/roles`)
        .send({ roleCodes: ['COV_VIEWER', code] });

      const { status, ...error } = answer;
      expect(refused.status, JSON.stringify(refused.body)).toBe(status);
      expect(refused.body.error).toMatchObject({ ...error, details: { roleCodes: [code] } });
      expect(await prisma.adminUserRole.count({ where: { roleId, adminUserId: holderId } })).toBe(
        0,
      );
      expect(
        await prisma.auditLog.count({ where: { action: 'ROLE_ASSIGNED', entityId: holderId } }),
      ).toBe(0);
    },
  );

  it('waits for a delete that holds the role, then refuses it by name: neither is a deadlock victim', async () => {
    const roleId = await racer('COV_GRANT_WAITS');
    const holderId = await createAdmin('cov-grant-waits@clearwood.local', 'COV_VIEWER');

    // The delete is held once it has the role's row, until the assignment waits for that row.
    const held = hold();
    const count = roleRepository.adminUserIdsWithRole.bind(roleRepository);
    vi.spyOn(roleRepository, 'adminUserIdsWithRole').mockImplementation(async (id, tx) => {
      const holders = await count(id, tx);
      if (id === roleId) {
        held.reach();
        await held.released;
      }
      return holders;
    });
    const deleted = as(owner)
      .delete(`/api/v1/admin/roles/${roleId}`)
      .then((answer) => answer);
    await held.reached;
    const assigned = as(manager)
      .post(`/api/v1/admin/users/${holderId}/roles`)
      .send({ roleCodes: ['COV_VIEWER', 'COV_GRANT_WAITS'] })
      .then((answer) => answer);
    await raceAgainst(held, [assigned]);

    const removal = await deleted;
    expect(removal.status, JSON.stringify(removal.body)).toBeLessThan(300);
    const refused = await assigned;
    expect(refused.status, JSON.stringify(refused.body)).toBe(422);
    expect(refused.body.error).toMatchObject({
      message: 'Unknown role',
      details: { roleCodes: ['COV_GRANT_WAITS'] },
    });
  });

  it.each(cases)(
    'refuses to create an admin with a role $what meanwhile, and creates no account',
    async ({ code, change, answer }) => {
      const roleId = await racer(`${code}_NEW`);
      const email = `${code.toLowerCase()}-new@clearwood.local`;
      meanwhile(async () => {
        const changed = await change(roleId);
        expect(changed.status, JSON.stringify(changed.body)).toBeLessThan(300);
      });

      const refused = await as(manager)
        .post('/api/v1/admin/users')
        .send({ email, name: 'Never made', roleCodes: [`${code}_NEW`] });

      const { status, ...error } = answer;
      expect(refused.status, JSON.stringify(refused.body)).toBe(status);
      expect(refused.body.error).toMatchObject(error);
      expect(await prisma.adminUser.count({ where: { email } })).toBe(0);
    },
  );
});

describe('role writes the HTTP schema cannot reach', () => {
  const ownerRequest = () =>
    ({ auth: { realm: 'ADMIN', principalId: owner.id }, headers: {} }) as unknown as Request;

  it('refuses a grant of a permission the permission table does not hold', async () => {
    const input = {
      code: 'COV_GHOST',
      name: 'Ghost',
      permissions: ['catalog.product.read', 'warehouse.robot.drive'],
    } as unknown as RoleCreateInput;

    await expect(roleService.create(ownerRequest(), input)).rejects.toMatchObject({
      statusCode: 422,
      code: 'VALIDATION_ERROR',
      details: { permissions: ['warehouse.robot.drive'], field: 'permissions' },
    });
    expect(await prisma.role.count({ where: { code: 'COV_GHOST' } })).toBe(0);
  });

  it('refuses a caller with no authenticated admin behind it', async () => {
    const input: RoleCreateInput = { code: 'COV_ANON', name: 'Anonymous', permissions: [] };

    await expect(roleService.create({ headers: {} } as Request, input)).rejects.toMatchObject({
      statusCode: 401,
      code: 'NOT_AUTHENTICATED',
    });
    expect(await prisma.role.count({ where: { code: 'COV_ANON' } })).toBe(0);
  });
});

/* -------------------------------------------------------- role repository */

describe('the role repository the seed uses', () => {
  it('adds only the grants a role is missing and keeps the ones an admin curated', async () => {
    const role = await roleRepository.create({
      code: 'COV_SEEDED',
      name: 'Seeded',
      isSystem: false,
      position: 300,
    });
    const codes = ['catalog.product.read', 'catalog.product.update', 'order.order.read'];
    const permissions = await roleRepository.findPermissionsByCodes(codes);
    expect(permissions.map((permission) => permission.code).sort()).toEqual(codes);

    const curated = permissions.find((permission) => permission.code === 'order.order.read')!;
    await roleRepository.replacePermissions(role.id, [curated.id]);

    const ids = permissions.map((permission) => permission.id);
    expect(await roleRepository.addPermissions(role.id, ids)).toBe(2);
    expect(await roleRepository.addPermissions(role.id, ids)).toBe(0);

    const grants = await prisma.rolePermission.findMany({ where: { roleId: role.id } });
    expect(grants.map((grant) => grant.permissionId).sort()).toEqual([...ids].sort());
  });
});

/* ------------------------------------------------------ sign-in attempts */

describe('the sign-in attempt log', () => {
  const identifier = `cov-attempts-${Date.now().toString(36)}@example.com`;
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

  it("counts one identity's recent failures in one realm, and nothing else", async () => {
    await loginAttemptRepository.record({ realm: 'ADMIN', identifier, success: false });
    await loginAttemptRepository.record({ realm: 'ADMIN', identifier, success: false });
    await loginAttemptRepository.record({ realm: 'ADMIN', identifier, success: true });
    await loginAttemptRepository.record({ realm: 'CUSTOMER', identifier, success: false });
    await loginAttemptRepository.record({
      realm: 'ADMIN',
      identifier: `other-${identifier}`,
      success: false,
    });
    await loginAttemptRepository.record({
      realm: 'ADMIN',
      identifier,
      success: false,
      createdAt: minutesAgo(90),
    });

    expect(
      await loginAttemptRepository.countRecentFailures('ADMIN', identifier, minutesAgo(5)),
    ).toBe(2);
    expect(
      await loginAttemptRepository.countRecentFailures('ADMIN', identifier, minutesAgo(120)),
    ).toBe(3);
    expect(
      await loginAttemptRepository.countRecentFailures('CUSTOMER', identifier, minutesAgo(5)),
    ).toBe(1);
  });

  it("lists one identity's attempts in one realm, newest first and capped", async () => {
    const listed = `cov-list-${Date.now().toString(36)}@example.com`;
    for (const [minutes, reason] of [
      [3, 'first'],
      [2, 'second'],
      [1, 'third'],
    ] as const) {
      await loginAttemptRepository.record({
        realm: 'CUSTOMER',
        identifier: listed,
        success: false,
        reason,
        createdAt: minutesAgo(minutes),
      });
    }
    await loginAttemptRepository.record({ realm: 'ADMIN', identifier: listed, success: true });

    const all = await loginAttemptRepository.listFor('CUSTOMER', listed);
    expect(all.map((attempt) => attempt.reason)).toEqual(['third', 'second', 'first']);

    const newest = await loginAttemptRepository.listFor('CUSTOMER', listed, 2);
    expect(newest.map((attempt) => attempt.reason)).toEqual(['third', 'second']);
  });

  it('counts every attempt it keeps', async () => {
    const before = await loginAttemptRepository.count();
    expect(before).toBeGreaterThan(0);

    await loginAttemptRepository.record({ realm: 'ADMIN', identifier, success: true });
    await loginAttemptRepository.record({ realm: 'CUSTOMER', identifier, success: true });

    expect(await loginAttemptRepository.count()).toBe(before + 2);
  });
});
