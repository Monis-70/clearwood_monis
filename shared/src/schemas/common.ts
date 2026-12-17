import { z } from 'zod';

import { PAGINATION } from '../constants';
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
