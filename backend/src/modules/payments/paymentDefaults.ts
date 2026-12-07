/**
 * A-026 (D2) - the guest cash-on-delivery limits a new install starts with. The seed writes them
 * once (create-only); the admin's payment settings decide after that. Import-free, so the seed can
 * read them without starting the service container.
 */
export const DEFAULT_COD_CAPS = {
  /** Undelivered COD orders one phone number may have at once. */
  codMaxOpenPerPhone: 2,
  /** Undelivered COD orders one email address may have at once. */
  codMaxOpenPerEmail: 2,
  /** Undelivered COD orders one device (the signed cart cookie) may have at once. */
  codMaxOpenPerDevice: 3,
  /** Undelivered COD orders one public address may place in 24 hours. */
  codMaxPerIpPerDay: 5,
} as const;

/** Off until a real OTP driver can reach shoppers; the API refuses OTP before that. */
export const DEFAULT_COD_GUEST_VERIFICATION = 'OFF' as const;

/**
 * A-038 (D3) - days after delivery before a cash-on-delivery order whose cash nobody recorded as
 * collected goes on the attention queue.
 */
export const DEFAULT_COD_COLLECTION_ALERT_DAYS = 3;
