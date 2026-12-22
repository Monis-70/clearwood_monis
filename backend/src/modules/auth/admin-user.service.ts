import { randomBytes } from 'node:crypto';

import type { Prisma } from '@prisma/client';
import type { Request } from 'express';

import type {
  AdminUserCreateInput,
  AdminUserListQuery,
  AdminUserUpdateInput,
  SignInThrottleListQuery,
} from '@shared/schemas/auth';
import type { AdminUserDto, SignInThrottleDto } from '@shared/types/auth';

import { mailer } from '../../container';
import {
  adminUserRepository,
  type AdminUserWithRoles,
} from '../../repositories/adminUser.repository';
import type { PageResult } from '../../repositories/helpers';
import { verificationTokenRepository } from '../../repositories/otpChallenge.repository';
import { roleRepository, type RoleWithPermissions } from '../../repositories/role.repository';
import { AppError } from '../../utils/AppError';
import { maskRecipient } from '../notifications/maskRecipient';

import { toAdminUserDto } from './admin-auth.service';
import { auditService } from './audit.service';
import { passwordService } from './password.service';
import { rbacService, SUPER_ADMIN_ROLE, type Privilege } from './rbac.service';
import { signInThrottleService } from './signInThrottle.service';
import { tokenService } from './token.service';

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Every admin-user write runs under a row lock on the SUPER_ADMIN role, so "is another active
 * SUPER_ADMIN left?" cannot be answered twice at once by two requests that each remove one.
 * Admin management is rare; serialising it costs nothing measurable.
 */
function underSuperAdminLock<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return roleRepository.withRoleLock(SUPER_ADMIN_ROLE, work);
}

async function loadRoles(
  codes: string[],
  tx?: Prisma.TransactionClient,
): Promise<RoleWithPermissions[]> {
  const roles = await Promise.all(codes.map((code) => roleRepository.findByCode(code, tx)));
  const missing = codes.filter((_, index) => !roles[index]);
  if (missing.length > 0) {
    throw AppError.validation('Unknown role', { roleCodes: missing, field: 'roleCodes' });
  }

  // An inactive role confers nothing, so granting one would only look like it worked.
  const inactive = codes.filter((_, index) => roles[index]?.isActive === false);
  if (inactive.length > 0) {
    throw AppError.validation('Inactive role', { roleCodes: inactive, field: 'roleCodes' });
  }

  return roles as RoleWithPermissions[];
}

/** The caller's privilege, read from MySQL: the permission cache never decides an escalation. */
async function actorPrivilege(req: Request): Promise<Privilege> {
  const actorId = req.auth?.principalId;
  if (!actorId) throw new AppError(401, 'NOT_AUTHENTICATED', 'Authentication required');
  return rbacService.privilegeOfUser(actorId);
}

/** A role may be granted only if everything it confers, the actor already holds. */
function assertGrantable(
  req: Request,
  actor: Privilege,
  roles: RoleWithPermissions[],
  targetId: string | null,
): void {
  const refused = roles.filter(
    (role) => !rbacService.covers(actor, rbacService.privilegeOfRoles([role])),
  );
  if (refused.length === 0) return;

  throw rbacService.refuse(req, {
    code: 'ROLE_NOT_GRANTABLE',
    message: 'You cannot grant a role that carries permissions you do not hold',
    entity: 'AdminUser',
    entityId: targetId,
    details: { roleCodes: refused.map((role) => role.code) },
  });
}

/**
 * A-359 (S3) - the roles a grant is about to give, read again behind their row locks in the grant's
 * own transaction and checked again as they are now: one deleted or switched off since the request
 * read them is refused by name (422), and one that has gained a permission the actor does not hold
 * is not granted (403). A role's edit or delete locks its row too, so it lands before this read or
 * waits for the grant. `read`: the roles as the request read them. Call it before the transaction
 * reads anything else: its snapshot is taken by the first plain read.
 */
async function grantedRolesIn(
  tx: Prisma.TransactionClient,
  req: Request,
  actor: Privilege,
  read: RoleWithPermissions[],
  targetId: string | null,
): Promise<RoleWithPermissions[]> {
  const locked = new Set(read.map((role) => role.id));
  await roleRepository.lockByIds([...locked], tx);
  const roles = await loadRoles(
    read.map((role) => role.code),
    tx,
  );
  // Deleted and made again under its code meanwhile: another role, which nobody asked to give.
  const remade = roles.filter((role) => !locked.has(role.id)).map((role) => role.code);
  if (remade.length > 0) {
    throw AppError.validation('Unknown role', { roleCodes: remade, field: 'roleCodes' });
  }
  assertGrantable(req, actor, roles, targetId);
  return roles;
}

