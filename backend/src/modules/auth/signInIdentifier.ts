import { emailSchema, phoneSchema } from '@shared/schemas/auth';

/**
 * A-020 (V1) - what a customer typed to sign in, normalised ONCE: the account lookup, the sign-in
 * throttle's claim, the one-time code and the sign-in journal all use this one value, so no
 * spelling of an identifier can find an account its throttle key does not name.
 *
 * Only an address the ASCII `emailSchema` accepts and a number `phoneSchema` accepts are ever
 * looked up, as those schemas store them: trimmed and lower-cased; digits without `+`, spaces,
 * brackets or dashes. Anything else - an address with an accent, a number in other digits - is no
 * account, without a lookup: the database compares accent- and case-insensitively
 * (utf8mb4_unicode_ci), so looking it up could find an account that an unknown identifier's
 * stand-in key in the throttle does not name, and a 429 would tell whether the account exists.
 */
export interface SignInIdentifier {
  /** What the lookup, the throttle and the journal use. */
  value: string;
  /** The column that may hold it; null when it is neither a valid email nor a valid number. */
  kind: 'EMAIL' | 'PHONE' | null;
}

export function signInIdentifier(raw: string): SignInIdentifier {
  const trimmed = raw.trim();
  if (trimmed.includes('@')) {
    const email = emailSchema.safeParse(trimmed);
    return email.success
      ? { value: email.data, kind: 'EMAIL' }
      : { value: trimmed.toLowerCase(), kind: null };
  }
  const phone = phoneSchema.safeParse(trimmed);
  return phone.success ? { value: phone.data, kind: 'PHONE' } : { value: trimmed, kind: null };
}
