import type { LoginAttempt, Prisma } from '@prisma/client';

import type { AuthRealm } from '@shared/enums';

import { prisma } from '../config/prisma';
import { clip, COLUMN_SIZES } from '../db/columnSizes';

const size = COLUMN_SIZES.LoginAttempt;

export const loginAttemptRepository = {
  /**
   * A-023 - every attempt is kept: the identifier is whatever the client typed (the schemas take
   * 200 characters, the column 191), so each text field is clipped to its column.
   */
  record(data: Prisma.LoginAttemptUncheckedCreateInput): Promise<LoginAttempt> {
    return prisma.loginAttempt.create({
      data: {
        ...data,
        identifier: clip(data.identifier, size.identifier),
        reason: clip(data.reason, size.reason),
        ip: clip(data.ip, size.ip),
        userAgent: clip(data.userAgent, size.userAgent),
      },
    });
  },

  countRecentFailures(realm: AuthRealm, identifier: string, since: Date): Promise<number> {
    return prisma.loginAttempt.count({
      where: { realm, identifier, success: false, createdAt: { gte: since } },
    });
  },

  listFor(realm: AuthRealm, identifier: string, take = 20): Promise<LoginAttempt[]> {
    return prisma.loginAttempt.findMany({
      where: { realm, identifier },
      orderBy: [{ createdAt: 'desc' }],
      take,
    });
  },

  count(): Promise<number> {
    return prisma.loginAttempt.count();
  },
};
