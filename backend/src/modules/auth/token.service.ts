import { createHash, randomBytes, randomUUID } from 'node:crypto';

import type { Prisma } from '@prisma/client';
import jwt, { type JwtPayload, type SignOptions } from 'jsonwebtoken';

import type { AuthRealm, PrincipalType } from '@shared/enums';

import { logger } from '../../config/logger';
import { refreshTokenRepository } from '../../repositories/refreshToken.repository';
import { AppError } from '../../utils/AppError';
import { deviceLabelFrom } from '../../utils/deviceLabel';

import { realmConfig, type RealmConfig } from './realm.config';

/**
 * Access tokens are short-lived JWTs. Refresh tokens are 256-bit random strings that exist in the
 * database only as sha256 hashes — a database leak cannot be replayed as a session.
 */

export interface AccessTokenClaims extends JwtPayload {
  sub: string;
  realm: AuthRealm;
  typ: 'access';
  /** Refresh-token family id: the stable session identifier. */
  sid: string;
  /** Permission version — bumped on any role change so live tokens die immediately. */
  ver: number;
  perms?: string[];
}

export interface IssuedRefreshToken {
  /** The only time the plaintext exists. It goes straight into an httpOnly cookie. */
  token: string;
  familyId: string;
  expiresAt: Date;
  id: string;
}

export interface RefreshContext {
  ip?: string | null;
  userAgent?: string | null;
  deviceLabel?: string | null;
}

const REFRESH_TOKEN_BYTES = 32;

/**
 * The one algorithm both realms sign and accept. Pinned on BOTH sides: without `algorithms` on
 * verify, the library would take the token header's word for how it was signed.
 */
const ACCESS_TOKEN_ALGORITHM = 'HS256' as const;

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** A signature can be valid over a payload we never issued; the shape is checked too. */
function hasAccessTokenShape(claims: JwtPayload | string): claims is AccessTokenClaims {
  if (typeof claims === 'string') return false;
  return (
    typeof claims.sub === 'string' &&
    claims.sub.length > 0 &&
    typeof claims.sid === 'string' &&
    claims.sid.length > 0 &&
    Number.isInteger(claims.ver) &&
    (claims.perms === undefined || Array.isArray(claims.perms))
  );
}

function ttlToMs(ttl: string): number {
  const match = /^(\d+)([smhd])$/.exec(ttl.trim());
  if (!match) throw new Error(`invalid TTL "${ttl}" — use 15m, 24h, 30d …`);

  const amount = Number(match[1]);
  const unit = match[2] as 's' | 'm' | 'h' | 'd';
  const multiplier = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[unit];
  return amount * multiplier;
}

