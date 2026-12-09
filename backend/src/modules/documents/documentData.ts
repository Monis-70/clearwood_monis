import { z } from 'zod';

import { jsonColumn } from '../../utils/jsonColumn';

import type { InvoiceDocumentData } from './pdf.renderer';

/**
 * A-079 - what a document's PDF prints, frozen in `OrderDocument.dataJson` in the transaction that
 * issues it: the seller, the parties and the figures of that moment. The PDF is rendered after the
 * commit, and again by any retry, from this alone, so every render of a document is the same file
 * (`renderInvoicePdf` is a pure function of it) and matches the checksum its row records.
 *
 * Read through the schema, so the dates come back as dates and a row that does not parse renders
 * nothing (it is logged, and its outbox row retries and ends on the attention queue).
 */

const partySchema = z.object({
  name: z.string(),
  gstin: z.string().nullable().optional(),
  address: z.array(z.string()),
  phone: z.string().nullable().optional(),
  email: z.string().nullable().optional(),
  stateCode: z.string().nullable().optional(),
});

const paise = z.number().int();

const lineSchema = z.object({
  description: z.string(),
  hsnCode: z.string().nullable(),
  qty: z.number().int(),
  unitPricePaise: paise,
  discountPaise: paise,
  taxablePaise: paise,
  taxRateBp: z.number().int().nullable(),
  cgstPaise: paise,
  sgstPaise: paise,
  igstPaise: paise,
  totalPaise: paise,
});

export const invoiceDocumentDataSchema: z.ZodType<InvoiceDocumentData> = z.object({
  kind: z.enum(['TAX_INVOICE', 'CREDIT_NOTE']),
  documentNumber: z.string(),
  issuedAt: z.coerce.date(),
  orderNumber: z.string(),
  orderPlacedAt: z.coerce.date().nullable(),
  againstDocumentNumber: z.string().nullable().optional(),
  seller: partySchema,
  billTo: partySchema,
  shipTo: partySchema.nullable(),
  placeOfSupply: z.string(),
  isInterState: z.boolean(),
  lines: z.array(lineSchema),
  subtotalPaise: paise,
  discountPaise: paise,
  shippingPaise: paise,
  shippingLabel: z.string().optional(),
  cgstPaise: paise,
  sgstPaise: paise,
  igstPaise: paise,
  roundingPaise: paise,
  totalPaise: paise,
  amountInWords: z.string(),
  notes: z.array(z.string()).optional(),
});

export const documentDataColumn = jsonColumn<InvoiceDocumentData>(
  invoiceDocumentDataSchema,
  'OrderDocument.dataJson',
);
