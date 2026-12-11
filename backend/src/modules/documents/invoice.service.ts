import { Prisma, type OrderDocument } from '@prisma/client';

import type { DocumentType } from '@shared/enums';

import { logger } from '../../config/logger';
import { privateStorage } from '../../container';
import { outbox, runInTransaction, type OutboxEventInput } from '../../events/outbox';
import { auditLogRepository } from '../../repositories/auditLog.repository';
import { documentRepository } from '../../repositories/document.repository';
import { orderRepository, type OrderWithDetail } from '../../repositories/order.repository';
import { refundRepository } from '../../repositories/payment.repository';
import { settingRepository } from '../../repositories/setting.repository';
import { AppError } from '../../utils/AppError';
import { clock } from '../../utils/clock';
import { currentDeadline, untilAborted } from '../../utils/deadline';
import { jsonColumn } from '../../utils/jsonColumn';
import { fulfilmentNumberService } from '../fulfilment/fulfilmentNumber.service';

import { amountInWords } from './amountInWords';
import { documentDataColumn } from './documentData';
import { documentStorageKey, readDocumentBytes } from './documentStorage';
import { INVOICEABLE_ORDER_STATUSES } from './invoiceRules';
import {
  checksumOf,
  renderInvoicePdf,
  type InvoiceDocumentData,
  type InvoiceLine,
  type InvoiceParty,
} from './pdf.renderer';

/**
 * GST tax invoices and credit notes.
 *
 * THREE RULES, all of them legal rather than technical:
 *
 *  1. **An invoice is issued once and never regenerated.** If the figures were wrong, the remedy is
 *     a credit note, not a new PDF. So the bytes are stored, checksummed, and re-served — never
 *     re-rendered on download. One TAX_INVOICE per order is a unique key (A-079).
 *  2. **The numbering is gapless and per financial year.** GST requires an unbroken series, so a
 *     number is allocated inside the transaction that inserts its document (A-079): an issue that
 *     fails gives its number back, and concurrency can neither skip nor repeat one.
 *  3. **Everything comes from the FROZEN order snapshot.** An invoice re-derived from today's
 *     catalog would change when a price changes, which is precisely what an invoice must not do.
 *
 * A-079 - an issue is one transaction under the order's row lock: re-check, allocate the number,
 * insert the row with what its PDF prints (`dataJson`, the seller and the figures of that moment)
 * and the outbox rows that follow it; the number's series is created first, when new, outside it
 * (`prepareSeries`). The PDF is rendered and stored after the commit (`ensureStored`): at once by
 * the issuing call, otherwise by its `document.render` row, or by the first download. Until then
 * the row has no checksum and `sizeBytes` 0.
 *
 * A document is dated by its ISSUE instant, read once from the clock: the number's financial year,
 * the printed date (IST, A-035), the PDF's own dates and the stored `issuedAt` all come from it,
 * so the four can never disagree at a month or year boundary.
 *
 * CGST/SGST vs IGST is decided by the place of supply on the order, not by re-deciding it here.
 */

/**
 * A-037 - a COD order's fee is charged with delivery (inside `shippingPaise`); the frozen breakdown
 * says how much of it was the fee, so the invoice names it. An unreadable breakdown only costs the
 * wording (logged by jsonColumn): the amount printed is `shippingPaise` either way.
 */
const breakdownColumn = jsonColumn<{ codFeePaise?: number }>(undefined, 'Order.breakdownJson');

function shippingLabelOf(order: { breakdownJson: string }): string {
  const codFeePaise = breakdownColumn.parse(order.breakdownJson, {}).codFeePaise ?? 0;
  return codFeePaise > 0 ? 'Shipping and cash on delivery fee' : 'Shipping';
}

/** A processed refund as its credit note reads it: the parts frozen when it was requested. */
export interface CreditNoteRefund {
  refundNumber: string;
  amountPaise: number;
  shippingPaise: number;
  shippingCgstPaise: number;
  shippingSgstPaise: number;
  shippingIgstPaise: number;
  roundingPaise: number;
  items: {
    orderItemId: string;
    qty: number;
    amountPaise: number;
    cgstPaise: number;
    sgstPaise: number;
    igstPaise: number;
  }[];
}