export const tokenService = {
  ttlToMs,
  hashToken,

  accessTokenTtlSeconds(realm: AuthRealm): number {
    return Math.floor(ttlToMs(realmConfig(realm).accessTtl) / 1000);
  },

  /**
   * Customer tokens deliberately carry no permission list — the storefront has no RBAC, and a
   * smaller token keeps the cookie well under the 4KB limit.
   */
  signAccessToken(
    realm: AuthRealm,
    principal: { id: string; permissionVersion?: number },
    options: { sessionId: string; permissions?: string[] },
  ): string {
    const config = realmConfig(realm);

    const payload: Record<string, unknown> = {
      realm,
      typ: 'access',
      sid: options.sessionId,
      ver: principal.permissionVersion ?? 1,
    };

    if (realm === 'ADMIN' && options.permissions) {
      payload.perms = options.permissions;
    }

    const signOptions: SignOptions = {
      algorithm: ACCESS_TOKEN_ALGORITHM,
      subject: principal.id,
      audience: config.audience,
      issuer: config.issuer,
      expiresIn: config.accessTtl as SignOptions['expiresIn'],
      jwtid: randomUUID(),
    };

    return jwt.sign(payload, config.accessSecret, signOptions);
  },

  /** Throws TOKEN_EXPIRED / TOKEN_INVALID — never leaks why beyond those two codes. */
  verifyAccessToken(realm: AuthRealm, token: string): AccessTokenClaims {
    const config = realmConfig(realm);

    try {
      const claims = jwt.verify(token, config.accessSecret, {
        algorithms: [ACCESS_TOKEN_ALGORITHM],
        audience: config.audience,
        issuer: config.issuer,
      });

      if (!hasAccessTokenShape(claims) || claims.typ !== 'access' || claims.realm !== realm) {
        throw new AppError(401, 'TOKEN_INVALID', 'This token is not valid for this realm');
      }
      return claims;
    } catch (error) {
      if (error instanceof AppError) throw error;
      if (error instanceof jwt.TokenExpiredError) {
        throw new AppError(401, 'TOKEN_EXPIRED', 'Your session has expired');
      }
      throw new AppError(401, 'TOKEN_INVALID', 'Invalid authentication token');
    }
  },

  async issueRefreshToken(
    realm: AuthRealm,
    principalId: string,
    context: RefreshContext = {},
    familyId: string = randomUUID(),
    parentId: string | null = null,
  ): Promise<IssuedRefreshToken> {
    const config = realmConfig(realm);
    const token = randomBytes(REFRESH_TOKEN_BYTES).toString('base64url');
    const expiresAt = new Date(Date.now() + ttlToMs(config.refreshTtl));

    const row = await refreshTokenRepository.create({
      principalType: config.principalType,
      principalId,
      tokenHash: hashToken(token),
      familyId,
      parentId,
      expiresAt,
      ip: context.ip ?? null,
      userAgent: context.userAgent ?? null,
      // UX-77 - a client that names no device gets one from its User-Agent ("Chrome on Windows").
      deviceLabel: context.deviceLabel ?? deviceLabelFrom(context.userAgent),
    });

    return { token, familyId, expiresAt, id: row.id };
  },

  /**
   * Rotation with reuse detection: the presented token is marked used and replaced by a sibling in
   * the same family. Presenting an already-used token means it leaked — the whole family dies.
   *
   * The "mark used" is an atomic claim, so two concurrent refreshes with the same token cannot
   * both win: the loser is treated exactly like a replay. A family revoked while the winner was
   * issuing its child (reuse detected elsewhere, or a logout) is re-checked after the insert, so
   * no live token can survive a revocation that raced it.
   */
  async rotateRefreshToken(
    realm: AuthRealm,
    presentedToken: string,
    context: RefreshContext = {},
  ): Promise<{ issued: IssuedRefreshToken; principalId: string }> {
    const config = realmConfig(realm);
    const existing = await refreshTokenRepository.findByHash(hashToken(presentedToken));

    if (!existing || existing.principalType !== config.principalType) {
      throw new AppError(401, 'TOKEN_INVALID', 'Invalid refresh token');
    }

    const reuseDetected = async (): Promise<AppError> => {
      await refreshTokenRepository.revokeFamily(existing.familyId, 'TOKEN_REUSE_DETECTED');
      logger.warn(
        { familyId: existing.familyId, principalId: existing.principalId, realm },
        'refresh token reuse detected — session family revoked',
      );
      return new AppError(401, 'TOKEN_REUSE', 'This session has been revoked for your safety', {
        familyId: existing.familyId,
      });
    };

    if (existing.usedAt) throw await reuseDetected();

    if (existing.revokedAt) {
      throw new AppError(401, 'TOKEN_INVALID', 'This session has been revoked');
    }

    if (existing.expiresAt.getTime() <= Date.now()) {
      throw new AppError(401, 'TOKEN_EXPIRED', 'Your session has expired');
    }

    if (!(await refreshTokenRepository.claim(existing.id))) {
      const current = await refreshTokenRepository.findById(existing.id);
      // Another request rotated this exact token a moment ago: indistinguishable from a replay.
      if (current?.usedAt) throw await reuseDetected();
      throw new AppError(401, 'TOKEN_INVALID', 'This session has been revoked');
    }

    const issued = await this.issueRefreshToken(
      realm,
      existing.principalId,
      {
        ip: context.ip ?? existing.ip,
        userAgent: context.userAgent ?? existing.userAgent,
        deviceLabel: context.deviceLabel ?? existing.deviceLabel,
      },
      existing.familyId,
      existing.id,
    );

    // A revocation that ran between the claim and the insert could not see the new row.
    const parent = await refreshTokenRepository.findById(existing.id);
    if (parent?.revokedAt) {
      const reason = parent.revokedReason ?? 'REVOKED';
      await refreshTokenRepository.revokeFamily(existing.familyId, reason);

      if (reason === 'TOKEN_REUSE_DETECTED') {
        throw new AppError(401, 'TOKEN_REUSE', 'This session has been revoked for your safety', {
          familyId: existing.familyId,
        });
      }
      throw new AppError(401, 'TOKEN_INVALID', 'This session has been revoked');
    }

    return { issued, principalId: existing.principalId };
  },

  async resolveFamily(realm: AuthRealm, presentedToken: string) {
    const config = realmConfig(realm);
    const row = await refreshTokenRepository.findByHash(hashToken(presentedToken));
    return row && row.principalType === config.principalType ? row : null;
  },

  revokeFamily(familyId: string, reason: string, db?: Prisma.TransactionClient): Promise<number> {
    return refreshTokenRepository.revokeFamily(familyId, reason, db);
  },

  revokeAllForPrincipal(
    principalType: PrincipalType,
    principalId: string,
    reason: string,
    exceptFamilyId?: string,
    db?: Prisma.TransactionClient,
  ): Promise<number> {
    return refreshTokenRepository.revokeAllForPrincipal(
      principalType,
      principalId,
      reason,
      exceptFamilyId,
      db,
    );
  },

  config(realm: AuthRealm): RealmConfig {
    return realmConfig(realm);
  },
};
