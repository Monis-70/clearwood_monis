import type { Customer, Prisma } from '@prisma/client';

import { prisma } from '../config/prisma';
import { catalogOutbox } from '../events/catalogOutbox';
import { runInTransaction } from '../events/outbox';

import { CLOSED_ENQUIRY_STATUSES, withoutThePerson } from './enquiry.repository';
import { notDeleted } from './helpers';
import { verificationTokenRepository } from './otpChallenge.repository';
import { refreshTokenRepository, type EndSessions } from './refreshToken.repository';
import { alarmRealm } from './signInThrottle.repository';

/** An email address or a phone number a one-time code proved, as the account stores it. */
export interface ProvenIdentifier {
  field: 'email' | 'phone';
  value: string;
}

/**
 * A-246: the account as a reset link's redemption read it - the address the link was mailed to
 * (while it is unspent, the account's own: `spendLinks`), and whether that address was proven.
 */
export interface ResetLink {
  email: string;
  emailProven: boolean;
}

/** A-361 - more of the same write, in its transaction: the end of the account's cooldowns. */
type Alongside = (tx: Prisma.TransactionClient) => Promise<void>;

/** The row still carries the identifier: a claim or a release decided from it holds only then. */
function carrying(identifier: ProvenIdentifier): Prisma.CustomerWhereInput {
  return identifier.field === 'email' ? { email: identifier.value } : { phone: identifier.value };
}

/**
 * A-212 class: every reset and confirmation link of the account still unspent is spent, in the
 * transaction of a write after which they were mailed to an address that is no longer the
 * account's (or the account changed hands): whoever reads that inbox opens nothing here any more.
 */
async function spendLinks(tx: Prisma.TransactionClient, customerId: string): Promise<void> {
  await tx.verificationToken.updateMany({
    where: { principalType: 'CUSTOMER', principalId: customerId, consumedAt: null },
    data: { consumedAt: new Date() },
  });
}