/**
 * A-036 - a credit note's rows and totals, from the refund's frozen parts only: each item with the
 * CGST, SGST and IGST stored on it, the delivery charge with its own tax, and the rounding. The
 * total is what the rows add up to, so a refund whose parts disagree with its amount shows it. The
 * Part C sweep (class 3) - an item's rate is the one its invoice printed for that unit (the order
 * line's frozen unit price), never the refund per unit with its tax, a second price for one thing.
 */
export function creditNoteBody(
  order: Pick<OrderWithDetail, 'breakdownJson' | 'items'>,
  refund: CreditNoteRefund,
): Pick<
  InvoiceDocumentData,
  | 'lines'
  | 'subtotalPaise'
  | 'cgstPaise'
  | 'sgstPaise'
  | 'igstPaise'
  | 'roundingPaise'
  | 'totalPaise'
> {
  const itemsById = new Map(order.items.map((item) => [item.id, item]));

  const lines: InvoiceLine[] = refund.items.map((entry) => {
    const source = itemsById.get(entry.orderItemId);
    const taxPaise = entry.cgstPaise + entry.sgstPaise + entry.igstPaise;

    return {
      description: source
        ? source.variantName
          ? `${source.productName} (${source.variantName})`
          : source.productName
        : 'Refunded item',
      hsnCode: source?.hsnCode ?? null,
      qty: entry.qty,
      unitPricePaise: source
        ? source.unitPricePaise
        : entry.qty > 0
          ? Math.round(entry.amountPaise / entry.qty)
          : 0,
      discountPaise: 0,
      taxablePaise: entry.amountPaise - taxPaise,
      taxRateBp: source?.taxRateBp ?? 0,
      cgstPaise: entry.cgstPaise,
      sgstPaise: entry.sgstPaise,
      igstPaise: entry.igstPaise,
      totalPaise: entry.amountPaise,
    };
  });

  const shippingTaxPaise =
    refund.shippingCgstPaise + refund.shippingSgstPaise + refund.shippingIgstPaise;
  if (refund.shippingPaise + shippingTaxPaise !== 0) {
    // The delivery charge is taxed at the rate of the goods it came with, so one rate prints only
    // when every line has it; untaxed delivery prints 0 %.
    const rates = new Set(order.items.map((item) => item.taxRateBp));
    lines.push({
      description: shippingLabelOf(order),
      hsnCode: null,
      qty: 1,
      unitPricePaise: refund.shippingPaise + shippingTaxPaise,
      discountPaise: 0,
      taxablePaise: refund.shippingPaise,
      taxRateBp: shippingTaxPaise === 0 ? 0 : rates.size === 1 ? [...rates][0]! : null,
      cgstPaise: refund.shippingCgstPaise,
      sgstPaise: refund.shippingSgstPaise,
      igstPaise: refund.shippingIgstPaise,
      totalPaise: refund.shippingPaise + shippingTaxPaise,
    });
  }

  const add = (pick: (line: InvoiceLine) => number) =>
    lines.reduce((sum, line) => sum + pick(line), 0);
  const subtotalPaise = add((line) => line.taxablePaise);
  const cgstPaise = add((line) => line.cgstPaise);
  const sgstPaise = add((line) => line.sgstPaise);
  const igstPaise = add((line) => line.igstPaise);

  return {
    lines,
    subtotalPaise,
    cgstPaise,
    sgstPaise,
    igstPaise,
    roundingPaise: refund.roundingPaise,
    totalPaise: subtotalPaise + cgstPaise + sgstPaise + igstPaise + refund.roundingPaise,
  };
}

/** A-079 - a document an issue answers with, and whether this call issued it. */
interface Issued {
  document: OrderDocument;
  created: boolean;
}

/** A-079 - what an issue records with the document it inserts, in its transaction. */
export interface IssueOptions {
  /** The issuer's audit row for that document: written once, by the issue that inserts it. */
  auditRow?: (document: OrderDocument) => Prisma.AuditLogUncheckedCreateInput;
}

