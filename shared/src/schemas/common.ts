import { z } from 'zod';

import { INDIAN_STATES, PAGINATION } from '../constants';
import { SORT_ORDERS } from '../enums';

/**
 * R2 / R5 — reusable request schemas. Anything that reaches Prisma via `sort` must be constrained
 * to a safe identifier shape (R10) even though Prisma itself parameterises queries.
 */

export const paginationQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(PAGINATION.DEFAULT_PAGE),
  limit: z.coerce.number().int().min(1).max(PAGINATION.MAX_LIMIT).default(PAGINATION.DEFAULT_LIMIT),
});
export type PaginationQuery = z.infer<typeof paginationQuerySchema>;

export const sortQuerySchema = z.object({
  sort: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z][A-Za-z0-9_.]*$/, 'sort must be a field name')
    .optional(),
  order: z.enum(SORT_ORDERS).default(PAGINATION.DEFAULT_ORDER),
});
export type SortQuery = z.infer<typeof sortQuerySchema>;

export const listQuerySchema = paginationQuerySchema.merge(sortQuerySchema);
export type ListQuery = z.infer<typeof listQuerySchema>;

/**
 * R5 for a list that answered every row before it paged (A-115): the default page is the largest
 * one, so a caller that sends no `limit` keeps the answer it had wherever the list fits in it.
 */
export const largePageListQuerySchema = listQuerySchema.extend({
  limit: z.coerce.number().int().min(1).max(PAGINATION.MAX_LIMIT).default(PAGINATION.MAX_LIMIT),
});

/** cuid / cuid2 / ulid all fit this shape; kept permissive but injection-safe. */
export const idSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/, 'invalid id');

export const idParamSchema = z.object({ id: idSchema });
export type IdParam = z.infer<typeof idParamSchema>;

export const slugSchema = z
  .string()
  .min(1)
  .max(160)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'invalid slug');

export const slugParamSchema = z.object({ slug: slugSchema });
export type SlugParam = z.infer<typeof slugParamSchema>;

/** Query strings carry booleans as text; `z.coerce.boolean()` would treat "false" as true. */
export const booleanQuerySchema = z
  .union([z.boolean(), z.enum(['true', 'false', '1', '0', 'yes', 'no'])])
  .transform((value) =>
    typeof value === 'boolean' ? value : value === 'true' || value === '1' || value === 'yes',
  );

/** D5 — money crossing the wire is always an integer paise amount. */
export const paiseSchema = z.number().int().min(0);

/** Rates and percentages are integer basis points: 18% = 1800, 100% = 10000. */
export const basisPointsSchema = z.number().int().min(0).max(1_000_000);

/* ------------------------------------------------------------------ GSTIN */

/**
 * UX-62 (BC-59) - the GST state codes a GSTIN may start with: every state's and union territory's
 * (`INDIAN_STATES`), 28 (Andhra Pradesh before its division, still on GSTN's list) and 97 (Other
 * Territory). 25 (Daman and Diu) is not: it was retired when Daman and Diu merged into 26 in
 * January 2020, and its GSTINs moved to 26.
 */
const GSTIN_STATE_CODES: readonly string[] = [
  ...new Set([...INDIAN_STATES.map((state) => state.gstCode), '28', '97']),
].sort();

const BASE_36 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/**
 * The check character a GSTIN ends with, from the 14 before it: Luhn mod 36. Each character's
 * value (0-9, then A-Z as 10-35) is weighted 1, 2, 1, 2 ... from the left, each product folded to
 * `floor(p / 36) + p % 36` and summed; the check character is the one worth
 * `(36 - sum % 36) % 36`. The GST registration report names the 15th character a check digit
 * (Report of the Joint Committee on Business Processes for GST on Registration, Department of
 * Revenue: https://dor.gov.in/files/inline-documents/Report_on_GST_Registration_0.pdf); GSTN
 * publishes no formula, and this one, which every GSTIN validator uses, matches issued GSTINs such
 * as 27AAACR5055K1Z7 (worked through at https://gstinapi.com/blog/gstin-checksum-algorithm).
 */
