import type { Enquiry } from '@prisma/client';

import type { EnquiryStatus } from '@shared/enums';
import { ASSISTED_ENQUIRY_FORM_SETTING } from '@shared/schemas/cms';
import { istDateString } from '@shared/time';
import type {
  EnquiryCreateInput,
  EnquiryListQuery,
  EnquiryUpdateInput,
} from '@shared/schemas/enquiry';
import type {
  AdminEnquiryDto,
  AdminEnquirySummaryDto,
  EnquiryReceiptDto,
} from '@shared/types/enquiry';

import { logger } from '../../config/logger';
import { enquiryRepository } from '../../repositories/enquiry.repository';
import type { PageResult } from '../../repositories/helpers';
import { categoryService } from '../../services/category.service';
import { settingService } from '../../services/setting.service';
import { AppError } from '../../utils/AppError';
import { jsonColumn } from '../../utils/jsonColumn';
import type { RequestContext } from '../../utils/requestContext';
import { auditService, SYSTEM_ACTOR, type StatusActor } from '../auth/audit.service';
import { pageLive } from '../cms/pageLive';

/**
 * Enquiries: contract work, custom furniture, interiors, bulk orders - what a customer asks for
 * when the catalog does not sell it off the shelf (PROJECT_CONTEXT §47). The foundation Prompt 10B
 * builds its lead forms on: generic over `formKey`, never an order, no mail yet (SMTP is on hold).
 *
 * A form key is accepted only while some live surface offers it - an active LEAD_FORM navigation
 * item, a live category's `leadFormKey`, an active LEAD_FORM_CTA block, or the checkout's
 * assisted-order panel (`checkout.assisted_enquiry_form`, BC-35) - so the endpoint cannot become a
 * free-text inbox for keys nobody published. Personal details are never logged.
 */

type Details = Record<string, string | number | boolean>;
const detailsColumn = jsonColumn<Details>(undefined, 'Enquiry.detailsJson');

/** Who sent it: the signed-in customer, and the address and User-Agent `requestContext` read. */
export interface EnquiryOrigin extends Pick<RequestContext, 'ip' | 'userAgent'> {
  customerId: string | null;
}

function toSummary(
  row: Enquiry,
  names: { categories: Map<string, string> },
): AdminEnquirySummaryDto {
  return {
    id: row.id,
    formKey: row.formKey,
    status: row.status as EnquiryStatus,
    name: row.name,
    email: row.email,
    phone: row.phone,
    city: row.city,
    categoryId: row.categoryId,
    categoryName: row.categoryId ? (names.categories.get(row.categoryId) ?? null) : null,
    productId: row.productId,
    assignedToId: row.assignedToId,
    createdAt: row.createdAt.toISOString(),
    anonymisedAt: row.anonymisedAt?.toISOString() ?? null,
  };
}

async function loadOrThrow(id: string): Promise<Enquiry> {
  const row = await enquiryRepository.findById(id);
  if (!row) throw AppError.notFound('Enquiry not found', { id });
  return row;
}