/** A-079 - what `npm run documents:backfill-invoice-keys` did (on a dry run: would do). */
export interface InvoiceKeyBackfill {
  applied: boolean;
  /** Orders looked at: each has a tax invoice that carries no key. */
  checked: number;
  /** The invoice keyed for each order: its earliest. */
  keyed: { orderNumber: string; documentNumber: string | null }[];
  /**
   * Orders whose key sat on a later tax invoice (two issues while a deploy reloaded: the previous
   * release's and this one's), the key moved to the earliest; `from` is the invoice that carried it.
   */
  moved: { orderNumber: string; documentNumber: string | null; from: string | null }[];
  /** Orders with more than one tax invoice, every one listed, the earliest (the keyed) first. */
  duplicates: { orderNumber: string; documentNumbers: (string | null)[] }[];
  failures: { orderNumber: string; error: string }[];
  /** Stopped at its limit with orders left: run it again. */
  more: boolean;
}

/** An invoice is a demand for money that has been agreed; a draft has agreed nothing. */
function assertInvoiceable(status: string): void {
  if (!INVOICEABLE_ORDER_STATUSES.includes(status)) {
    throw new AppError(422, 'INVOICE_NOT_ISSUABLE', `An order in ${status} cannot be invoiced`, {
      status,
    });
  }
}

/** Whether `error` is a unique-key collision on `field` (Prisma names the index or its fields). */
function collidesOn(error: unknown, field: string): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
    return false;
  }
  const target = error.meta?.target;
  return Array.isArray(target) ? target.includes(field) : String(target ?? '').includes(field);
}

/** A-079 - the outbox row that stores a document's PDF after the commit of its issue. */
function renderRowOf(document: { id: string }): OutboxEventInput<'document.render'> {
  return {
    topic: 'document.render',
    aggregateType: 'OrderDocument',
    aggregateId: document.id,
    payload: { documentId: document.id },
    dedupeKey: `document.render:${document.id}`,
  };
}

/** Work a request awaits ends with its deadline (S7); outside a request, it runs to its end. */
function withinDeadline<T>(work: Promise<T>): Promise<T> {
  const deadline = currentDeadline();
  return deadline ? untilAborted(work, deadline.signal) : work;
}

/** The private settings a document's seller block prints (seeded by 33-fulfilment-settings). */
const SELLER_KEYS = [
  'seller.legal_name',
  'seller.gstin',
  'seller.address',
  'seller.state_code',
] as const;

async function sellerParty(): Promise<InvoiceParty> {
  // Read directly: these are private settings and the public cache deliberately excludes them.
  const rows = await settingRepository.findByKeys(SELLER_KEYS);

  const settings: Record<string, string | undefined> = Object.fromEntries(
    rows.map((row) => [row.key, row.value]),
  );

  return {
    name: settings['seller.legal_name'] ?? 'ClearWood Furnitures Private Limited',
    gstin: settings['seller.gstin'] ?? null,
    address: String(settings['seller.address'] ?? '')
      .split(', ')
      .filter(Boolean),
    stateCode: settings['seller.state_code'] ?? 'MH',
  };
}

function addressParty(address: {
  fullName: string;
  phone: string;
  line1: string;
  line2: string | null;
  landmark: string | null;
  city: string;
  state: string;
  stateCode: string;
  pincode: string;
}): InvoiceParty {
  return {
    name: address.fullName,
    phone: address.phone,
    address: [
      address.line1,
      address.line2 ?? '',
      address.landmark ?? '',
      `${address.city}, ${address.state} ${address.pincode}`,
    ].filter(Boolean),
    stateCode: address.stateCode,
  };
}