/** An account may be changed only by somebody who holds everything it holds. */
async function assertManageable(
  req: Request,
  actor: Privilege,
  target: AdminUserWithRoles,
  tx: Prisma.TransactionClient,
): Promise<void> {
  if (actor.isSuperAdmin) return;
  if (rbacService.covers(actor, await rbacService.privilegeOfUser(target.id, tx))) return;

  throw rbacService.refuse(req, {
    code: 'ADMIN_USER_NOT_MANAGEABLE',
    message: 'You cannot change an admin who holds permissions you do not',
    entity: 'AdminUser',
    entityId: target.id,
  });
}

function isActiveSuperAdmin(user: AdminUserWithRoles): boolean {
  return (
    user.status === 'ACTIVE' &&
    !user.deletedAt &&
    user.roles.some((assignment) => assignment.role.code === SUPER_ADMIN_ROLE)
  );
}

/** Nobody - the SUPER_ADMIN themselves included - may leave the platform without one. */
async function assertAnotherSuperAdmin(
  req: Request,
  target: AdminUserWithRoles,
  tx: Prisma.TransactionClient,
): Promise<void> {
  if ((await roleRepository.countActiveHolders(SUPER_ADMIN_ROLE, target.id, tx)) > 0) return;

  throw rbacService.refuse(req, {
    code: 'LAST_SUPER_ADMIN',
    message: 'The last active SUPER_ADMIN cannot be disabled, suspended, deleted or demoted',
    entity: 'AdminUser',
    entityId: target.id,
  });
}