function gstinCheckCharacter(first14: string): string {
  let sum = 0;
  for (let index = 0; index < 14; index += 1) {
    const product = BASE_36.indexOf(first14.charAt(index)) * (index % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return BASE_36.charAt((36 - (sum % 36)) % 36);
}

/** What is wrong with `value` as a GSTIN, in the words a form shows; null when it is well formed. */
function gstinProblem(value: string): string | null {
  if (value.length !== 15) return 'A GSTIN is 15 characters';
  if (!/^[0-9A-Z]+$/.test(value)) return 'A GSTIN has only digits and capital letters';
  if (!GSTIN_STATE_CODES.includes(value.slice(0, 2))) {
    return `A GSTIN starts with a GST state code; "${value.slice(0, 2)}" is not one`;
  }
  if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(value.slice(2, 12))) {
    return 'Characters 3 to 12 of a GSTIN are a PAN: five letters, four digits and a letter';
  }
  if (!/^[1-9A-Z]$/.test(value.charAt(12))) {
    return 'The 13th character of a GSTIN is a digit from 1 to 9 or a letter';
  }
  if (value.charAt(13) !== 'Z') return 'The 14th character of a GSTIN is Z';
  if (gstinCheckCharacter(value.slice(0, 14)) !== value.charAt(14)) {
    return 'The last character of this GSTIN does not match the rest: check it for a typo';
  }
  return null;
}

/**
 * UX-62 (BC-59) - the one GSTIN rule, for every GSTIN the API takes: 15 characters, a GST state
 * code, a PAN, the entity number (1-9 or A-Z), `Z` and the check character. As typed, so a
 * lower-case or padded value is refused rather than stored differently from what was sent. It
 * proves the number is well formed, never that it is registered or active.
 */
export const gstinSchema = z.string().superRefine((value, ctx) => {
  const problem = gstinProblem(value);
  if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
});

/* ---------------------------------------------------------- phone numbers */

/** A number shown to customers, as typed: never padded, so what is stored is what was sent. */
function paddingProblem(value: string): string | null {
  return value === value.trim() ? null : 'A phone number has no spaces before or after it';
}

/** What is wrong with `value` as a phone number a shopper can dial; null when it is one. */
function phoneNumberProblem(value: string): string | null {
  const padded = paddingProblem(value);
  if (padded) return padded;
  if (!/^\+?[0-9\s().-]+$/.test(value)) {
    return 'A phone number has only digits, spaces, dashes, dots, brackets and a leading +';
  }
  const digits = value.replace(/\D/g, '').length;
  if (digits < 8 || digits > 15) return 'A phone number has 8 to 15 digits';
  return null;
}

/**
 * The Part H sweep (UX-62's class) - a phone number a shopper dials, as typed: 8 to 15 digits (15
 * is ITU-T E.164's most), with spaces, dashes, dots or brackets between them and a leading +. A
 * mobile, a landline with its STD code or a toll-free number; never words. It proves the number
 * is well formed, never that it is answered.
 */
export const phoneNumberSchema = z.string().superRefine((value, ctx) => {
  const problem = phoneNumberProblem(value);
  if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
});

/** What is wrong with `value` as an Indian mobile number with its country code; null when it is one. */
function indianMobileProblem(value: string): string | null {
  const padded = paddingProblem(value);
  if (padded) return padded;
  if (!/^\+?[0-9\s-]+$/.test(value)) {
    return 'A mobile number has only digits, spaces, dashes and a leading +';
  }
  const digits = value.replace(/\D/g, '');
  if (digits.length === 10) return 'Add the country code: +91 before the ten digits';
  if (digits.length !== 12 || !digits.startsWith('91')) {
    return 'An Indian mobile number is +91 and ten digits';
  }
  if (!/^[6-9]$/.test(digits.charAt(2))) {
    return 'An Indian mobile number starts with 6, 7, 8 or 9 after +91';
  }
  return null;
}

/**
 * The Part H sweep (UX-62's class) - an Indian mobile number with India's country code, as typed
 * (`+91 98765 43210`, `919876543210`): a link that opens a chat or a message, such as WhatsApp's
 * `wa.me`, needs the country code, and an Indian mobile number starts with 6, 7, 8 or 9 (the
 * National Numbering Plan). Spaces and dashes may separate the groups.
 */
export const indianMobileSchema = z.string().superRefine((value, ctx) => {
  const problem = indianMobileProblem(value);
  if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
});

/**
 * A MySQL `TEXT` column holds 65,535 BYTES, and utf8mb4 spends up to three of them on a
 * character a string counts as one (Devanagari, for one): a cap in characters lets a long Hindi
 * text past the column. A field kept in one adds `.superRefine(fitsTextColumn)` to its cap.
 */
export const TEXT_COLUMN_MAX_BYTES = 65_535;

/** The bytes one character (a code point) takes in UTF-8. */
function utf8Size(char: string): number {
  const point = char.codePointAt(0) ?? 0;
  return point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
}

/** The bytes `value` takes in UTF-8, as MySQL stores it. */
export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (const char of value) bytes += utf8Size(char);
  return bytes;
}

/**
 * Refuses a string longer than a `TEXT` column holds: 422 `too_big` on the field. Its `maximum` is
 * in characters, as every other string limit's (A-195: clients say "at most {maximum}
 * characters"): as many characters of THIS text as the bytes hold, never splitting one - 21,845
 * for Hindi, where English would have room for 65,535.
 */
export function fitsTextColumn(value: string, ctx: z.RefinementCtx): void {
  if (utf8ByteLength(value) <= TEXT_COLUMN_MAX_BYTES) return;

  let bytes = 0;
  let fit = 0;
  for (const char of value) {
    bytes += utf8Size(char);
    if (bytes > TEXT_COLUMN_MAX_BYTES) break;
    fit += char.length;
  }

  ctx.addIssue({
    code: z.ZodIssueCode.too_big,
    type: 'string',
    maximum: fit,
    inclusive: true,
    message: `This is too long to save: at most ${fit} characters of this text fit`,
  });
}
