import { OpenAPIRegistry, extendZodWithOpenApi } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';

// Must run before any `.openapi()` / `registry.register()` call.
extendZodWithOpenApi(z);

/** R7 — Zod schemas are the single source of truth; the spec is generated, never hand-written. */
export const registry = new OpenAPIRegistry();

export const errorBodySchema = registry.register(
  'ErrorResponse',
  z
    .object({
      success: z.literal(false),
      error: z.object({
        code: z.string().openapi({ example: 'VALIDATION_ERROR' }),
        message: z.string(),
        details: z.any().nullable(),
        traceId: z.string().uuid(),
      }),
    })
    .openapi({ description: 'The single error envelope used by every endpoint (R3).' }),
);

export function successBodySchema<T extends z.ZodTypeAny>(data: T) {
  return z.object({
    success: z.literal(true),
    data,
    meta: z.record(z.any()).nullable(),
  });
}

export function jsonContent<T extends z.ZodTypeAny>(schema: T, description: string) {
  return { description, content: { 'application/json': { schema } } };
}

/** What `noContent()` sends: 200, the success envelope and `data: null` - never a bare 204. */
export const nullDataResponse = jsonContent(successBodySchema(z.null()), 'Done (data is null)');

/** Attached to every registered path so the error envelope is documented once. */
export const commonErrorResponses = {
  422: jsonContent(errorBodySchema, 'Validation failed'),
  429: jsonContent(errorBodySchema, 'Rate limited'),
  500: jsonContent(errorBodySchema, 'Unexpected error'),
};

/** S4 - how the date filters of a list read; added to the description of every such list. */
export const IST_DATE_FILTERS =
  'Date filters are IST calendar days: a `YYYY-MM-DD` start counts from 00:00 IST that day and a ' +
  '`YYYY-MM-DD` end keeps that whole day, the end being exclusive (a half-open range). An ISO ' +
  '8601 instant is used as given; a date-time without a zone is read as IST.';

/** R5 (A-115) - the `meta` every list answers, documented once. */
export const paginationMetaSchema = registry.register(
  'PaginationMeta',
  z
    .object({
      page: z.number().int(),
      limit: z.number().int(),
      total: z.number().int(),
      totalPages: z.number().int().openapi({ description: '`ceil(total / limit)`: 0 when empty' }),
      hasNext: z.boolean(),
    })
    .openapi({ description: 'R5: what every list answers beside its rows.' }),
);

/** A list's success body: its rows and R5's `meta` (A-115). */
export function pagedBodySchema<T extends z.ZodTypeAny>(item: T) {
  return z.object({
    success: z.literal(true),
    data: z.array(item),
    meta: paginationMetaSchema,
  });
}

/** R5 and A-106 - how every list pages and sorts; added to the description of each list. */
export const PAGED_LIST =
  'Paged (R5): `page`, `limit` (1-100) and `meta { page, limit, total, totalPages, hasNext }`. ' +
  '`sort` names one of the keys the list sorts by, in the direction of `order`; any other is ' +
  '422 VALIDATION_ERROR with `details { field: "sort", allowed }` naming them.';

/** D7 (A-175) - how the customer, enquiry and audit-log exports answer, documented once. */
export const RECORD_EXPORT =
  'A CSV (UTF-8 with a BOM, formula-injection safe) of every row the list\u2019s filters match, ' +
  'newest first, unpaged (`page`, `limit`, `sort` and `order` are ignored). Read ' +
  'EXPORT_BATCH_ROWS rows at a time and written as read. More than RECORD_EXPORT_MAX_ROWS rows ' +
  'is refused before anything is read: 422 EXPORT_TOO_LARGE with `details { cap, matched }` - ' +
  'narrow the filters and export again. Dates are IST, as their headers say. Only what the list ' +
  'shows, never a closed account\u2019s details. Audited (who, the filters, the rows) and rate ' +
  'limited per admin. A-150: a failure before the first row is an error answer (503 ' +
  'SERVICE_UNAVAILABLE with Retry-After, else 500); one after it cuts the connection, so the ' +
  'download is visibly incomplete.';

/** A CSV download's answers beside the common errors (A-150, D7). */
export const csvDownloadResponses = {
  200: { description: 'text/csv', content: { 'text/csv': { schema: z.string() } } },
  422: jsonContent(errorBodySchema, 'VALIDATION_ERROR, or EXPORT_TOO_LARGE { cap, matched }'),
  503: jsonContent(errorBodySchema, 'SERVICE_UNAVAILABLE (Retry-After): nothing was sent'),
};

export { z };