export const invoiceService = {
  /**
   * `INV/2026-27/000001`, gapless within the financial year of the IST issue date. Only inside the
   * transaction that inserts the document (A-079): the number is its, or given back with it.
   */
  async allocateNumber(
    type: 'TAX_INVOICE' | 'CREDIT_NOTE',
    issuedAt: Date,
    tx: Prisma.TransactionClient,
  ): Promise<string> {
    const allocated =
      type === 'CREDIT_NOTE'
        ? await fulfilmentNumberService.creditNote(issuedAt, tx)
        : await fulfilmentNumberService.invoice(issuedAt, tx);
    return allocated.number;
  },

  /**
   * A-079 - the series `allocateNumber` takes from, created if new and committed, BEFORE the issue's
   * transaction opens: created inside one that rolls back, it would deadlock the issues waiting.
   */
  prepareSeries(type: 'TAX_INVOICE' | 'CREDIT_NOTE', issuedAt: Date): Promise<void> {
    return type === 'CREDIT_NOTE'
      ? fulfilmentNumberService.prepareCreditNote(issuedAt)
      : fulfilmentNumberService.prepareInvoice(issuedAt);
  },

  /**
   * Issues the tax invoice for an order, or returns the one already issued.
   *
   * Idempotent by design: a second call is a no-op that hands back the original document, because
   * issuing a second invoice for one order is a GST problem, not a convenience. A-079 - one
   * transaction under the order's row lock (A-007's rule: that lock first) re-checks, allocates
   * the number and inserts the row with its frozen data and its outbox rows (the PDF, the email);
   * the unique `taxInvoiceOrderId` is the backstop, and an issue that collides on it answers the
   * invoice that won. The PDF is stored after the commit, by this call when it can.
   */
  async issueInvoice(orderNumber: string, options: IssueOptions = {}): Promise<OrderDocument> {
    const order = await orderRepository.findByNumber(orderNumber);
    if (!order) throw AppError.notFound('Order not found');

    // Issued already: answered without a lock (its PDF stored now if it is still waiting).
    const existing = await documentRepository.findForOrder(order.id, 'TAX_INVOICE');
    if (existing) return this.storeNow(existing);

    assertInvoiceable(order.status);

    // Read before the transaction, which reaches the database only through its own connection.
    const seller = await sellerParty();
    const issuedAt = clock.now();
    await this.prepareSeries('TAX_INVOICE', issuedAt);

    const issued = await runInTransaction(
      async (tx): Promise<Issued> => {
        // Two issues for one order queue on this lock; the second finds the first one's invoice.
        await orderRepository.lockForUpdate(order.id, tx);
        const already = await documentRepository.findForOrder(order.id, 'TAX_INVOICE', tx);
        if (already) return { document: already, created: false };

        // Decided again from the order as the lock sees it: a cancel that landed meanwhile wins.
        const current = await orderRepository.findById(order.id, tx);
        if (!current) throw AppError.notFound('Order not found');
        assertInvoiceable(current.status);

        const documentNumber = await this.allocateNumber('TAX_INVOICE', issuedAt, tx);
        const data = await this.buildInvoiceData(
          current,
          documentNumber,
          'TAX_INVOICE',
          issuedAt,
          seller,
        );

        const document = await documentRepository.create(
          {
            orderId: current.id,
            type: 'TAX_INVOICE',
            taxInvoiceOrderId: current.id,
            documentNumber,
            // Private storage: an invoice carries the customer's address and GSTIN (A-009).
            storageKey: documentStorageKey(current.id, documentNumber),
            mimeType: 'application/pdf',
            dataJson: documentDataColumn.serialize(data),
            totalPaise: data.totalPaise,
            taxPaise: data.cgstPaise + data.sgstPaise + data.igstPaise,
            issuedAt,
          },
          tx,
        );

        await outbox.enqueue(tx, renderRowOf(document), {
          topic: 'notification.invoice',
          aggregateType: 'Order',
          aggregateId: current.id,
          payload: { orderId: current.id, documentId: document.id, documentNumber },
          dedupeKey: `notify:INVOICE_ISSUED:${current.id}`,
        });
        if (options.auditRow) await auditLogRepository.create(options.auditRow(document), tx);

        return { document, created: true };
      },
      // Reads after the lock must see what the previous holder committed.
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    ).catch(async (error: unknown): Promise<Issued> => {
      // An issue that took no order lock lost to one that inserted first: its own number went
      // back with its rollback, and the answer is the invoice that won.
      if (collidesOn(error, 'taxInvoiceOrderId')) {
        const winner = await documentRepository.findForOrder(order.id, 'TAX_INVOICE');
        if (winner) return { document: winner, created: false };
      }
      throw error;
    });

    if (issued.created) {
      logger.info(
        { orderNumber, documentNumber: issued.document.documentNumber },
        'tax invoice issued',
      );
    }

    return this.storeNow(issued.document);
  },

  /**
   * Issues a credit note against a processed refund.
   *
   * A refund without a credit note is a GST problem: output tax was declared on the invoice and
   * has to be reversed on a document the department can see. A-079 - issued like the invoice: one
   * transaction under the order's row lock re-checks (one credit note per refund: `refundId` is
   * unique), allocates the number and inserts the row with its frozen data and its
   * `document.render` row; the PDF is stored after the commit.
   */
  async issueCreditNote(refundId: string, options: IssueOptions = {}): Promise<OrderDocument> {
    const refund = await refundRepository.findById(refundId);
    if (!refund) throw AppError.notFound('Refund not found');

    if (refund.status !== 'PROCESSED') {
      throw new AppError(
        422,
        'CREDIT_NOTE_NOT_ISSUABLE',
        'A credit note follows a processed refund',
        { status: refund.status },
      );
    }

    // One credit note per refund, enforced by a unique column rather than by counting rows.
    const already = await documentRepository.findForRefund(refundId);
    if (already) return this.storeNow(already);

    // A-036 - a refund that records no items, delivery or rounding has nothing a credit note could
    // state the tax of: money the order did not take (A-016: a duplicate payment, a capture after
    // it closed), which reverses no supply, or a cancellation refund recorded before refunds kept
    // their parts.
    if (refund.items.length === 0 && refund.shippingPaise === 0 && refund.roundingPaise === 0) {
      throw new AppError(
        422,
        'CREDIT_NOTE_NOT_ISSUABLE',
        'This refund records no items, delivery charge or rounding, so a credit note could not state the tax it reverses. A refund of a payment the order did not take needs none; for an older cancellation refund, prepare the credit note by hand.',
        { status: refund.status, reason: 'NO_PARTS' },
      );
    }

    const order = await orderRepository.findById(refund.orderId);
    if (!order) throw AppError.notFound('Order not found');

    // Checked before a number is allocated: a credit note is never regenerated, so one that would
    // misstate its refund is refused rather than issued.
    const body = creditNoteBody(order, refund);
    if (body.totalPaise !== refund.amountPaise) {
      throw new AppError(
        409,
        'CREDIT_NOTE_MISMATCH',
        'This refund’s items, delivery and rounding do not add up to its amount, so a credit note would misstate it. Check this refund before issuing one.',
        {
          refundNumber: refund.refundNumber,
          amountPaise: refund.amountPaise,
          partsPaise: body.totalPaise,
        },
      );
    }

    const seller = await sellerParty();
    const issuedAt = clock.now();
    await this.prepareSeries('CREDIT_NOTE', issuedAt);

    const issued = await runInTransaction(
      async (tx): Promise<Issued> => {
        await orderRepository.lockForUpdate(order.id, tx);
        const existing = await documentRepository.findForRefund(refundId, tx);
        if (existing) return { document: existing, created: false };

        const invoice = await documentRepository.findForOrder(order.id, 'TAX_INVOICE', tx);
        const documentNumber = await this.allocateNumber('CREDIT_NOTE', issuedAt, tx);
        const data = await this.buildCreditNoteData(
          order,
          documentNumber,
          refund,
          invoice?.documentNumber ?? null,
          issuedAt,
          seller,
        );

        const document = await documentRepository.create(
          {
            orderId: order.id,
            refundId,
            type: 'CREDIT_NOTE',
            documentNumber,
            storageKey: documentStorageKey(order.id, documentNumber),
            mimeType: 'application/pdf',
            dataJson: documentDataColumn.serialize(data),
            totalPaise: data.totalPaise,
            taxPaise: data.cgstPaise + data.sgstPaise + data.igstPaise,
            issuedAt,
          },
          tx,
        );

        await outbox.enqueue(tx, renderRowOf(document));
        if (options.auditRow) await auditLogRepository.create(options.auditRow(document), tx);
        return { document, created: true };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    ).catch(async (error: unknown): Promise<Issued> => {
      if (collidesOn(error, 'refundId')) {
        const winner = await documentRepository.findForRefund(refundId);
        if (winner) return { document: winner, created: false };
      }
      throw error;
    });

    if (issued.created) {
      logger.info(
        {
          orderNumber: order.orderNumber,
          documentNumber: issued.document.documentNumber,
          refundNumber: refund.refundNumber,
        },
        'credit note issued',
      );
    }

    return this.storeNow(issued.document);
  },

  /* ------------------------------------------------- storing the PDF (A-079) */

  /**
   * A-079 - stores the PDF of a document issued without it, once: rendered from the data frozen at
   * the issue, written to private storage under its key, and its row completed by a write fenced on
   * `checksum IS NULL`. Idempotent and safe to run at once from anywhere (the issuing call, its
   * `document.render` row, a download): a stored document is returned as it is, and every render
   * of a document is the same file (a pure function of its frozen data), so whichever copy lands
   * last is the one its row describes. Null when there is no such document.
   */
  async ensureStored(documentId: string): Promise<OrderDocument | null> {
    const document = await documentRepository.findById(documentId);
    if (!document || document.checksum !== null) return document;

    const data = this.frozenData(document);
    if (!data) {
      throw new Error(`document ${document.documentNumber ?? document.id} has nothing to render`);
    }

    const rendered = await renderInvoicePdf(data);
    await privateStorage.put(document.storageKey, rendered.bytes, {
      contentType: document.mimeType,
    });

    const size = rendered.bytes.length;
    if (await documentRepository.completeRender(document.id, rendered.checksum, size)) {
      logger.info({ documentNumber: document.documentNumber, bytes: size }, 'document stored');
      return { ...document, checksum: rendered.checksum, sizeBytes: size };
    }

    // Another render completed it first, from the same frozen data.
    const stored = await documentRepository.findById(document.id);
    if (stored && stored.checksum !== rendered.checksum) {
      logger.error(
        { documentNumber: document.documentNumber },
        'two renders of one document differ: its download is refused until it is looked at',
      );
    }
    return stored;
  },

  /**
   * After an issue's commit: the PDF stored now, in the issuing call, so its answer carries the
   * checksum and size as before. Bounded by the request's deadline; a failure is left to the
   * document's `document.render` row (the document is issued either way).
   */
  async storeNow(document: OrderDocument): Promise<OrderDocument> {
    if (document.checksum !== null) return document;
    try {
      return (await withinDeadline(this.ensureStored(document.id))) ?? document;
    } catch (error) {
      logger.warn(
        { err: error, documentNumber: document.documentNumber },
        'document issued; its PDF is stored by its outbox row',
      );
      return document;
    }
  },

  /** A-079 - what a document's PDF prints, as frozen at its issue; null before A-079. */
  frozenData(document: { dataJson: string | null }): InvoiceDocumentData | null {
    return documentDataColumn.parseOrNull(document.dataJson);
  },

  /**
   * A-079 - `npm run documents:backfill-invoice-keys`. The release of A-079 keys every tax invoice
   * it issues (`taxInvoiceOrderId`, unique); those issued before it, and by the previous release
   * while it deployed, carry no key. This keys the earliest tax invoice of each order that has none
   * keyed (one fenced update each), moves a key that sits on a later invoice to the earliest (two
   * issues while a deploy reloaded can leave it there; one transaction fenced on both rows), and
   * lists every order with more than one: the later invoice is a duplicate of the same supply,
   * which the accountant cancels with a credit note for its full value, prepared by hand (the
   * credit-note route issues notes against refunds only). Once it has run, an order's invoice is
   * its earliest wherever one is read.
   *
   * A dry run (`apply: false`) changes nothing. Batched by order id, at most `limit` orders a run
   * (`more` asks for another); a second run keys and moves nothing and lists the same duplicates.
   */
  async backfillInvoiceKeys(options: {
    apply: boolean;
    batch?: number;
    limit?: number;
  }): Promise<InvoiceKeyBackfill> {
    const batch = options.batch ?? 500;
    const limit = options.limit ?? 10_000;
    const report: InvoiceKeyBackfill = {
      applied: options.apply,
      checked: 0,
      keyed: [],
      moved: [],
      duplicates: [],
      failures: [],
      more: false,
    };
    let after: string | undefined;

    while (report.checked < limit) {
      const orderIds = await documentRepository.ordersWithUnkeyedInvoices(
        Math.min(batch, limit - report.checked),
        after,
      );
      if (orderIds.length === 0) break;

      for (const orderId of orderIds) {
        report.checked += 1;
        const invoices = await documentRepository.taxInvoicesOf(orderId);
        const earliest = invoices[0];
        if (!earliest) continue;
        const orderNumber = earliest.order.orderNumber;

        if (invoices.length > 1) {
          report.duplicates.push({
            orderNumber,
            documentNumbers: invoices.map((invoice) => invoice.documentNumber),
          });
        }
        const keyedOne = invoices.find((invoice) => invoice.taxInvoiceOrderId !== null);
        if (keyedOne?.id === earliest.id) continue;

        if (keyedOne) {
          const move = {
            orderNumber,
            documentNumber: earliest.documentNumber,
            from: keyedOne.documentNumber,
          };
          if (!options.apply) {
            report.moved.push(move);
            continue;
          }
          try {
            // False: the key moved meanwhile, so nothing is left to do for this order.
            if (await documentRepository.moveTaxInvoiceKey(keyedOne.id, earliest.id, orderId)) {
              report.moved.push(move);
            }
          } catch (error) {
            report.failures.push({
              orderNumber,
              error: error instanceof Error ? error.message : String(error),
            });
          }
          continue;
        }

        const entry = { orderNumber, documentNumber: earliest.documentNumber };
        if (!options.apply) {
          report.keyed.push(entry);
          continue;
        }
        try {
          if (await documentRepository.keyTaxInvoice(earliest.id, orderId)) {
            report.keyed.push(entry);
          }
        } catch (error) {
          // Keyed meanwhile on another of its invoices: nothing is left to do for this order.
          if (collidesOn(error, 'taxInvoiceOrderId')) continue;
          report.failures.push({
            orderNumber,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      after = orderIds[orderIds.length - 1];
    }

    report.more =
      report.checked >= limit &&
      (await documentRepository.ordersWithUnkeyedInvoices(1, after)).length > 0;
    return report;
  },

  /* ---------------------------------------------------------- rendering */

  async buildInvoiceData(
    order: OrderWithDetail,
    documentNumber: string,
    kind: 'TAX_INVOICE',
    issuedAt = clock.now(),
    sellerAtIssue?: InvoiceParty,
  ): Promise<InvoiceDocumentData> {
    const seller = sellerAtIssue ?? (await sellerParty());

    const billing = order.addresses.find((address) => address.type === 'BILLING');
    const shipping = order.addresses.find((address) => address.type === 'SHIPPING');
    const primary = billing ?? shipping;

    if (!primary) throw new AppError(422, 'ORDER_ADDRESS_MISSING', 'This order has no address');

    // IGST when the buyer's state differs from ours; the order already froze both.
    const isInterState = order.igstPaise > 0;

    const lines: InvoiceLine[] = order.items.map((item) => ({
      description: item.variantName
        ? `${item.productName} (${item.variantName})`
        : item.productName,
      hsnCode: item.hsnCode,
      qty: item.qty,
      unitPricePaise: item.unitPricePaise,
      discountPaise: item.lineDiscountPaise,
      taxablePaise: item.taxablePaise,
      taxRateBp: item.taxRateBp,
      cgstPaise: item.cgstPaise,
      sgstPaise: item.sgstPaise,
      igstPaise: item.igstPaise,
      totalPaise: item.lineTotalPaise,
    }));

    return {
      kind,
      documentNumber,
      // The issue instant, not the order's: the number's year was allocated from it (A-035).
      issuedAt,
      orderNumber: order.orderNumber,
      orderPlacedAt: order.placedAt,
      seller,
      billTo: addressParty(primary),
      shipTo: shipping && billing ? addressParty(shipping) : null,
      placeOfSupply: `${primary.state} (${primary.stateCode})`,
      isInterState,
      lines,
      subtotalPaise: order.subtotalPaise,
      discountPaise: order.discountPaise,
      shippingPaise: order.shippingPaise,
      shippingLabel: shippingLabelOf(order),
      cgstPaise: order.cgstPaise,
      sgstPaise: order.sgstPaise,
      igstPaise: order.igstPaise,
      roundingPaise: order.roundingPaise,
      totalPaise: order.grandTotalPaise,
      amountInWords: amountInWords(order.grandTotalPaise),
      notes: [
        'Goods once sold are covered by the ClearWood warranty terms.',
        `Invoice raised under GSTIN ${seller.gstin ?? '-'}.`,
      ],
    };
  },

  async buildCreditNoteData(
    order: OrderWithDetail,
    documentNumber: string,
    refund: CreditNoteRefund,
    againstDocumentNumber: string | null,
    issuedAt = clock.now(),
    sellerAtIssue?: InvoiceParty,
  ): Promise<InvoiceDocumentData> {
    const seller = sellerAtIssue ?? (await sellerParty());

    const billing = order.addresses.find((address) => address.type === 'BILLING');
    const shipping = order.addresses.find((address) => address.type === 'SHIPPING');
    const primary = billing ?? shipping;

    if (!primary) throw new AppError(422, 'ORDER_ADDRESS_MISSING', 'This order has no address');

    const body = creditNoteBody(order, refund);

    return {
      kind: 'CREDIT_NOTE',
      documentNumber,
      issuedAt,
      orderNumber: order.orderNumber,
      orderPlacedAt: order.placedAt,
      againstDocumentNumber,
      seller,
      billTo: addressParty(primary),
      shipTo: null,
      placeOfSupply: `${primary.state} (${primary.stateCode})`,
      isInterState: order.igstPaise > 0,
      lines: body.lines,
      subtotalPaise: body.subtotalPaise,
      discountPaise: 0,
      // The delivery charge is a row of its own, with its tax, so it is not added again here.
      shippingPaise: 0,
      cgstPaise: body.cgstPaise,
      sgstPaise: body.sgstPaise,
      igstPaise: body.igstPaise,
      roundingPaise: body.roundingPaise,
      totalPaise: body.totalPaise,
      amountInWords: amountInWords(body.totalPaise),
      notes: [`Issued against refund ${refund.refundNumber}.`],
    };
  },

  /* ---------------------------------------------------------- retrieval */

  listForOrder(orderId: string, type?: DocumentType) {
    return documentRepository.listForOrder(orderId, type);
  },

  /**
   * A-079 - the order's tax invoice: its keyed one, else (an order two issues raced for before
   * A-079, not keyed yet) its earliest. The same one a replay of the issue answers.
   */
  findInvoice(orderId: string) {
    return documentRepository.findForOrder(orderId, 'TAX_INVOICE');
  },

  /** BC-77 - one of an order's documents by its id; null when there is none of that order's. */
  async documentOfOrder(orderId: string, documentId: string) {
    const document = await documentRepository.findById(documentId);
    return document?.orderId === orderId ? document : null;
  },

  /**
   * Fetches the stored bytes and VERIFIES the checksum.
   *
   * The point of storing a checksum is to use it. A mismatch means the stored document is not the
   * one we issued, which is a serious enough condition to refuse the download rather than serve a
   * file whose figures nobody can vouch for.
   *
   * A-079 - a document whose PDF is not stored yet is stored first, through the same idempotent
   * path as its outbox row, within the request's deadline; when that cannot be done now, 503
   * DOCUMENT_NOT_READY (with Retry-After) and nothing changes.
   */
  async download(
    documentNumber: string,
  ): Promise<{ bytes: Buffer; mimeType: string; documentNumber: string }> {
    let document = await documentRepository.findByNumber(documentNumber);
    if (!document) throw AppError.notFound('Document not found');

    if (document.checksum === null) {
      document = await withinDeadline(this.ensureStored(document.id)).catch((error: unknown) => {
        logger.error({ err: error, documentNumber }, 'a document could not be stored to download');
        throw new AppError(
          503,
          'DOCUMENT_NOT_READY',
          'This document is still being prepared. Try again in a moment.',
          { documentNumber },
        );
      });
      if (!document) throw AppError.notFound('Document not found');
    }

    const bytes = await readDocumentBytes(document.storageKey);

    if (checksumOf(bytes) !== document.checksum) {
      logger.error(
        { documentNumber, storageKey: document.storageKey },
        'stored document does not match its checksum',
      );

      throw new AppError(
        409,
        'DOCUMENT_CHECKSUM_MISMATCH',
        'This document does not match the copy we issued and will not be served',
      );
    }

    return { bytes, mimeType: document.mimeType, documentNumber };
  },
};
