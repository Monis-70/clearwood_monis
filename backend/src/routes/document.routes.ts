import { Router } from 'express';

import { API_PREFIX } from '@shared/constants';
import { DOCUMENT_TYPES } from '@shared/enums';
import { idParamSchema, idSchema } from '@shared/schemas/common';
import { documentListQuerySchema } from '@shared/schemas/fulfilment';
import { orderNumberParamSchema } from '@shared/schemas/order';

import {
  adminDocumentController,
  customerDocumentController,
} from '../controllers/document.controller';
import {
  commonErrorResponses,
  jsonContent,
  registry,
  successBodySchema,
  z,
} from '../docs/registry';
import {
  asyncHandler,
  authenticate,
  idempotency,
  requirePermission,
  validate,
} from '../middleware';
import { csrfProtection } from '../modules/auth/csrf.service';

/**
 * Prompt 9B slice B — GST tax invoices and credit notes.
 *
 * A tax invoice is a legal document, so the routes are deliberately narrow: issue once, download
 * many times, never regenerate. There is no update and no delete.
 */

const ADMIN_PREFIX = `${API_PREFIX}/admin`;

const adminGuard = [authenticate('ADMIN'), csrfProtection('ADMIN')];

export const documentRouter: Router = Router();
export const adminDocumentRouter: Router = Router();

/** BC-34: exactly the shared `OrderDocumentDto`; every document route answers with it. */
const documentSchema = registry.register(
  'OrderDocument',
  z.object({
    id: z.string(),
    type: z.enum(DOCUMENT_TYPES).openapi({ example: 'TAX_INVOICE' }),
    documentNumber: z.string().nullable().openapi({ example: 'INV/2026-27/000001' }),
    totalPaise: z.number().int(),
    taxPaise: z.number().int(),
    sizeBytes: z.number().int().describe('Size of the stored PDF; 0 until it is stored (A-079)'),
    checksum: z
      .string()
      .describe(
        'SHA-256 of the stored bytes, re-verified on every download; empty until the PDF is ' +
          'stored, moments after the issue (A-079)',
      ),
    issuedAt: z.string(),
    refundId: z
      .string()
      .nullable()
      .describe('BC-68: the refund a credit note was issued for; null on every other document'),
  }),
);

const documentNumberParamSchema = z.object({
  documentNumber: z
    .string()
    .trim()
    .toUpperCase()
    .min(4)
    .max(48)
    .regex(/^[A-Z0-9/-]+$/, 'invalid document number'),
});

/** BC-77: one of an order's documents, by the id the order's documents list answers. */
const orderDocumentParamSchema = orderNumberParamSchema.extend({ documentId: idSchema });

const pdfResponse = {
  description: 'The stored PDF',
  content: { 'application/pdf': { schema: z.string().openapi({ format: 'binary' }) } },
};

