import { Prisma, type AdminUserRole, type Permission, type Role } from '@prisma/client';

import type { ListQuery } from '@shared/schemas/common';

import { prisma } from '../config/prisma';

import { orderBy, pageResult, skipTake, type PageResult } from './helpers';

/** H2 (A-115): what the role list sorts by; otherwise by position, then name. */
const ROLE_SORTS = ['code', 'name', 'position', 'createdAt', 'updatedAt'] as const;

const withPermissions = {
  permissions: { include: { permission: true } },
} satisfies Prisma.RoleInclude;

export type RoleWithPermissions = Prisma.RoleGetPayload<{ include: typeof withPermissions }>;

/**
 * UX-75 - what the role screens show: the grants and how many admins hold the role. A
 * soft-deleted admin holds nothing, so it is not counted. Kept out of `withPermissions`, which the
 * permission resolution on every sign-in reads.
 */
const withPermissionsAndHolders = {
  ...withPermissions,
  _count: { select: { users: { where: { adminUser: { deletedAt: null } } } } },
} satisfies Prisma.RoleInclude;

export type RoleWithHolders = Prisma.RoleGetPayload<{ include: typeof withPermissionsAndHolders }>;

/** Roles, permissions and their joins — one aggregate, one repository (R1). */
export const roleRepository = {
  findById(
    id: string,
    client: Prisma.TransactionClient = prisma,
  ): Promise<RoleWithPermissions | null> {
    return client.role.findUnique({ where: { id }, include: withPermissions });
  },

  /** The role as the admin's role screens show it, with its holder count (UX-75). */
  findWithHolders(id: string): Promise<RoleWithHolders | null> {
    return prisma.role.findUnique({ where: { id }, include: withPermissionsAndHolders });
  },

  findByCode(
    code: string,
    client: Prisma.TransactionClient = prisma,
  ): Promise<RoleWithPermissions | null> {
    return client.role.findUnique({ where: { code }, include: withPermissions });
  },

  findAll(includeInactive = false): Promise<RoleWithHolders[]> {
    return prisma.role.findMany({
      where: includeInactive ? {} : { isActive: true },
      include: withPermissionsAndHolders,
      orderBy: [{ position: 'asc' }, { name: 'asc' }],
    });
  },

  /** A-115: every role, paged (R5), by position then name unless `sort` says otherwise. */
  async page(query: ListQuery): Promise<PageResult<RoleWithHolders>> {
    const [items, total] = await Promise.all([
      prisma.role.findMany({
        include: withPermissionsAndHolders,
        orderBy: orderBy(query.sort, query.order, ROLE_SORTS, [
          { position: 'asc' },
          { name: 'asc' },
        ]),
        ...skipTake(query),
      }),
      prisma.role.count(),
    ]);
    return pageResult(items, total, query);
  },

  /** `client`: the write's own transaction, which also stores its audit row (A-128). */
  create(
    data: Prisma.RoleUncheckedCreateInput,
    client: Prisma.TransactionClient = prisma,
  ): Promise<RoleWithPermissions> {
    return client.role.create({ data, include: withPermissions });
  },

  update(
    id: string,
    data: Prisma.RoleUncheckedUpdateInput,
    tx: Prisma.TransactionClient = prisma,
  ): Promise<RoleWithPermissions> {
    return tx.role.update({ where: { id }, data, include: withPermissions });
  },

  delete(id: string, client: Prisma.TransactionClient = prisma): Promise<Role> {
    return client.role.delete({ where: { id } });
  },

  /** Pass `tx` to replace them inside a write's own transaction (A-223 class). */
  async replacePermissions(
    roleId: string,
    permissionIds: string[],
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    const remove = (db: Prisma.TransactionClient) =>
      db.rolePermission.deleteMany({ where: { roleId } });
    const add = (db: Prisma.TransactionClient) =>
      db.rolePermission.createMany({
        data: permissionIds.map((permissionId) => ({ roleId, permissionId })),
      });
    if (tx) {
      await remove(tx);
      await add(tx);
      return;
    }
    await prisma.$transaction([remove(prisma), add(prisma)]);
  },

  /** Used by the seed: adds missing grants without touching the ones an admin curated. */
  async addPermissions(roleId: string, permissionIds: string[]): Promise<number> {
    const existing = await prisma.rolePermission.findMany({
      where: { roleId },
      select: { permissionId: true },
    });
    const have = new Set(existing.map((row) => row.permissionId));
    const missing = permissionIds.filter((id) => !have.has(id));

    if (missing.length === 0) return 0;

    await prisma.rolePermission.createMany({
      data: missing.map((permissionId) => ({ roleId, permissionId })),
    });
    return missing.length;
  },

  findAllPermissions(): Promise<Permission[]> {
    return prisma.permission.findMany({ orderBy: [{ group: 'asc' }, { code: 'asc' }] });
  },

  findPermissionsByCodes(codes: string[]): Promise<Permission[]> {
    return prisma.permission.findMany({ where: { code: { in: codes } } });
  },

  /** Every permission code granted to an admin user, across all of their roles. */
  async permissionCodesFor(
    adminUserId: string,
    tx: Prisma.TransactionClient = prisma,
  ): Promise<{ roles: string[]; permissions: string[] }> {
    const assignments = await tx.adminUserRole.findMany({
      where: { adminUserId },
      include: { role: { include: withPermissions } },
    });

    const roles = assignments.map((assignment) => assignment.role.code);
    const permissions = new Set<string>();

    for (const assignment of assignments) {
      if (!assignment.role.isActive) continue;
      for (const grant of assignment.role.permissions) permissions.add(grant.permission.code);
    }

    return { roles, permissions: [...permissions].sort() };
  },

  assignRole(
    adminUserId: string,
    roleId: string,
    assignedById: string | null,
    tx: Prisma.TransactionClient = prisma,
  ): Promise<AdminUserRole> {
    return tx.adminUserRole.upsert({
      where: { adminUserId_roleId: { adminUserId, roleId } },
      update: { assignedById },
      create: { adminUserId, roleId, assignedById },
    });
  },

  async revokeRolesExcept(
    adminUserId: string,
    keepRoleIds: string[],
    tx: Prisma.TransactionClient = prisma,
  ): Promise<number> {
    const result = await tx.adminUserRole.deleteMany({
      where: { adminUserId, roleId: { notIn: keepRoleIds } },
    });
    return result.count;
  },

  /**
   * Runs `work` in one transaction that first takes a row lock on the role, so every decision of
   * the form "how many holders would remain" is serialised. Without it two requests that each
   * remove a different holder both count "one other remains" and both proceed.
   */
  withRoleLock<T>(code: string, work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM Role WHERE code = ${code} FOR UPDATE`;
      return work(tx);
    });
  },

  /**
   * A-359 (S3): holds these roles' rows to the end of `tx`. By id, never by code: a role's delete
   * holds the row before it touches the code's index, and locking through that index would take the
   * two in the other order and deadlock with it.
   */
  async lockByIds(ids: readonly string[], tx: Prisma.TransactionClient): Promise<void> {
    if (ids.length === 0) return;
    await tx.$queryRaw`
      SELECT id FROM Role WHERE id IN (${Prisma.join([...ids])}) ORDER BY id FOR UPDATE`;
  },

  /** Holders who can actually sign in: ACTIVE and not soft-deleted. */
  countActiveHolders(
    code: string,
    excludeAdminUserId: string,
    tx: Prisma.TransactionClient = prisma,
  ): Promise<number> {
    return tx.adminUser.count({
      where: {
        id: { not: excludeAdminUserId },
        status: 'ACTIVE',
        deletedAt: null,
        roles: { some: { role: { code } } },
      },
    });
  },

  /**
   * The admins who hold a role. A soft-deleted admin holds nothing (UX-75): it must not keep a
   * role from being deleted, and its permissions need no invalidation. The role's delete cascades
   * to its assignment rows, theirs included.
   */
  adminUserIdsWithRole(
    roleId: string,
    tx: Prisma.TransactionClient = prisma,
  ): Promise<{ adminUserId: string }[]> {
    return tx.adminUserRole.findMany({
      where: { roleId, adminUser: { deletedAt: null } },
      select: { adminUserId: true },
    });
  },

  countRoles(): Promise<number> {
    return prisma.role.count();
  },

  countPermissions(): Promise<number> {
    return prisma.permission.count();
  },
};
