import type { EnquiryStatus } from '../enums';

/** What the customer gets back: a reference, never their own details echoed. */
export interface EnquiryReceiptDto {
  reference: string;
  receivedAt: string;
}

export interface AdminEnquirySummaryDto {
  id: string;
  formKey: string;
  status: EnquiryStatus;
  /** `[removed]` once the person was removed from it (`anonymisedAt`), like every detail of theirs. */
  name: string;
  email: string | null;
  phone: string | null;
  city: string | null;
  categoryId: string | null;
  categoryName: string | null;
  productId: string | null;
  assignedToId: string | null;
  createdAt: string;
  /**
   * A-179 (lead decision D8): when the person was removed from it - their account closed, or
   * RETENTION_ENQUIRY_MONTHS passed since its last change once it was closed. Their name, email,
   * phone, company, message and staff's note then read `[removed]`; the form's answers and the
   * link to the account are gone. Null while their details are kept.
   */
  anonymisedAt?: string | null;
}

export interface AdminEnquiryDto extends AdminEnquirySummaryDto {
  pincode: string | null;
  companyName: string | null;
  message: string | null;
  quantity: number | null;
  budgetPaise: number | null;
  productName: string | null;
  customerId: string | null;
  source: string;
  details: Record<string, string | number | boolean>;
  adminNote: string | null;
  version: number;
  updatedAt: string;
}
