import { Prisma } from '@prisma/client';
import type { Request } from 'express';

import { permissionGroup } from '@shared/enums';
import type { RoleCreateInput, RoleUpdateInput } from '@shared/schemas/auth';
import type { ListQuery } from '@shared/schemas/common';
import type { PermissionDto, RoleDto } from '@shared/types/auth';

import { runInTransaction } from '../../events/outbox';
import type { PageResult } from '../../repositories/helpers';
import {
  roleRepository,
  type RoleWithHolders,
  type RoleWithPermissions,
} from '../../repositories/role.repository';
import { rowLockRepository } from '../../repositories/rowLock.repository';
import { AppError } from '../../utils/AppError';

import { auditService } from './audit.service';
import { rbacService } from './rbac.service';

function toRoleDto(role: RoleWithHolders, includePermissions = false): RoleDto {
  return {
    id: role.id,
    code: role.code,
    name: role.name,
    description: role.description,
    isSystem: role.isSystem,
    position: role.position,
    isActive: role.isActive,
    permissionCount: role.permissions.length,
    adminCount: role._count.users,
    ...(includePermissions
      ? { permissions: role.permissions.map((grant) => grant.permission.code).sort() }
      : {}),
  };
}

async function resolvePermissionIds(codes: string[]): Promise<string[]> {
  if (codes.length === 0) return [];

  const rows = await roleRepository.findPermissionsByCodes(codes);
  const found = new Set(rows.map((row) => row.code));
  const missing = codes.filter((code) => !found.has(code));

  if (missing.length > 0) {
    throw AppError.validation('Unknown permission', { permissions: missing, field: 'permissions' });
  }
  return rows.map((row) => row.id);
}

/**
 * No amplification applies to role DEFINITIONS too: `system.role.*` lets an admin shape roles at
 * or below their own level - never edit one above it (SUPER_ADMIN included), and never make a
 * role confer a permission they do not hold themselves, which would be a self-grant by proxy.
 */
async function assertRoleManageable(
  req: Request,
  role: RoleWithPermissions | null,
  permissions: readonly string[] | undefined,
): Promise<void> {
  const actorId = req.auth?.principalId;
  if (!actorId) throw new AppError(401, 'NOT_AUTHENTICATED', 'Authentication required');

  const actor = await rbacService.privilegeOfUser(actorId);
  if (actor.isSuperAdmin) return;

  if (role && !rbacService.covers(actor, rbacService.privilegeOfRoles([role]))) {
    throw rbacService.refuse(req, {
      code: 'ROLE_NOT_MANAGEABLE',
      message: 'You cannot change a role that carries permissions you do not hold',
      entity: 'Role',
      entityId: role.id,
      details: { role: role.code },
    });
  }

  const notHeld = (permissions ?? []).filter((code) => !actor.permissions.has(code));
  if (notHeld.length > 0) {
    throw rbacService.refuse(req, {
      code: 'ROLE_NOT_MANAGEABLE',
      message: 'You cannot give a role permissions you do not hold',
      entity: 'Role',
      entityId: role?.id ?? null,
      details: { permissions: notHeld },
    });
  }
}

