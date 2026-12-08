import type { DocumentType } from '@shared/enums';
import { financialYearKey } from '@shared/time';

import { logger } from '../../config/logger';
import { privateStorage } from '../../container';
import {
  documentRepository,
  documentSequenceRepository,
} from '../../repositories/document.repository';
import { orderRepository, type OrderWithDetail } from '../../repositories/order.repository';
import { AppError } from '../../utils/AppError';
import { clock } from '../../utils/clock';
import { jsonColumn } from '../../utils/jsonColumn';
import { notificationService } from '../notifications/notification.service';

import { amountInWords } from './amountInWords';
import { documentStorageKey, readDocumentBytes } from './documentStorage';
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
 *     re-rendered on download.
 *  2. **The numbering is gapless and per financial year.** GST requires an unbroken series;
 *     `DocumentSequence` allocates by compare-and-set so concurrency cannot skip or repeat one.
 *  3. **Everything comes from the FROZEN order snapshot.** An invoice re-derived from today's
 *     catalog would change when a price changes, which is precisely what an invoice must not do.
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
 * total is what the rows add up to, so a refund whose parts disagree with its amount shows it.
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
      unitPricePaise: entry.qty > 0 ? Math.round(entry.amountPaise / entry.qty) : 0,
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

const PREFIX: Record<string, string> = {
  TAX_INVOICE: 'invoice',
  CREDIT_NOTE: 'credit-note',
};

async function sellerParty(): Promise<InvoiceParty> {
  const { prisma } = await import('../../config/prisma');

  // Read directly: these are private settings and the public cache deliberately excludes them.
  const rows = await prisma.appSetting.findMany({
    where: { key: { startsWith: 'seller.' } },
    select: { key: true, value: true },
  });

  const settings = Object.fromEntries(rows.map((row) => [row.key, row.value]));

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
  /** `INV/2026-27/000001`, gapless within the financial year of the IST issue date. */
  async allocateNumber(type: DocumentType, issuedAt = clock.now()): Promise<string> {
    const { env } = await import('../../config/env');

    const prefix = type === 'CREDIT_NOTE' ? env.CREDIT_NOTE_PREFIX : env.INVOICE_NUMBER_PREFIX;
    const fy = financialYearKey(issuedAt);
    const sequence = await documentSequenceRepository.next(`${PREFIX[type] ?? type}:${fy}`, prefix);

    return `${prefix}/${fy}/${String(sequence).padStart(6, '0')}`;
  },

  /**
   * Issues the tax invoice for an order, or returns the one already issued.
   *
   * Idempotent by design: a second call is a no-op that hands back the original document, because
   * issuing a second invoice for one order is a GST problem, not a convenience.
   */
  async issueInvoice(orderNumber: string) {
    const order = await orderRepository.findByNumber(orderNumber);
    if (!order) throw AppError.notFound('Order not found');

    const existing = await documentRepository.findForOrder(order.id, 'TAX_INVOICE');
    if (existing) return existing;

    // An invoice is a demand for money that has been agreed; a draft has agreed nothing.
    if (
      ![
        'CONFIRMED',
        'PROCESSING',
        'READY_TO_SHIP',
        'SHIPPED',
        'OUT_FOR_DELIVERY',
        'DELIVERED',
        'RETURN_REQUESTED',
        'RETURNED',
        'PARTIALLY_REFUNDED',
        'REFUNDED',
      ].includes(order.status)
    ) {
      throw new AppError(
        422,
        'INVOICE_NOT_ISSUABLE',
        `An order in ${order.status} cannot be invoiced`,
        { status: order.status },
      );
    }

    const issuedAt = clock.now();
    const documentNumber = await this.allocateNumber('TAX_INVOICE', issuedAt);
    const data = await this.buildInvoiceData(order, documentNumber, 'TAX_INVOICE', issuedAt);
    const rendered = await renderInvoicePdf(data);

    // Private storage: an invoice carries the customer's address and GSTIN (A-009).
    const storageKey = documentStorageKey(order.id, documentNumber);
    await privateStorage.put(storageKey, rendered.bytes, { contentType: 'application/pdf' });

    const document = await documentRepository.create({
      orderId: order.id,
      type: 'TAX_INVOICE',
      documentNumber,
      storageKey,
      mimeType: 'application/pdf',
      sizeBytes: rendered.bytes.length,
      checksum: rendered.checksum,
      totalPaise: data.totalPaise,
      taxPaise: data.cgstPaise + data.sgstPaise + data.igstPaise,
      issuedAt,
    });

    logger.info(
      { orderNumber, documentNumber, bytes: rendered.bytes.length },
      'tax invoice issued',
    );

    await notificationService.dispatch('INVOICE_ISSUED', { orderId: order.id }, { documentNumber });

    return document;
  },

  /**
   * Issues a credit note against a processed refund.
   *
   * A refund without a credit note is a GST problem: output tax was declared on the invoice and
   * has to be reversed on a document the department can see.
   */
  async issueCreditNote(refundId: string) {
    const { prisma } = await import('../../config/prisma');

    const refund = await prisma.refund.findUnique({
      where: { id: refundId },
      include: { items: true },
    });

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
    const already = await prisma.orderDocument.findFirst({ where: { refundId } });
    if (already) return already;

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

    const invoice = await documentRepository.findForOrder(order.id, 'TAX_INVOICE');

    const issuedAt = clock.now();
    const documentNumber = await this.allocateNumber('CREDIT_NOTE', issuedAt);
    const data = await this.buildCreditNoteData(
      order,
      documentNumber,
      refund,
      invoice?.documentNumber ?? null,
      issuedAt,
    );
    const rendered = await renderInvoicePdf(data);

    const storageKey = documentStorageKey(order.id, documentNumber);
    await privateStorage.put(storageKey, rendered.bytes, { contentType: 'application/pdf' });

    const document = await documentRepository.create({
      orderId: order.id,
      refundId,
      type: 'CREDIT_NOTE',
      documentNumber,
      storageKey,
      mimeType: 'application/pdf',
      sizeBytes: rendered.bytes.length,
      checksum: rendered.checksum,
      totalPaise: data.totalPaise,
      taxPaise: data.cgstPaise + data.sgstPaise + data.igstPaise,
      issuedAt,
    });

    logger.info(
      { orderNumber: order.orderNumber, documentNumber, refundNumber: refund.refundNumber },
      'credit note issued',
    );

    return document;
  },

  /* ---------------------------------------------------------- rendering */

  async buildInvoiceData(
    order: OrderWithDetail,
    documentNumber: string,
    kind: 'TAX_INVOICE',
    issuedAt = clock.now(),
  ): Promise<InvoiceDocumentData> {
    const seller = await sellerParty();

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
  ): Promise<InvoiceDocumentData> {
    const seller = await sellerParty();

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
   * Fetches the stored bytes and VERIFIES the checksum.
   *
   * The point of storing a checksum is to use it. A mismatch means the stored document is not the
   * one we issued, which is a serious enough condition to refuse the download rather than serve a
   * file whose figures nobody can vouch for.
   */
  async download(
    documentNumber: string,
  ): Promise<{ bytes: Buffer; mimeType: string; documentNumber: string }> {
    const document = await documentRepository.findByNumber(documentNumber);
    if (!document) throw AppError.notFound('Document not found');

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