export const enquiryService = {
  async submit(input: EnquiryCreateInput, origin: EnquiryOrigin): Promise<EnquiryReceiptDto> {
    const live = await categoryService.liveIds();
    const offeredAtCheckout =
      (await settingService.getValue(ASSISTED_ENQUIRY_FORM_SETTING)) === input.formKey;
    const offered =
      offeredAtCheckout ||
      (await enquiryRepository.isOfferedFormKey(input.formKey, live)) ||
      (await pageLive.offersFormKey(input.formKey, new Date()));
    if (!offered) {
      throw AppError.validation('This form is not available', {
        formKey: input.formKey,
        field: 'formKey',
      });
    }

    const categoryId = input.categorySlug
      ? await enquiryRepository.findCategoryId(input.categorySlug)
      : null;
    if (input.categorySlug && (!categoryId || !live.has(categoryId))) {
      throw AppError.validation('Unknown category', {
        categorySlug: input.categorySlug,
        field: 'categorySlug',
      });
    }

    const productId = input.productSlug
      ? await enquiryRepository.findReachableProductId(input.productSlug)
      : null;
    if (input.productSlug && !productId) {
      throw AppError.validation('Unknown product', {
        productSlug: input.productSlug,
        field: 'productSlug',
      });
    }

    const created = await enquiryRepository.create({
      formKey: input.formKey,
      // A filled honeypot is kept for review but never lands in the working queue.
      status: input.website ? 'SPAM' : 'NEW',
      name: input.name,
      email: input.email ?? null,
      phone: input.phone ?? null,
      pincode: input.pincode ?? null,
      city: input.city ?? null,
      companyName: input.companyName ?? null,
      message: input.message ?? null,
      quantity: input.quantity ?? null,
      budgetPaise: input.budgetPaise ?? null,
      categoryId,
      productId,
      customerId: origin.customerId,
      source: 'WEB',
      detailsJson: input.details ? detailsColumn.serialize(input.details) : null,
      ip: origin.ip,
      userAgent: origin.userAgent,
    });

    logger.info({ enquiryId: created.id, formKey: created.formKey }, 'enquiry received');
    return { reference: created.id, receivedAt: created.createdAt.toISOString() };
  },

  async list(query: EnquiryListQuery): Promise<PageResult<AdminEnquirySummaryDto>> {
    const page = await enquiryRepository.list(query);
    const names = await enquiryRepository.contextNames(
      [...new Set(page.items.flatMap((row) => (row.categoryId ? [row.categoryId] : [])))],
      [],
    );
    return { ...page, items: page.items.map((row) => toSummary(row, names)) };
  },

  async get(id: string): Promise<AdminEnquiryDto> {
    const row = await loadOrThrow(id);
    const names = await enquiryRepository.contextNames(
      row.categoryId ? [row.categoryId] : [],
      row.productId ? [row.productId] : [],
    );

    return {
      ...toSummary(row, names),
      pincode: row.pincode,
      companyName: row.companyName,
      message: row.message,
      quantity: row.quantity,
      budgetPaise: row.budgetPaise,
      productName: row.productId ? (names.products.get(row.productId) ?? null) : null,
      customerId: row.customerId,
      source: row.source,
      details: detailsColumn.parse(row.detailsJson, {}),
      adminNote: row.adminNote,
      version: row.version,
      updatedAt: row.updatedAt.toISOString(),
    };
  },

  /** Who an enquiry may be given to - names only, so assigning never needs system.user.read. */
  listAssignees(): Promise<{ id: string; name: string }[]> {
    return enquiryRepository.findAssignableAdmins();
  },

  /**
   * `canAssign`: the caller holds lead.enquiry.assign, which moving the owner requires. A-179: an
   * enquiry of a closed account loses the person as it closes (`enquiryRepository.update`).
   */
  /**
   * A-128: the change commits with its audit row - its workflow fields (status, owner, staff's
   * note) before and after, never the customer's details; a write that removed the person (their
   * account is closed, A-179) records no note, old or new. The row is named for the form and the
   * day it was sent, never for the person.
   */
  async update(
    id: string,
    input: EnquiryUpdateInput,
    canAssign: boolean,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<AdminEnquiryDto> {
    const row = await loadOrThrow(id);

    if (input.assignedToId !== undefined && !canAssign) {
      throw AppError.forbidden('Assigning an enquiry requires lead.enquiry.assign', {
        required: 'lead.enquiry.assign',
      });
    }
    if (input.assignedToId && !(await enquiryRepository.findActiveAdmin(input.assignedToId))) {
      throw AppError.validation('Assign enquiries to an active admin who can read them', {
        assignedToId: input.assignedToId,
        field: 'assignedToId',
      });
    }

    await enquiryRepository.update(
      id,
      input.version,
      {
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.assignedToId !== undefined ? { assignedToId: input.assignedToId } : {}),
        ...(input.adminNote !== undefined ? { adminNote: input.adminNote } : {}),
      },
      row.customerId,
      async (tx, after) => {
        // The version the write claimed makes `row` the enquiry it replaced.
        const anonymised = row.anonymisedAt == null && after.anonymisedAt != null;
        const workflow = (enquiry: Enquiry) => ({
          status: enquiry.status,
          assignedToId: enquiry.assignedToId,
          ...(anonymised ? {} : { adminNote: enquiry.adminNote }),
        });
        await auditService.recordActionIn(tx, {
          action: 'UPDATE',
          entity: 'Enquiry',
          entityId: id,
          entityLabel: `${row.formKey} enquiry of ${istDateString(row.createdAt)}`,
          actor,
          changes: auditService.diff(workflow(row), workflow(after)),
          meta: anonymised ? { anonymised: 'ACCOUNT_CLOSED' } : null,
        });
      },
    );

    return this.get(id);
  },
};