export const roleService = {
  /** A-115: the roles, paged (R5), each with its grant and holder counts (UX-75). */
  async list(query: ListQuery): Promise<PageResult<RoleDto>> {
    const page = await roleRepository.page(query);
    return { ...page, items: page.items.map((role) => toRoleDto(role)) };
  },

  async get(id: string): Promise<RoleDto> {
    const role = await roleRepository.findWithHolders(id);
    if (!role) throw AppError.notFound('Role not found', { id });
    return toRoleDto(role, true);
  },

  /** Grouped for the admin UI's permission matrix. */
  async listPermissions(): Promise<Record<string, PermissionDto[]>> {
    const permissions = await roleRepository.findAllPermissions();
    const grouped: Record<string, PermissionDto[]> = {};

    for (const permission of permissions) {
      const group = permission.group || permissionGroup(permission.code);
      grouped[group] ??= [];
      grouped[group].push({
        id: permission.id,
        code: permission.code,
        name: permission.name,
        group,
        description: permission.description,
        isDangerous: permission.isDangerous,
      });
    }

    return grouped;
  },

  async create(req: Request, input: RoleCreateInput): Promise<RoleDto> {
    if (await roleRepository.findByCode(input.code)) {
      throw AppError.conflict('A role with that code already exists', { field: 'code' });
    }

    const permissionIds = await resolvePermissionIds(input.permissions);
    await assertRoleManageable(req, null, input.permissions);

    // A-128: the role, its grants and its audit row commit together.
    const role = await runInTransaction(async (tx) => {
      const created = await roleRepository.create(
        {
          code: input.code,
          name: input.name,
          description: input.description ?? null,
          position: input.position ?? 100,
          isSystem: false,
        },
        tx,
      );
      if (permissionIds.length > 0) {
        await roleRepository.replacePermissions(created.id, permissionIds, tx);
      }
      await auditService.recordIn(tx, req, {
        action: 'CREATE',
        entity: 'Role',
        entityId: created.id,
        entityLabel: created.name,
        severity: 'NOTICE',
        meta: { code: created.code, permissions: input.permissions },
      });
      return created;
    });

    return this.get(role.id);
  },

  async update(req: Request, id: string, input: RoleUpdateInput): Promise<RoleDto> {
    const role = await roleRepository.findById(id);
    if (!role) throw AppError.notFound('Role not found', { id });

    if (role.isSystem && input.isActive === false) {
      throw AppError.forbidden('A system role cannot be deactivated');
    }

    await assertRoleManageable(req, role, input.permissions);

    const permissionIds = input.permissions
      ? await resolvePermissionIds(input.permissions)
      : undefined;

    // A-223 class: the edit and the end of every holder's live tokens (their permission version)
    // are one write - a holder never keeps a grant the role no longer confers. A-128: with its
    // audit row, the role read under its row's lock (nothing versions a role).
    await runInTransaction(async (tx) => {
      await rowLockRepository.lock(tx, 'Role', id);
      const current = (await roleRepository.findById(id, tx)) ?? role;
      const before = current.permissions.map((grant) => grant.permission.code).sort();
      const updated = await roleRepository.update(
        id,
        {
          ...(input.name === undefined ? {} : { name: input.name }),
          ...(input.description === undefined ? {} : { description: input.description ?? null }),
          ...(input.position === undefined ? {} : { position: input.position }),
          ...(input.isActive === undefined ? {} : { isActive: input.isActive }),
        },
        tx,
      );
      if (permissionIds) await roleRepository.replacePermissions(id, permissionIds, tx);
      const holders = await rbacService.invalidateRole(id, tx);

      await auditService.recordIn(tx, req, {
        action: input.permissions ? 'ROLE_ASSIGNED' : 'UPDATE',
        entity: 'Role',
        entityId: id,
        entityLabel: updated.name,
        severity: 'NOTICE',
        changes: input.permissions
          ? {
              before: { permissions: before },
              after: { permissions: [...input.permissions].sort() },
            }
          : auditService.diff(
              { name: current.name, position: current.position, isActive: current.isActive },
              { name: updated.name, position: updated.position, isActive: updated.isActive },
            ),
        meta: { holdersInvalidated: holders },
      });
    });

    return this.get(id);
  },

  async remove(req: Request, id: string): Promise<void> {
    const role = await roleRepository.findById(id);
    if (!role) throw AppError.notFound('Role not found', { id });
    if (role.isSystem) throw AppError.forbidden('A system role cannot be deleted');

    await assertRoleManageable(req, role, undefined);

    // A-128: the delete and its audit row (keeping the role's name, UX-76) commit together.
    // A-339 (S3): its holders are counted in that transaction, under the role's row lock. An
    // assignment holds that row for its foreign key until it commits, so one landing now is
    // counted, and one that starts later waits for the delete, then finds the role gone: the
    // cascade never takes an assignment with it.
    await runInTransaction(
      async (tx) => {
        if (!(await rowLockRepository.lock(tx, 'Role', id))) {
          throw AppError.notFound('Role not found', { id });
        }
        const holders = await roleRepository.adminUserIdsWithRole(id, tx);
        if (holders.length > 0) {
          throw AppError.conflict('Unassign this role from every admin before deleting it', {
            holders: holders.length,
          });
        }

        await roleRepository.delete(id, tx);
        await auditService.recordIn(tx, req, {
          action: 'DELETE',
          entity: 'Role',
          entityId: id,
          entityLabel: role.name,
          severity: 'WARNING',
          meta: { code: role.code },
        });
      },
      // The count after the lock reads what the assignment ahead of it committed.
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
  },
};
