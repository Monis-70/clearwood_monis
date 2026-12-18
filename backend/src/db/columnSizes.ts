/**
 * The sizes of the columns a request fills, as `prisma/schema.prisma` declares them
 * (`@db.VarChar(n)`, in characters), and the one way to make a value fit one.
 *
 * MySQL's strict mode refuses a value longer than its column, so the write it rides on fails
 * (AUDIT A-023: a long User-Agent could not sign in or place an order, and lost every audit row it
 * touched). Whatever a request says about itself - its User-Agent, its Referer, its address - and
 * every field of an audit row is therefore clipped or validated against these sizes before it is
 * written. Prisma cannot read a size back from the schema, so they are repeated here, once:
 * `tests/request-context.test.ts` reads the schema and fails when a size here and the schema
 * disagree, or when a request-context column in the schema is missing from this list.
 */
export const COLUMN_SIZES = {
  AuditLog: {
    actorType: 64,
    actorId: 64,
    actorName: 255,
    actorEmail: 191,
    realm: 64,
    action: 64,
    entity: 64,
    entityId: 64,
    entityLabel: 191,
    severity: 64,
    requestId: 64,
    ip: 45,
    userAgent: 512,
  },
  LoginAttempt: { identifier: 191, reason: 1000, ip: 191, userAgent: 512 },
  RefreshToken: { ip: 45, userAgent: 512 },
  AdminUser: { lastLoginIp: 45 },
  OtpChallenge: { ip: 45 },
  Order: { ipAddress: 45, userAgent: 512, referrer: 512 },
  Enquiry: { ip: 45, userAgent: 512 },
  SearchQueryLog: { rawQuery: 255, normalizedQuery: 191, ip: 45 },
  NotificationLog: { subject: 255 },
} as const;

/** A MySQL `TEXT` column (`@db.Text`, such as `AuditLog.meta`) holds this many BYTES. */
export const TEXT_MAX_BYTES = 65_535;

/**
 * A MySQL `INT` column (`Int` in schema.prisma: every count, position, measure and paise amount)
 * holds a whole number in this range; strict mode refuses one outside it.
 */
export const INT_MIN = -2_147_483_648;
export const INT_MAX = 2_147_483_647;

const sizes = COLUMN_SIZES;

/** The most of a User-Agent that every column keeping one can hold. */
export const USER_AGENT_MAX = Math.min(
  sizes.AuditLog.userAgent,
  sizes.LoginAttempt.userAgent,
  sizes.RefreshToken.userAgent,
  sizes.Order.userAgent,
  sizes.Enquiry.userAgent,
);

/** The most of a Referer the order keeps. */
export const REFERRER_MAX = sizes.Order.referrer;

/**
 * The longest address every address column can hold: 45 characters, which is also the longest
 * textual IPv6 address (`ffff:ffff:ffff:ffff:ffff:ffff:255.255.255.255`).
 */
export const IP_MAX = Math.min(
  sizes.AuditLog.ip,
  sizes.LoginAttempt.ip,
  sizes.RefreshToken.ip,
  sizes.AdminUser.lastLoginIp,
  sizes.OtpChallenge.ip,
  sizes.Order.ipAddress,
  sizes.Enquiry.ip,
  sizes.SearchQueryLog.ip,
);

/**
 * `value` cut to at most `max` characters, counted as MySQL counts them: by code point, so an
 * emoji is one character and is never cut in half (half of one is not valid text to store).
 */
export function clip(value: string, max: number): string;
export function clip(value: string | null | undefined, max: number): string | null;
export function clip(value: string | null | undefined, max: number): string | null {
  if (value === null || value === undefined) return null;
  // At most `max` UTF-16 units is at most `max` code points: the common case costs nothing.
  if (value.length <= max) return value;
  const points = Array.from(value);
  return points.length <= max ? value : points.slice(0, max).join('');
}
