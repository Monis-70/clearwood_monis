import type { Enquiry, Prisma } from '@prisma/client';

import { AdminRoleCode, type EnquiryStatus } from '@shared/enums';
import type { EnquiryExportQuery, EnquiryListQuery } from '@shared/schemas/enquiry';

import { prisma } from '../config/prisma';

import { batchAfter, notDeleted, orderBy, pageResult, skipTake, type PageResult } from './helpers';
import { reachableWhere } from './storefront.repository';
import { updateVersioned } from './versioned';

/** R1 - enquiries (contract work, custom furniture, interiors, bulk orders) are stored here. */

/**
 * A-179 (lead decision D8) - the statuses of an enquiry nobody works any more. A closed enquiry
 * loses the person in it when their account closes, and RETENTION_ENQUIRY_MONTHS after its last
 * change.
 */
export const CLOSED_ENQUIRY_STATUSES = [
  'CLOSED',
  'SPAM',
] as const satisfies readonly EnquiryStatus[];

/** What every removed personal detail of an enquiry reads as: one marker. */
export const REMOVED = '[removed]';

/**
 * A-179 - an enquiry without the person in it. Their name, email, phone and company, and every free
 * text (their message, staff's note about them) read `[removed]`; the form's answers, the link to
 * their account and their address and browser are cleared. The form, the product and category, the
 * city and pincode, the quantity and budget, the owner, source, status and dates stay, for counts.
 *
 * One shape for every row, so one predicated statement anonymises many and never writes a stale
 * read back; `version` moves, so a staff edit made from a read before it answers 409.
 */
export function withoutThePerson(now: Date): Prisma.EnquiryUpdateManyMutationInput {
  return {
    name: REMOVED,
    email: REMOVED,
    phone: REMOVED,
    companyName: REMOVED,
    message: REMOVED,
    adminNote: REMOVED,
    detailsJson: null,
    customerId: null,
    ip: null,
    userAgent: null,
    anonymisedAt: now,
    version: { increment: 1 },
  };
}

const SORTABLE = ['createdAt', 'updatedAt', 'status'] as const;

/** The enquiries the queue's filters match; the export (D7) filters the same way. */
function enquiryWhere(
  query: Pick<EnquiryListQuery, 'status' | 'formKey' | 'categoryId' | 'assignedToId' | 'q'>,
): Prisma.EnquiryWhereInput {
  return {
    ...notDeleted,
    ...(query.status ? { status: query.status } : {}),
    ...(query.formKey ? { formKey: query.formKey } : {}),
    ...(query.categoryId ? { categoryId: query.categoryId } : {}),
    ...(query.assignedToId ? { assignedToId: query.assignedToId } : {}),
    ...(query.q
      ? {
          OR: [
            { name: { contains: query.q } },
            { email: { contains: query.q } },
            { phone: { contains: query.q } },
            { companyName: { contains: query.q } },
          ],
        }
      : {}),
  };
}

/** D7 (A-175): what an enquiry export reads of each row - what the queue shows, nothing else. */
const ENQUIRY_EXPORT_COLUMNS = {
  id: true,
  formKey: true,
  status: true,
  name: true,
  email: true,
  phone: true,
  city: true,
  categoryId: true,
  productId: true,
  assignedToId: true,
  createdAt: true,
  anonymisedAt: true,
} as const satisfies Prisma.EnquirySelect;

export type EnquiryExportRow = Prisma.EnquiryGetPayload<{ select: typeof ENQUIRY_EXPORT_COLUMNS }>;

/** An active admin who can read the queue: an owner who cannot open an enquiry cannot work it. */
const assignableAdmin: Prisma.AdminUserWhereInput = {
  status: 'ACTIVE',
  ...notDeleted,
  roles: {
    some: {
      role: {
        isActive: true,
        OR: [
          { code: AdminRoleCode.SUPER_ADMIN },
          { permissions: { some: { permission: { code: 'lead.enquiry.read' } } } },
        ],
      },
    },
  },
};