/* ----------------------------------------------------------- OpenAPI docs */

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/orders/{orderNumber}/documents`,
  tags: ['Admin documents'],
  summary: 'Admin: documents issued for an order',
  security: [{ adminBearer: [] }],
  request: { params: orderNumberParamSchema, query: documentListQuerySchema },
  responses: {
    ...commonErrorResponses,
    200: jsonContent(successBodySchema(z.array(documentSchema)), 'Documents'),
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/orders/{orderNumber}/documents/invoice`,
  tags: ['Admin documents'],
  summary: 'Admin: issue the GST tax invoice',
  description:
    'Issued ONCE and never regenerated: the bytes are stored and checksummed, and a second call ' +
    'returns the original. If the figures are wrong the remedy is a credit note, not a new PDF. ' +
    'A-079: one tax invoice per order, whatever races (two issues at once answer the same ' +
    'document); its number is taken in the transaction that records it, so a failed issue leaves ' +
    'no gap in the series; the PDF is rendered from what the issue froze and stored after it, ' +
    'normally before this answer (otherwise `checksum` is empty and `sizeBytes` 0 for a moment). ' +
    'The INVOICE_ISSUED email follows once, when the PDF is stored. An order two issues raced ' +
    'for before A-079 has two tax invoices: a second call answers its keyed one, else its ' +
    'earliest (the later one is cancelled by a credit note).',
  security: [{ adminBearer: [] }],
  request: { params: orderNumberParamSchema },
  responses: {
    ...commonErrorResponses,
    201: jsonContent(successBodySchema(documentSchema), 'Invoice issued'),
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/refunds/{id}/credit-note`,
  tags: ['Admin documents'],
  summary: 'Admin: issue the credit note for a processed refund',
  description:
    'A refund without a credit note is a GST problem: output tax declared on the invoice has to ' +
    'be reversed on a document the department can see. One credit note per refund. A-036: each ' +
    'item prints the CGST, SGST and IGST frozen on it, a delivery row carries the delivery ' +
    'charge and its own tax, the rounding is a row of its own, and the total is what the rows add ' +
    'up to. 409 CREDIT_NOTE_MISMATCH when a refund\u2019s parts do not add up to its amount ' +
    '(nothing is numbered); 422 CREDIT_NOTE_NOT_ISSUABLE with details.reason NO_PARTS for a ' +
    'refund that records no items, delivery or rounding: money the order did not take (a ' +
    'duplicate payment, a capture after it closed), or a cancellation refund recorded before ' +
    'refunds kept their parts. A-079: its number is taken in the transaction that records it ' +
    '(two issues at once answer the same note, and a failed issue leaves no gap); its PDF is ' +
    'stored after the commit, normally before this answer. Each item\u2019s Rate is the one its ' +
    'tax invoice printed for that unit (the order line\u2019s frozen unit price), not the refund ' +
    'per unit with its tax; what went back is its Taxable value and its tax (the Part C sweep, ' +
    'class 3). A note issued before keeps what it printed.',
  security: [{ adminBearer: [] }],
  request: { params: idParamSchema },
  responses: {
    ...commonErrorResponses,
    201: jsonContent(successBodySchema(documentSchema), 'Credit note issued'),
  },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/documents/{documentNumber}/download`,
  tags: ['Admin documents'],
  summary: 'Admin: download a document',
  description:
    'The stored checksum is re-verified; a mismatched document is refused, not served. A ' +
    'document whose PDF is not stored yet is stored first (A-079); when that cannot be done now, ' +
    '503 DOCUMENT_NOT_READY with `Retry-After` and details.documentNumber.',
  security: [{ adminBearer: [] }],
  request: { params: documentNumberParamSchema },
  responses: { ...commonErrorResponses, 200: pdfResponse },
});

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/me/orders/{orderNumber}/documents`,
  tags: ['My orders'],
  summary: 'Documents issued for one of my orders',
  security: [{ customerBearer: [] }],
  request: { params: orderNumberParamSchema },
  responses: {
    ...commonErrorResponses,
    200: jsonContent(successBodySchema(z.array(documentSchema)), 'Documents'),
  },
});

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/me/orders/{orderNumber}/invoice`,
  tags: ['My orders'],
  summary: 'Download my tax invoice',
  description:
    'A PDF not stored yet is stored first (A-079); when that cannot be done now, 503 ' +
    'DOCUMENT_NOT_READY with `Retry-After`. An order two issues raced for before A-079 has two ' +
    'tax invoices: this serves its keyed one, else its earliest (A-079).',
  security: [{ customerBearer: [] }],
  request: { params: orderNumberParamSchema },
  responses: { ...commonErrorResponses, 200: pdfResponse },
});

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/me/orders/{orderNumber}/documents/{documentId}`,
  tags: ['My orders'],
  summary: 'Download one of my order’s documents',
  description:
    'BC-77: any document of my own order (its tax invoice, its credit notes), by the `id` that ' +
    '`GET /me/orders/{orderNumber}/documents` answers. 404 for an order that is not mine or a ' +
    'document that is not that order’s. A PDF not stored yet is stored first (A-079); when that ' +
    'cannot be done now, 503 DOCUMENT_NOT_READY with `Retry-After`.',
  security: [{ customerBearer: [] }],
  request: { params: orderDocumentParamSchema },
  responses: { ...commonErrorResponses, 200: pdfResponse },
});

/* ------------------------------------------------------------------ routes */

adminDocumentRouter.get(
  '/orders/:orderNumber/documents',
  authenticate('ADMIN'),
  requirePermission('order.order.read'),
  validate({ params: orderNumberParamSchema, query: documentListQuerySchema }),
  asyncHandler(adminDocumentController.list),
);

adminDocumentRouter.post(
  '/orders/:orderNumber/documents/invoice',
  ...adminGuard,
  requirePermission('order.order.update'),
  idempotency('invoice-issue'),
  validate({ params: orderNumberParamSchema }),
  asyncHandler(adminDocumentController.issueInvoice),
);

adminDocumentRouter.post(
  '/refunds/:id/credit-note',
  ...adminGuard,
  requirePermission('order.refund.approve'),
  idempotency('credit-note-issue'),
  validate({ params: idParamSchema }),
  asyncHandler(adminDocumentController.issueCreditNote),
);

adminDocumentRouter.get(
  '/documents/:documentNumber/download',
  authenticate('ADMIN'),
  requirePermission('order.order.read'),
  validate({ params: documentNumberParamSchema }),
  asyncHandler(adminDocumentController.download),
);

documentRouter.get(
  '/me/orders/:orderNumber/documents',
  authenticate('CUSTOMER'),
  validate({ params: orderNumberParamSchema }),
  asyncHandler(customerDocumentController.list),
);

documentRouter.get(
  '/me/orders/:orderNumber/invoice',
  authenticate('CUSTOMER'),
  validate({ params: orderNumberParamSchema }),
  asyncHandler(customerDocumentController.download),
);

documentRouter.get(
  '/me/orders/:orderNumber/documents/:documentId',
  authenticate('CUSTOMER'),
  validate({ params: orderDocumentParamSchema }),
  asyncHandler(customerDocumentController.downloadOne),
);
