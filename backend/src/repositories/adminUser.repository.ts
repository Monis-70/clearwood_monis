import type { AdminUser, Prisma } from '@prisma/client';

import type { AdminUserListQuery } from '@shared/schemas/auth';

import { prisma } from '../config/prisma';

import { notDeleted, orderBy, pageResult, skipTake, type PageResult } from './helpers';
import { refreshTokenRepository, type EndSessions } from './refreshToken.repository';

const SORTABLE = ['name', 'email', 'status', 'lastLoginAt', 'createdAt', 'updatedAt'] as const;

/** A-128 - more of the same write, in its transaction: its audit row. */
type Alongside = (tx: Prisma.TransactionClient) => Promise<void>;

const withRoles = {
  roles: { include: { role: true }, orderBy: [{ assignedAt: 'asc' as const }] },
} satisfies Prisma.AdminUserInclude;

export type AdminUserWithRoles = Prisma.AdminUserGetPayload<{ include: typeof withRoles }>;

export const adminUserRepository = {
  findById(id: string, tx: Prisma.TransactionClient = prisma): Promise<AdminUserWithRoles | null> {
    return tx.adminUser.findFirst({ where: { id, ...notDeleted }, include: withRoles });
  },

  findByEmail(email: string): Promise<AdminUserWithRoles | null> {
    return prisma.adminUser.findFirst({
      where: { email: email.toLowerCase(), ...notDeleted },
      include: withRoles,
    });
  },

  async list(query: AdminUserListQuery): Promise<PageResult<AdminUserWithRoles>> {
    const where: Prisma.AdminUserWhereInput = {
      ...notDeleted,
      ...(query.status ? { status: query.status } : {}),
      ...(query.search
        ? {
            OR: [
              { name: { contains: query.search } },
              { email: { contains: query.search.toLowerCase() } },
            ],
          }
        : {}),
    };

    const [items, total] = await Promise.all([
      prisma.adminUser.findMany({
        where,
        ...skipTake(query),
        include: withRoles,
        orderBy: orderBy(query.sort, query.order, SORTABLE, [{ createdAt: 'desc' }]),
      }),
      prisma.adminUser.count({ where }),
    ]);
    return pageResult(items, total, query);
  },

  create(
    data: Prisma.AdminUserUncheckedCreateInput,
    tx: Prisma.TransactionClient = prisma,
  ): Promise<AdminUserWithRoles> {
    return tx.adminUser.create({ data, include: withRoles });
  },

  update(
    id: string,
    data: Prisma.AdminUserUncheckedUpdateInput,
    tx: Prisma.TransactionClient = prisma,
  ): Promise<AdminUserWithRoles> {
    return tx.adminUser.update({ where: { id }, data, include: withRoles });
  },

  softDelete(id: string, tx: Prisma.TransactionClient = prisma): Promise<AdminUser> {
    return tx.adminUser.update({
      where: { id },
      data: { deletedAt: new Date(), status: 'DISABLED' },
    });
  },

  /** Invalidates every live access token for this user without waiting for expiry. */
  bumpPermissionVersion(id: string, tx: Prisma.TransactionClient = prisma): Promise<AdminUser> {
    return tx.adminUser.update({
      where: { id },
      data: { permissionVersion: { increment: 1 } },
    });
  },

  registerSuccessfulLogin(id: string, ip: string | null): Promise<AdminUser> {
    return prisma.adminUser.update({
      where: { id },
      data: { failedLoginCount: 0, lockedUntil: null, lastLoginAt: new Date(), lastLoginIp: ip },
    });
  },

  /**
   * A sign-in's rehash under the current hashing profile (BC-76 class, S3): written only over the
   * hash the sign-in just proved, so a password changed or reset meanwhile is never put back to the
   * one before it. False: it was, and nothing was written.
   */
  async rehashPassword(id: string, from: string, passwordHash: string): Promise<boolean> {
    const { count } = await prisma.adminUser.updateMany({
      where: { id, passwordHash: from },
      data: { passwordHash },
    });
    return count === 1;
  },

  /**
   * A-212 sibling (S3): an invitee's first password makes the account ACTIVE only while it is still
   * INVITED - one compare-and-set on its own status - so an invitee disabled while the invite was
   * being accepted stays disabled. False: it was no longer INVITED, and nothing was written. A-223:
   * any session of the account ends in the same transaction.
   */
  /** `db`: the caller's transaction (A-128: the reset's, with its link and its audit row). */
  async activateInvited(
    id: string,
    data: Prisma.AdminUserUncheckedUpdateManyInput,
    reason: string,
    db?: Prisma.TransactionClient,
  ): Promise<boolean> {
    const activate = async (tx: Prisma.TransactionClient) => {
      const { count } = await tx.adminUser.updateMany({
        where: { id, status: 'INVITED', deletedAt: null },
        data: { ...data, status: 'ACTIVE' },
      });
      if (count !== 1) return false;
      await refreshTokenRepository.revokeAllForPrincipal('ADMIN_USER', id, reason, undefined, tx);
      return true;
    };
    return db ? activate(db) : prisma.$transaction(activate);
  },

  /**
   * BC-76 sibling (S3): a changed password lands only over the hash its current password was just
   * proven against, so a password changed or reset meanwhile is never overwritten by a request
   * that proved the one before it. False: it was, and nothing was written. A-223: the account's
   * other sessions end in the same transaction.
   */
  async replacePassword(
    id: string,
    from: string,
    data: Prisma.AdminUserUncheckedUpdateManyInput & { passwordHash: string },
    endSessions: EndSessions,
    alongside?: Alongside,
  ): Promise<boolean> {
    return prisma.$transaction(async (tx) => {
      const { count } = await tx.adminUser.updateMany({
        where: { id, passwordHash: from, deletedAt: null },
        data,
      });
      if (count !== 1) return false;
      await refreshTokenRepository.revokeAllForPrincipal(
        'ADMIN_USER',
        id,
        endSessions.reason,
        endSessions.exceptFamilyId,
        tx,
      );
      await alongside?.(tx);
      return true;
    });
  },

  /**
   * A-223: a reset's new password, and every session of the account ended, in one transaction.
   * A-212 class (S3): only on an account that still exists - false when it was deleted after the
   * link was read, and nothing was written.
   */
  async resetPassword(
    id: string,
    data: Prisma.AdminUserUncheckedUpdateManyInput & { passwordHash: string },
    reason: string,
    db?: Prisma.TransactionClient,
  ): Promise<boolean> {
    const reset = async (tx: Prisma.TransactionClient) => {
      const { count } = await tx.adminUser.updateMany({ where: { id, deletedAt: null }, data });
      if (count !== 1) return false;
      await refreshTokenRepository.revokeAllForPrincipal('ADMIN_USER', id, reason, undefined, tx);
      return true;
    };
    return db ? reset(db) : prisma.$transaction(reset);
  },
};