export const enquiryRepository = {
  create(data: Prisma.EnquiryUncheckedCreateInput): Promise<Enquiry> {
    return prisma.enquiry.create({ data });
  },

  findById(id: string): Promise<Enquiry | null> {
    return prisma.enquiry.findFirst({ where: { id, ...notDeleted } });
  },

  async list(query: EnquiryListQuery): Promise<PageResult<Enquiry>> {
    const where = enquiryWhere(query);

    const [items, total] = await Promise.all([
      prisma.enquiry.findMany({
        where,
        ...skipTake(query),
        orderBy: orderBy(query.sort, query.order, SORTABLE, [{ createdAt: 'desc' }]),
      }),
      prisma.enquiry.count({ where }),
    ]);
    return pageResult(items, total, query);
  },

  /** D7 (A-175): how many enquiries the export's filters (the queue's) match. */
  countForExport(query: EnquiryExportQuery): Promise<number> {
    return prisma.enquiry.count({ where: enquiryWhere(query) });
  },

  /** D7 (A-175): one batch of the export, newest first, with only the columns the queue shows. */
  exportBatch(
    query: EnquiryExportQuery,
    after: string | null,
    take: number,
  ): Promise<EnquiryExportRow[]> {
    return prisma.enquiry.findMany({
      where: enquiryWhere(query),
      select: ENQUIRY_EXPORT_COLUMNS,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      ...batchAfter(after, take),
    });
  },

  /** D7 (A-175): the names of the staff an export's enquiries are assigned to, by id. */
  async staffNames(ids: readonly string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = await prisma.adminUser.findMany({
      where: { id: { in: [...new Set(ids)] } },
      select: { id: true, name: true },
    });
    return new Map(rows.map((row) => [row.id, row.name]));
  },

  /**
   * Optimistic locking: a stale `version` is a 409 STALE_RESOURCE, like every admin write.
   *
   * A-179 (lead decision D8): an enquiry of a closed account loses the person as it closes (CLOSED
   * or SPAM), in the same transaction. Its account's row is locked first (FOR SHARE), the row
   * account closure locks before it anonymises the account's closed enquiries, so the two are
   * serialised and neither misses the other: a closure that commits first is seen here, and one
   * that commits after sees this enquiry closed.
   */
  /**
   * `alongside` (A-128): more of the same write, in its transaction after the enquiry's (its audit
   * row), handed what the enquiry is now.
   */
  update(
    id: string,
    version: number,
    data: Prisma.EnquiryUpdateInput,
    customerId: string | null,
    alongside?: (tx: Prisma.TransactionClient, after: Enquiry) => Promise<void>,
  ): Promise<void> {
    const fields = data as Record<string, unknown>;
    if (customerId === null && !alongside) {
      return updateVersioned(prisma.enquiry, 'Enquiry', id, version, fields);
    }

    return prisma.$transaction(async (tx) => {
      const [account] =
        customerId === null
          ? []
          : await tx.$queryRaw<{ status: string }[]>`
        SELECT status FROM Customer WHERE id = ${customerId} FOR SHARE`;
      await updateVersioned(tx.enquiry, 'Enquiry', id, version, fields);
      if (account?.status === 'CLOSED') {
        await tx.enquiry.updateMany({
          where: { id, status: { in: [...CLOSED_ENQUIRY_STATUSES] }, anonymisedAt: null },
          data: withoutThePerson(new Date()),
        });
      }
      if (alongside) await alongside(tx, await tx.enquiry.findUniqueOrThrow({ where: { id } }));
    });
  },

  /** The page it was sent from, if a shopper can open it. */
  async findReachableProductId(slug: string): Promise<string | null> {
    const row = await prisma.product.findFirst({
      where: { slug, ...reachableWhere() },
      select: { id: true },
    });
    return row?.id ?? null;
  },

  async findCategoryId(slug: string): Promise<string | null> {
    const row = await prisma.category.findFirst({
      where: { slug, ...notDeleted },
      select: { id: true },
    });
    return row?.id ?? null;
  },

  /** Names for the context columns, one query each, never one per row. */
  async contextNames(
    categoryIds: string[],
    productIds: string[],
  ): Promise<{ categories: Map<string, string>; products: Map<string, string> }> {
    const [categories, products] = await Promise.all([
      categoryIds.length > 0
        ? prisma.category.findMany({
            where: { id: { in: categoryIds } },
            select: { id: true, name: true },
          })
        : Promise.resolve([]),
      productIds.length > 0
        ? prisma.product.findMany({
            where: { id: { in: productIds } },
            select: { id: true, name: true },
          })
        : Promise.resolve([]),
    ]);
    return {
      categories: new Map(categories.map((row) => [row.id, row.name])),
      products: new Map(products.map((row) => [row.id, row.name])),
    };
  },

  /**
   * A form key is live while some active surface offers it (checked before anything is stored):
   * a menu item or an effectively live category here; a block on a live page is the page
   * revision's (`pageLive.offersFormKey`, D3).
   */
  async isOfferedFormKey(formKey: string, liveCategoryIds: Set<string>): Promise<boolean> {
    const [navigation, categories] = await Promise.all([
      prisma.navigationItem.findFirst({
        where: { type: 'LEAD_FORM', leadFormKey: formKey, isActive: true },
        select: { id: true },
      }),
      prisma.category.findMany({
        where: { leadFormKey: formKey, ...notDeleted, isActive: true },
        select: { id: true },
      }),
    ]);
    return navigation !== null || categories.some((category) => liveCategoryIds.has(category.id));
  },

  findActiveAdmin(id: string): Promise<{ id: string } | null> {
    return prisma.adminUser.findFirst({
      where: { id, ...assignableAdmin },
      select: { id: true },
    });
  },

  findAssignableAdmins(): Promise<{ id: string; name: string }[]> {
    return prisma.adminUser.findMany({
      where: assignableAdmin,
      select: { id: true, name: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
  },
};