export const customerRepository = {
  findById(id: string): Promise<Customer | null> {
    return prisma.customer.findFirst({ where: { id, ...notDeleted } });
  },

  findByEmail(email: string): Promise<Customer | null> {
    return prisma.customer.findFirst({ where: { email: email.toLowerCase(), ...notDeleted } });
  },

  findByPhone(phone: string): Promise<Customer | null> {
    return prisma.customer.findFirst({ where: { phone, ...notDeleted } });
  },

  create(data: Prisma.CustomerUncheckedCreateInput): Promise<Customer> {
    return prisma.customer.create({ data });
  },

  update(id: string, data: Prisma.CustomerUncheckedUpdateInput): Promise<Customer> {
    return prisma.customer.update({ where: { id }, data });
  },

  /**
   * The customer's own profile change. A-212 class: only on a live account - null when it was
   * closed after the change read it, and nothing was written (the person stays erased); a new
   * email address spends the reset and confirmation links mailed to the old one, in the same
   * transaction. A-246: so does a number proven while the address stays unproven, for the reset
   * links mailed to that address - sent while nothing on the account was proven, they are no
   * proof of whose inbox it is now that someone has proven the number.
   */
  updateProfile(
    id: string,
    data: Prisma.CustomerUncheckedUpdateManyInput,
    changed: { email: boolean; phone: boolean },
  ): Promise<Customer | null> {
    return prisma.$transaction(async (tx) => {
      const { count } = await tx.customer.updateMany({ where: { id, deletedAt: null }, data });
      if (count === 0) return null;
      const updated = await tx.customer.findUniqueOrThrow({ where: { id } });
      if (changed.email) {
        await spendLinks(tx, id);
      } else if (changed.phone && updated.email !== null && updated.emailVerifiedAt === null) {
        await verificationTokenRepository.invalidateOutstanding(
          'CUSTOMER',
          id,
          'PASSWORD_RESET',
          tx,
        );
      }
      return updated;
    });
  },

  /**
   * The email confirmation (A-212 class, S1; A-063), decided on the account's row under its lock:
   * the address is proven on a live account that still has one, and a PENDING_VERIFICATION
   * account becomes ACTIVE - a block, or a closing that landed after the link was read, is never
   * undone. The link is spent here, once, with the confirmation (A-212 sibling).
   *
   * A-246 sibling (the lead's decision, 2026-12-11): on an account whose number is proven while
   * its email is not, the link proves the email only for a signed-in session of that account
   * (`bySession`); without one the answer is 'SIGN_IN_REQUIRED', nothing is written and the link
   * stays unspent, so its owner can sign in and open it again. Null: the account was closed or has
   * no address any more, or the link was spent (or expired) first - nothing was written.
   */
  confirmEmail(
    id: string,
    linkId: string,
    at: Date,
    bySession: boolean,
  ): Promise<Customer | 'SIGN_IN_REQUIRED' | null> {
    return prisma.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<
        {
          status: string;
          hasEmail: bigint | number;
          emailProven: bigint | number;
          phoneProven: bigint | number;
          live: bigint | number;
        }[]
      >`SELECT status, (email IS NOT NULL) AS hasEmail, (emailVerifiedAt IS NOT NULL) AS emailProven,
          (phoneVerifiedAt IS NOT NULL) AS phoneProven, (deletedAt IS NULL) AS live
        FROM Customer WHERE id = ${id} FOR UPDATE`;
      if (!row || Number(row.live) !== 1 || Number(row.hasEmail) !== 1) return null;
      if (!bySession && Number(row.phoneProven) === 1 && Number(row.emailProven) !== 1) {
        return 'SIGN_IN_REQUIRED';
      }
      if (!(await verificationTokenRepository.claim(linkId, tx))) return null;

      await tx.customer.update({
        where: { id },
        data: {
          emailVerifiedAt: at,
          ...(row.status === 'PENDING_VERIFICATION' ? { status: 'ACTIVE' } : {}),
        },
      });
      return tx.customer.findUniqueOrThrow({ where: { id } });
    });
  },

  /**
   * A password sign-in, recorded only on the live, unblocked account it was decided on (A-212
   * class): false when the account was closed or blocked while the password was checked, and
   * nothing was written.
   */
  async registerSuccessfulLogin(id: string): Promise<boolean> {
    const { count } = await prisma.customer.updateMany({
      where: { id, deletedAt: null, status: { not: 'BLOCKED' } },
      data: { failedLoginCount: 0, lockedUntil: null, lastLoginAt: new Date() },
    });
    return count === 1;
  },

  /**
   * A-225 (S1): a sign-in by an identifier the account proved before - recorded only on a live,
   * unblocked row, and a PENDING_VERIFICATION account made ACTIVE by a compare-and-set on that
   * status, both under the row's lock: a block or a closing that landed after the proof read the
   * account is never undone. Null: one did, and nothing was written (the caller reads again).
   */
  signInProven(id: string, at: Date): Promise<Customer | null> {
    return prisma.$transaction(async (tx) => {
      const { count } = await tx.customer.updateMany({
        where: { id, deletedAt: null, status: { not: 'BLOCKED' } },
        data: { failedLoginCount: 0, lockedUntil: null, lastLoginAt: at },
      });
      if (count === 0) return null;
      await tx.customer.updateMany({
        where: { id, status: 'PENDING_VERIFICATION' },
        data: { status: 'ACTIVE' },
      });
      return tx.customer.findUniqueOrThrow({ where: { id } });
    });
  },

  /**
   * BC-76 (S3): a new password lands only on the one the change was decided from - none, for a
   * first password (`passwordHash IS NULL`), else the hash its current password was proven against
   * - so a password set or changed meanwhile is never overwritten by a request that did not prove
   * it. False: it was, and nothing was written. A-223: the account's other sessions end in the same
   * transaction, so a password never changes with them left signed in.
   */
  async replacePassword(
    id: string,
    from: string | null,
    data: Prisma.CustomerUncheckedUpdateManyInput & { passwordHash: string },
    endSessions: EndSessions,
    alongside: Alongside,
  ): Promise<boolean> {
    return prisma.$transaction(async (tx) => {
      const { count } = await tx.customer.updateMany({
        where: { id, passwordHash: from, deletedAt: null },
        data,
      });
      if (count !== 1) return false;
      await refreshTokenRepository.revokeAllForPrincipal(
        'CUSTOMER',
        id,
        endSessions.reason,
        endSessions.exceptFamilyId,
        tx,
      );
      await alongside(tx);
      return true;
    });
  },

  /**
   * A-223: a reset's new password, and every session of the account ended, in one transaction (the
   * link was spent before it, so a failure here sets nothing and the customer asks for another).
   *
   * A-246 (the lead's decision, 2026-12-11): the link proves the address it was mailed to, so the
   * reset decides on the account's row under its lock (S3). It writes nothing (false) once the
   * account was closed (A-212 class), once that address has left it, or once the account proved its
   * number while the address was still unproven when the link was read: whoever reads that inbox
   * need not be the number's owner. On an account with nothing proven the reset is the first proof,
   * and claims the account as a code does (A-001, `claimUnproven`): the email is proven, the
   * unproven number removed (`audit` is written with it) and a PENDING_VERIFICATION account made
   * ACTIVE; a block stays.
   */
  async resetPassword(
    id: string,
    link: ResetLink,
    data: Prisma.CustomerUncheckedUpdateInput & { passwordHash: string },
    reason: string,
    audit: Prisma.AuditLogUncheckedCreateInput,
    alongside: Alongside,
  ): Promise<boolean> {
    return prisma.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<
        {
          email: string | null;
          phone: string | null;
          status: string;
          emailProven: bigint | number;
          phoneProven: bigint | number;
          live: bigint | number;
        }[]
      >`SELECT email, phone, status, (emailVerifiedAt IS NOT NULL) AS emailProven,
          (phoneVerifiedAt IS NOT NULL) AS phoneProven, (deletedAt IS NULL) AS live
        FROM Customer WHERE id = ${id} FOR UPDATE`;
      if (!row || Number(row.live) !== 1 || row.email !== link.email) return false;
      if (Number(row.phoneProven) === 1 && !link.emailProven) return false;

      // Nothing proven (an address proven since the link was read makes this an ordinary reset).
      const claims = Number(row.emailProven) !== 1;
      await tx.customer.update({
        where: { id },
        data: claims
          ? {
              ...data,
              emailVerifiedAt: new Date(),
              phone: null,
              phoneVerifiedAt: null,
              ...(row.status === 'PENDING_VERIFICATION' ? { status: 'ACTIVE' } : {}),
            }
          : data,
      });
      await refreshTokenRepository.revokeAllForPrincipal('CUSTOMER', id, reason, undefined, tx);
      if (claims && row.phone !== null) await tx.auditLog.create({ data: audit });
      await alongside(tx);
      return true;
    });
  },

  /**
   * A-212 (S3): the first proof of anything on an account takes it - one compare-and-set on the
   * row's own columns (still carrying the proven identifier, nothing on it proven, live and not
   * blocked), and in the same transaction every session of the account ends, every reset or
   * confirmation link mailed before it is spent (A-212 class: the address it went to may be the
   * one the claim removes), and the audit row is written. Null: another proof, a block or the
   * account's closing got there first, and nothing was written. The prover's own session is
   * issued after this commits, so it survives.
   */
  claimUnproven(
    id: string,
    identifier: ProvenIdentifier,
    data: Prisma.CustomerUncheckedUpdateManyInput,
    audit: Prisma.AuditLogUncheckedCreateInput,
  ): Promise<Customer | null> {
    return prisma.$transaction(async (tx) => {
      const { count } = await tx.customer.updateMany({
        where: {
          id,
          ...carrying(identifier),
          emailVerifiedAt: null,
          phoneVerifiedAt: null,
          status: { not: 'BLOCKED' },
          deletedAt: null,
        },
        data,
      });
      if (count === 0) return null;

      await tx.refreshToken.updateMany({
        where: { principalType: 'CUSTOMER', principalId: id, revokedAt: null },
        data: { revokedAt: new Date(), revokedReason: 'OWNERSHIP_PROVEN' },
      });
      await spendLinks(tx, id);
      await tx.auditLog.create({ data: audit });
      return tx.customer.findUniqueOrThrow({ where: { id } });
    });
  },

  /**
   * A-212 sibling (S3): an identifier a one-time code proved leaves the account that has another
   * proven identifier - only while the row still carries it unproven, the other proven, live and
   * not blocked - with its audit row, in one transaction; an email address takes the reset and
   * confirmation links mailed to it along (A-212 class). False: the account changed first (its
   * holder moved to a new number or address, a block, a closing), and nothing was written.
   */
  releaseUnproven(
    id: string,
    identifier: ProvenIdentifier,
    audit: Prisma.AuditLogUncheckedCreateInput,
  ): Promise<boolean> {
    const isEmail = identifier.field === 'email';
    return prisma.$transaction(async (tx) => {
      const { count } = await tx.customer.updateMany({
        where: {
          id,
          ...carrying(identifier),
          ...(isEmail
            ? { emailVerifiedAt: null, phoneVerifiedAt: { not: null } }
            : { phoneVerifiedAt: null, emailVerifiedAt: { not: null } }),
          status: { not: 'BLOCKED' },
          deletedAt: null,
        },
        data: isEmail
          ? { email: null, emailVerifiedAt: null }
          : { phone: null, phoneVerifiedAt: null },
      });
      if (count === 0) return false;

      if (isEmail) await spendLinks(tx, id);
      await tx.auditLog.create({ data: audit });
      return true;
    });
  },

  count(): Promise<number> {
    return prisma.customer.count({ where: notDeleted });
  },

  /**
   * BC-29, in one transaction: every session revoked; outstanding reset and confirmation tokens and
   * one-time codes gone; the customer row anonymised (email and phone free for a new account, the
   * reason staff gave for a block or unblock cleared, A-232) and marked CLOSED; addresses, customer
   * group memberships (A-232), wishlists and recently viewed removed; carts and their checkout
   * sessions unlinked and stripped of contact details, kept for the orders they became; the person
   * removed from their closed enquiries and their search history deleted (A-179, lead decision
   * D8); the audit row written with it. Orders, their addresses and tax documents are never
   * touched: they are statutory records (LEAD DECISION, PROJECT_CONTEXT §52).
   *
   * Every statement finds its rows through an index (a scan would lock rows that live checkouts
   * need): checkout sessions through their carts, one-time codes through their destination,
   * enquiries and searches through their customer.
   *
   * S1 (A-212 class): the closure decides on the account's row as it is under its lock, taken
   * first - every statement below, and an enquiry close's (`enquiryRepository.update`), waits for
   * it. A closure that arrives twice at once closes once (the second finds it CLOSED), and a block
   * that landed while the password or code was checked stays: neither writes anything.
   */
  async closeAccount(
    id: string,
    audit: (closed: {
      counts: ClosedAccountCounts;
      statusBefore: string;
    }) => Prisma.AuditLogUncheckedCreateInput,
  ): Promise<AccountClosure> {
    const now = new Date();

    return runInTransaction(async (tx) => {
      const [current] = await tx.$queryRaw<
        { email: string | null; phone: string | null; status: string; live: bigint | number }[]
      >`SELECT email, phone, status, (deletedAt IS NULL) AS live FROM Customer
        WHERE id = ${id} FOR UPDATE`;
      if (!current || Number(current.live) !== 1 || current.status === 'CLOSED') {
        return { outcome: 'ALREADY_CLOSED' };
      }
      if (current.status === 'BLOCKED') return { outcome: 'BLOCKED' };
      const destinations = [current.email, current.phone].filter(
        (value): value is string => value !== null,
      );

      const sessions = await tx.refreshToken.updateMany({
        where: { principalType: 'CUSTOMER', principalId: id, revokedAt: null },
        data: { revokedAt: now, revokedReason: 'ACCOUNT_CLOSED' },
      });
      await tx.verificationToken.deleteMany({
        where: { principalType: 'CUSTOMER', principalId: id },
      });
      // A-020: the addresses its sign-ins came from go with the account.
      await tx.signInThrottle.deleteMany({
        where: { accountKey: id, realm: { in: ['CUSTOMER', alarmRealm('CUSTOMER')] } },
      });
      if (destinations.length > 0) {
        await tx.otpChallenge.deleteMany({ where: { destination: { in: destinations } } });
      }

      await tx.customer.update({
        where: { id },
        data: {
          email: null,
          phone: null,
          name: null,
          passwordHash: null,
          status: 'CLOSED',
          emailVerifiedAt: null,
          phoneVerifiedAt: null,
          defaultAddressId: null,
          marketingOptIn: false,
          acceptsWhatsapp: false,
          lastLoginAt: null,
          failedLoginCount: 0,
          lockedUntil: null,
          avatarMediaId: null,
          referralCode: null,
          notesJson: null,
          // A-232: what staff wrote about the person when blocking or unblocking; its audit row
          // keeps it (statutory), the status history reads it from there.
          statusReason: null,
          deletedAt: now,
        },
      });

      const addresses = await tx.address.deleteMany({ where: { customerId: id } });
      // A-232: a closed account belongs to no group (through `(customerId, groupId)`).
      const groupMemberships = await tx.customerGroupMember.deleteMany({
        where: { customerId: id },
      });
      // A-129: the products the account's lists held are recounted without them.
      const wishedFor = await tx.wishlistItem.findMany({
        where: { wishlist: { customerId: id, deletedAt: null } },
        select: { productId: true },
        distinct: ['productId'],
      });
      const wishlists = await tx.wishlist.deleteMany({ where: { customerId: id } });
      await catalogOutbox.wishlistCounts(
        tx,
        { type: 'Customer', id },
        wishedFor.map((row) => row.productId),
      );
      const recentlyViewed = await tx.recentlyViewed.deleteMany({ where: { customerId: id } });

      // A-179 (lead decision D8): a closed enquiry loses the person now; one still being worked
      // keeps them until it closes (enquiryRepository.update locks this account's row first, as
      // the lock above did here). A search the person typed may name them, so it goes rather
      // than being unlinked; it is analytics, purged at 180 days anyway.
      const enquiries = await tx.enquiry.updateMany({
        where: { customerId: id, status: { in: [...CLOSED_ENQUIRY_STATUSES] }, anonymisedAt: null },
        data: withoutThePerson(now),
      });
      const searches = await tx.searchQueryLog.deleteMany({ where: { customerId: id } });

      const cartIds = (
        await tx.cart.findMany({ where: { customerId: id }, select: { id: true } })
      ).map((cart) => cart.id);

      let checkoutSessions = 0;
      if (cartIds.length > 0) {
        await tx.cartItem.updateMany({
          where: { cartId: { in: cartIds }, note: { not: null } },
          data: { note: null },
        });
        await tx.cart.updateMany({
          where: { id: { in: cartIds }, status: 'ACTIVE' },
          data: { status: 'ABANDONED' },
        });
        await tx.cart.updateMany({
          where: { id: { in: cartIds } },
          data: { customerId: null, activeOwnerKey: null, pincode: null, notesJson: null },
        });

        await tx.checkoutSession.updateMany({
          where: { cartId: { in: cartIds }, customerId: id, status: 'ACTIVE' },
          data: { status: 'EXPIRED' },
        });
        checkoutSessions = (
          await tx.checkoutSession.updateMany({
            where: { cartId: { in: cartIds }, customerId: id },
            data: {
              customerId: null,
              contactEmail: null,
              contactPhone: null,
              addressesJson: null,
              shippingAddressId: null,
              billingAddressId: null,
              customerNote: null,
              giftMessage: null,
            },
          })
        ).count;
      }

      const counts: ClosedAccountCounts = {
        refreshTokensRevoked: sessions.count,
        addressesRemoved: addresses.count,
        groupMembershipsRemoved: groupMemberships.count,
        wishlistsRemoved: wishlists.count,
        recentlyViewedRemoved: recentlyViewed.count,
        cartsUnlinked: cartIds.length,
        checkoutSessionsUnlinked: checkoutSessions,
        enquiriesAnonymised: enquiries.count,
        searchQueriesRemoved: searches.count,
      };
      await tx.auditLog.create({ data: audit({ counts, statusBefore: current.status }) });
      return { outcome: 'CLOSED', counts };
    });
  },
};

/** What a closure did: closed the account, or nothing (already closed; blocked meanwhile). */
export type AccountClosure =
  | { outcome: 'CLOSED'; counts: ClosedAccountCounts }
  | { outcome: 'ALREADY_CLOSED' }
  | { outcome: 'BLOCKED' };

export interface ClosedAccountCounts {
  refreshTokensRevoked: number;
  addressesRemoved: number;
  /** A-232: the customer groups it was in. */
  groupMembershipsRemoved: number;
  wishlistsRemoved: number;
  recentlyViewedRemoved: number;
  cartsUnlinked: number;
  checkoutSessionsUnlinked: number;
  /** A-179: closed enquiries the person was removed from. */
  enquiriesAnonymised: number;
  /** A-179: the person's search history. */
  searchQueriesRemoved: number;
}
