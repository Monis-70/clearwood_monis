import { documentRepository } from '../../repositories/document.repository';

/**
 * The order statuses a tax invoice may be issued in: an invoice is a demand for money that has
 * been agreed, so never for a draft, an unpaid or a closed-unpaid order. `invoiceService` refuses
 * the rest, and D10's ISSUE_INVOICE reads the same list.
 */
export const INVOICEABLE_ORDER_STATUSES: readonly string[] = [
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
];

/** D10 - whether `invoiceService.issueInvoice` would issue this order's tax invoice now. */
export async function invoiceable(order: { id: string; status: string }): Promise<boolean> {
  if (!INVOICEABLE_ORDER_STATUSES.includes(order.status)) return false;
  return !(await documentRepository.findForOrder(order.id, 'TAX_INVOICE'));
}