export const adminUserService = {
  async list(query: AdminUserListQuery): Promise<PageResult<AdminUserDto>> {
    const page = await adminUserRepository.list(query);
    return { ...page, items: page.items.map(toAdminUserDto) };
  },

  async get(id: string): Promise<AdminUserDto> {
    const user = await adminUserRepository.findById(id);
    if (!user) throw AppError.notFound('Admin user not found', { id });
    return toAdminUserDto(user);
  },

  /** A-020 (ADM-45): the admin's sign-in throttles, one per browser or network. */
  async signInThrottles(
    id: string,
    query: SignInThrottleListQuery,
  ): Promise<PageResult<SignInThrottleDto>> {
    await this.get(id);
    return signInThrottleService.list('ADMIN', id, query);
  },

  /**
   * A-020 (ADM-45): a SUPER_ADMIN (the route's guard) clears them, the many-clients alarm with
   * them. Audited.
   */
  async clearSignInThrottles(req: Request, id: string): Promise<number> {
    await this.get(id);
    return signInThrottleService.clearByStaff(req, 'ADMIN', id);
  },

  /**
   * Without a password the user is INVITED and receives a single-use set-password token. A password
   * chosen by the creator is known to two people, so its owner must replace it at first sign-in.
   */
  async create(req: Request, input: AdminUserCreateInput): Promise<AdminUserDto> {
    const existing = await adminUserRepository.findByEmail(input.email);
    if (existing) {
      throw AppError.conflict('An admin with that email already exists', { field: 'email' });
    }

    if (input.password) {
      passwordService.assertPolicy(input.password, { email: input.email, phone: input.phone });
    }

    // Refused early, before a password is hashed; decided again under the roles' locks (A-359).
    const actor = await actorPrivilege(req);
    const read = await loadRoles(input.roleCodes);
    assertGrantable(req, actor, read, null);

    const actorId = req.auth?.principalId ?? null;
    const passwordHash = await passwordService.hash(
      input.password ?? randomBytes(24).toString('base64url'),
    );

    // One transaction: an account never exists without the roles it was created with. A second
    // request for the same email loses on the unique index and answers 409.
    const user = await underSuperAdminLock(async (tx) => {
      const roles = await grantedRolesIn(tx, req, actor, read, null);
      const created = await adminUserRepository.create(
        {
          email: input.email,
          name: input.name,
          phone: input.phone ?? null,
          passwordHash,
          status: input.password ? 'ACTIVE' : 'INVITED',
          mustChangePassword: true,
          invitedById: actorId,
          invitedAt: new Date(),
        },
        tx,
      );

      for (const role of roles) {
        await roleRepository.assignRole(created.id, role.id, actorId, tx);
      }
      await rbacService.invalidateFor(created.id, tx);
      // A-128: the account commits with its audit row, named by its masked email (UX-76).
      await auditService.recordIn(tx, req, {
        action: 'CREATE',
        entity: 'AdminUser',
        entityId: created.id,
        entityLabel: maskRecipient(created.email),
        meta: { email: created.email, roles: input.roleCodes, invited: !input.password },
      });

      return created;
    });

    if (!input.password) {
      const token = randomBytes(32).toString('base64url');
      await verificationTokenRepository.create({
        purpose: 'ADMIN_INVITE',
        principalType: 'ADMIN_USER',
        principalId: user.id,
        tokenHash: tokenService.hashToken(token),
        expiresAt: new Date(Date.now() + INVITE_TTL_MS),
      });

      await mailer.send({
        to: user.email,
        subject: 'You have been invited to the ClearWood admin panel',
        text: [
          `Hello ${user.name},`,
          '',
          'Use this token on the reset-password screen to set your password. It is valid for 7 days.',
          '',
          token,
        ].join('\n'),
        devToken: token,
      });
    }

    return this.get(user.id);
  },

  async update(req: Request, id: string, input: AdminUserUpdateInput): Promise<AdminUserDto> {
    const actor = await actorPrivilege(req);

    const updated = await underSuperAdminLock(async (tx) => {
      const existing = await adminUserRepository.findById(id, tx);
      if (!existing) throw AppError.notFound('Admin user not found', { id });

      await assertManageable(req, actor, existing, tx);

      if (input.status !== undefined && input.status !== 'ACTIVE' && isActiveSuperAdmin(existing)) {
        await assertAnotherSuperAdmin(req, existing, tx);
      }

      const updated = await adminUserRepository.update(
        id,
        {
          ...(input.name === undefined ? {} : { name: input.name }),
          ...(input.phone === undefined ? {} : { phone: input.phone ?? null }),
          ...(input.status === undefined ? {} : { status: input.status }),
        },
        tx,
      );

      // A-223 class: an account disabled or suspended loses every session with the change itself -
      // its refresh tokens, and its live access tokens through the permission version, so letting
      // it back in later brings none of them back.
      if (input.status !== undefined && input.status !== 'ACTIVE') {
        await rbacService.invalidateFor(id, tx);
        await tokenService.revokeAllForPrincipal(
          'ADMIN_USER',
          id,
          `STATUS_${input.status}`,
          undefined,
          tx,
        );
      }

      // A-128: the edit commits with its audit row.
      await auditService.recordIn(tx, req, {
        action: 'UPDATE',
        entity: 'AdminUser',
        entityId: id,
        entityLabel: maskRecipient(updated.email),
        changes: auditService.diff(
          { name: existing.name, phone: existing.phone, status: existing.status },
          { name: updated.name, phone: updated.phone, status: updated.status },
        ),
      });

      return updated;
    });

    return toAdminUserDto(updated);
  },

  async remove(req: Request, id: string): Promise<void> {
    if (req.auth?.principalId === id) {
      throw AppError.forbidden('You cannot delete your own account');
    }

    const actor = await actorPrivilege(req);

    await underSuperAdminLock(async (tx) => {
      const existing = await adminUserRepository.findById(id, tx);
      if (!existing) throw AppError.notFound('Admin user not found', { id });

      await assertManageable(req, actor, existing, tx);
      if (isActiveSuperAdmin(existing)) await assertAnotherSuperAdmin(req, existing, tx);

      await adminUserRepository.softDelete(id, tx);
      await rbacService.invalidateFor(id, tx);
      // A-223 class: the account and its sessions end together.
      await tokenService.revokeAllForPrincipal('ADMIN_USER', id, 'ACCOUNT_DELETED', undefined, tx);
      // A-128: and its audit row, which keeps its name once it is gone (UX-76).
      await auditService.recordIn(tx, req, {
        action: 'DELETE',
        entity: 'AdminUser',
        entityId: id,
        entityLabel: maskRecipient(existing.email),
        severity: 'WARNING',
        meta: { email: existing.email },
      });
    });
  },

  /**
   * Sets another admin's password (the SMTP reset flow is on hold). Same rule as every other change
   * to an account: only someone who holds everything the target holds, so only a SUPER_ADMIN can do
   * it to a SUPER_ADMIN. Every session of the target ends and they must choose a new password.
   */
  async setPassword(req: Request, id: string, newPassword: string): Promise<AdminUserDto> {
    if (req.auth?.principalId === id) {
      throw AppError.forbidden('Use change-password to change your own password');
    }

    const actor = await actorPrivilege(req);
    const current = await adminUserRepository.findById(id);
    if (!current) throw AppError.notFound('Admin user not found', { id });

    passwordService.assertPolicy(
      newPassword,
      { email: current.email, phone: current.phone },
      'newPassword',
    );
    const passwordHash = await passwordService.hash(newPassword);

    await underSuperAdminLock(async (tx) => {
      const target = await adminUserRepository.findById(id, tx);
      if (!target) throw AppError.notFound('Admin user not found', { id });

      await assertManageable(req, actor, target, tx);

      await adminUserRepository.update(
        id,
        {
          passwordHash,
          passwordChangedAt: new Date(),
          mustChangePassword: true,
          failedLoginCount: 0,
          lockedUntil: null,
          ...(target.status === 'INVITED' ? { status: 'ACTIVE' } : {}),
        },
        tx,
      );
      // Live access tokens carry the permission version; bumping it ends them now, not in 15 min.
      await rbacService.invalidateFor(id, tx);
      // A-223 class: and every session ends with the new password, in the same transaction ...
      await tokenService.revokeAllForPrincipal(
        'ADMIN_USER',
        id,
        'PASSWORD_SET_BY_ADMIN',
        undefined,
        tx,
      );
      // ... and so does every reset or invite link mailed before it.
      for (const purpose of ['PASSWORD_RESET', 'ADMIN_INVITE'] as const) {
        await verificationTokenRepository.invalidateOutstanding('ADMIN_USER', id, purpose, tx);
      }
      // A-128: with its audit row (never the password itself, A-231).
      await auditService.recordIn(tx, req, {
        action: 'PASSWORD_RESET',
        entity: 'AdminUser',
        entityId: id,
        entityLabel: maskRecipient(target.email),
        severity: 'CRITICAL',
        meta: { stage: 'SET_BY_ADMIN', email: target.email },
      });
      // A-020, A-361: a new password lifts every sign-in cooldown on the account.
      await signInThrottleService.forgetAccount(tx, 'ADMIN', id);
    });

    return this.get(id);
  },

  /** Replaces the whole role set; every live access token for that user dies immediately. */
  async assignRoles(req: Request, id: string, roleCodes: string[]): Promise<AdminUserDto> {
    const actor = await actorPrivilege(req);
    const read = await loadRoles(roleCodes);
    assertGrantable(req, actor, read, id);

    const actorId = req.auth?.principalId ?? null;

    await underSuperAdminLock(async (tx) => {
      const roles = await grantedRolesIn(tx, req, actor, read, id);
      const keepsSuperAdmin = roles.some((role) => role.code === SUPER_ADMIN_ROLE);
      const user = await adminUserRepository.findById(id, tx);
      if (!user) throw AppError.notFound('Admin user not found', { id });

      await assertManageable(req, actor, user, tx);
      if (!keepsSuperAdmin && isActiveSuperAdmin(user)) {
        await assertAnotherSuperAdmin(req, user, tx);
      }

      for (const role of roles) {
        await roleRepository.assignRole(id, role.id, actorId, tx);
      }
      const revoked = await roleRepository.revokeRolesExcept(
        id,
        roles.map((role) => role.id),
        tx,
      );
      // Same transaction: the new grants and the death of every old token commit together.
      await rbacService.invalidateFor(id, tx);

      // A-128: and the audit row of the change.
      await auditService.recordIn(tx, req, {
        action: 'ROLE_ASSIGNED',
        entity: 'AdminUser',
        entityId: id,
        entityLabel: maskRecipient(user.email),
        changes: {
          before: { roles: user.roles.map((assignment) => assignment.role.code).sort() },
          after: { roles: [...roleCodes].sort() },
        },
        meta: { revoked },
      });
    });

    return this.get(id);
  },
};
