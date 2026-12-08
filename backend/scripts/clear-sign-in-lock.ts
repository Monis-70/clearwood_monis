// A-020 (lead decision D5): clears an account's sign-in cooldowns from the server - for when no
// admin can sign in to clear them in the admin (DELETE /admin/users/{id}/sign-in-throttles).
// Non-interactive:
//
//   npm run auth:clear-lock -- --email owner@example.com                    -> an admin account
//   npm run auth:clear-lock -- --email shopper@example.com --realm customer -> a customer account
//   npm run auth:clear-lock -- --phone 919876543210                         -> a customer account
//
// Every browser or network cooling down on the account may sign in again at once, and its
// many-clients alarm leaves the attention queue. It goes through signInThrottleService (never raw
// SQL) and writes a SIGN_IN_THROTTLE_CLEARED audit row: actor SYSTEM, the operator's OS user in
// its meta. Exits 1 when no such account exists, 2 on a wrong command line.
import os from 'node:os';

import type { AuthRealm } from '@shared/enums';

import { disconnectPrisma } from '../src/config/prisma';
import { closeDrivers } from '../src/container';
import { signInThrottleService } from '../src/modules/auth/signInThrottle.service';

const USAGE =
  'usage: npm run auth:clear-lock -- (--email <address> [--realm admin|customer] | --phone <number>)';

class UsageError extends Error {}

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  if (index === -1) return undefined;
  const value = process.argv[index + 1];
  if (!value || value.startsWith('--')) throw new UsageError(`${name} needs a value after it`);
  return value.trim();
}

function operator(): string {
  try {
    return os.userInfo().username;
  } catch {
    return 'unknown';
  }
}

function target(): { realm: AuthRealm; email?: string; phone?: string; who: string } {
  const email = flag('--email')?.toLowerCase();
  const phone = flag('--phone')
    ?.replace(/[\s()-]/g, '')
    .replace(/^\+/, '');
  const realm = flag('--realm')?.toLowerCase();

  if (Boolean(email) === Boolean(phone)) throw new UsageError('give --email or --phone, not both');
  if (realm !== undefined && realm !== 'admin' && realm !== 'customer') {
    throw new UsageError('--realm is admin or customer');
  }
  if (phone && realm === 'admin') {
    throw new UsageError('admins sign in by email: use --email for an admin account');
  }

  const chosen: AuthRealm = phone || realm === 'customer' ? 'CUSTOMER' : 'ADMIN';
  return { realm: chosen, email, phone, who: (email ?? phone)! };
}

async function main(): Promise<void> {
  let wanted: ReturnType<typeof target>;
  try {
    wanted = target();
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(`[auth] ${error.message}\n${USAGE}`);
    process.exitCode = 2;
    return;
  }

  const result = await signInThrottleService.clearForOperator({
    realm: wanted.realm,
    email: wanted.email,
    phone: wanted.phone,
    operator: operator(),
  });
  const realm = wanted.realm === 'ADMIN' ? 'admin' : 'customer';

  if (!result) {
    console.error(`[auth] no ${realm} account for ${wanted.who} - nothing was changed`);
    process.exitCode = 1;
    return;
  }

  console.log(
    `[auth] ${wanted.who}: cleared ${result.cleared} sign-in cooldown(s) on the ${realm} account; audited as SIGN_IN_THROTTLE_CLEARED`,
  );
}

main()
  .catch((error: unknown) => {
    console.error(`[auth] clearing failed: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDrivers();
    await disconnectPrisma();
  });
