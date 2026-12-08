import { createHash } from 'node:crypto';
import { BlockList, isIP } from 'node:net';

import type { Prisma } from '@prisma/client';
import type { PaymentSettingsDto } from '@shared/types/order';

import { otpDeliverable } from '../../config/env';
import { customerRepository } from '../../repositories/customer.repository';
import {
  codGuardRepository,
  orderRepository,
  type CodIdentityKeys,
} from '../../repositories/order.repository';

/**
 * A-026 (lead decision D2) - guest cash on delivery: caps now, a confirmed mobile number when a
 * code can reach one.
 *
 * Cash on delivery confirms an order and takes stock off sale with nobody's money behind it, so
 * one buyer may hold only a few undelivered COD orders at once: per phone number, per email, per
 * device (the signed cart cookie) and, over 24 hours, per connection - the payment settings say
 * how many. The count that decides is made inside the placement's transaction after the rows of
 * its keys are locked (`codGuardRepository.lockIn`), so placements racing for the same phone are
 * counted one after another and the cap holds under any concurrency. Counts made while showing
 * the session are a forecast only.
 *
 * A connection that is not a public address (loopback, a private or carrier network) is never
 * counted: behind a proxy that does not forward the client's address every shopper would share it.
 */

export type CodCapKind = 'PHONE' | 'EMAIL' | 'DEVICE' | 'IP';

const NOT_PUBLIC = new BlockList();
NOT_PUBLIC.addSubnet('0.0.0.0', 8, 'ipv4');
NOT_PUBLIC.addSubnet('10.0.0.0', 8, 'ipv4');
NOT_PUBLIC.addSubnet('100.64.0.0', 10, 'ipv4');
NOT_PUBLIC.addSubnet('127.0.0.0', 8, 'ipv4');
NOT_PUBLIC.addSubnet('169.254.0.0', 16, 'ipv4');
NOT_PUBLIC.addSubnet('172.16.0.0', 12, 'ipv4');
NOT_PUBLIC.addSubnet('192.168.0.0', 16, 'ipv4');
NOT_PUBLIC.addAddress('::', 'ipv6');
NOT_PUBLIC.addAddress('::1', 'ipv6');
NOT_PUBLIC.addSubnet('fc00::', 7, 'ipv6');
NOT_PUBLIC.addSubnet('fe80::', 10, 'ipv6');

/** The address as stored on the order when it is a public one, else null (never counted). */
export function countableIp(ip: string | null | undefined): string | null {
  if (!ip) return null;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  const address = mapped ? mapped[1]! : ip;
  const family = isIP(address);
  if (family === 0) return null;
  return NOT_PUBLIC.check(address, family === 4 ? 'ipv4' : 'ipv6') ? null : ip;
}

function keyHash(kind: string, value: string): string {
  return createHash('sha256').update(`cod:${kind}:${value}`).digest('hex');
}

/** The guard rows a placement locks: a hash of each key, never the phone or email itself. */
export function guardKeysOf(identity: CodIdentityKeys): string[] {
  return [
    identity.phone ? keyHash('phone', identity.phone) : null,
    identity.email ? keyHash('email', identity.email) : null,
    identity.deviceId ? keyHash('device', identity.deviceId) : null,
    identity.ip ? keyHash('ip', identity.ip) : null,
  ]
    .filter((key): key is string => key !== null)
    .sort();
}

/**
 * The longest window a cap counts over: COD orders from one connection in a day. The retention
 * purge keeps a guard row at least this long after its last use (A-114).
 */
export const COD_CAP_WINDOW_MS = 24 * 60 * 60_000;

export const codLimits = {
  /**
   * Who a COD placement is: a guest by the contact the session holds and the cookie's device; a
   * signed-in customer by the account's own phone and email (no device: the account is the buyer).
   */
  async identityOf(
    owner: { customerId: string | null; sessionId: string | null },
    contact: { email: string | null; phone: string | null },
    ip: string | null | undefined,
  ): Promise<CodIdentityKeys> {
    if (owner.customerId) {
      const customer = await customerRepository.findById(owner.customerId);
      return {
        phone: customer?.phone ?? null,
        email: customer?.email ?? null,
        deviceId: null,
        ip: countableIp(ip),
      };
    }
    return {
      phone: contact.phone,
      email: contact.email,
      deviceId: owner.sessionId,
      ip: countableIp(ip),
    };
  },

  /** The first cap this identity has reached, or null while there is room for one more. */
  async reached(
    identity: CodIdentityKeys,
    settings: PaymentSettingsDto,
    now = new Date(),
    db?: Prisma.TransactionClient,
  ): Promise<CodCapKind | null> {
    const counts = await orderRepository.countOpenCod(
      identity,
      new Date(now.getTime() - COD_CAP_WINDOW_MS),
      db,
    );
    if (identity.phone && counts.phone >= settings.codMaxOpenPerPhone) return 'PHONE';
    if (identity.email && counts.email >= settings.codMaxOpenPerEmail) return 'EMAIL';
    if (identity.deviceId && counts.device >= settings.codMaxOpenPerDevice) return 'DEVICE';
    if (identity.ip && counts.ip >= settings.codMaxPerIpPerDay) return 'IP';
    return null;
  },

  /** Before the placement's transaction: every key it will lock has its row. */
  prepare(identity: CodIdentityKeys): Promise<void> {
    return codGuardRepository.ensure(guardKeysOf(identity));
  },

  /** In the placement's transaction: lock the keys, then count with nobody else counting them. */
  async reachedIn(
    tx: Prisma.TransactionClient,
    identity: CodIdentityKeys,
    settings: PaymentSettingsDto,
  ): Promise<CodCapKind | null> {
    await codGuardRepository.lockIn(tx, guardKeysOf(identity));
    return this.reached(identity, settings, new Date(), tx);
  },

  /**
   * D2 - whether this checkout must confirm its mobile number before paying on delivery: a guest,
   * while the settings ask for it AND a code can reach them (otherwise the setting is not in
   * effect), until the session's current number is the one a code confirmed.
   */
  needsCode(
    owner: { customerId: string | null },
    session: { contactPhone: string | null; contactVerifiedPhone: string | null },
    settings: PaymentSettingsDto,
  ): boolean {
    if (owner.customerId) return false;
    if (settings.codGuestVerification !== 'OTP' || !otpDeliverable) return false;
    return !isPhoneVerified(session);
  },
};

/** The session's mobile number is the one a code confirmed (a changed number is not). */
export function isPhoneVerified(session: {
  contactPhone: string | null;
  contactVerifiedPhone: string | null;
}): boolean {
  return session.contactPhone !== null && session.contactVerifiedPhone === session.contactPhone;
}

/** `919810000123` -> `********0123`: enough for the shopper to recognise, nothing more. */
export function maskPhone(phone: string): string {
  return phone.length <= 4 ? phone : `${'*'.repeat(phone.length - 4)}${phone.slice(-4)}`;
}
