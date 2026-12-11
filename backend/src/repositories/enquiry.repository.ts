import type { Enquiry, Prisma } from '@prisma/client';

import { AdminRoleCode, type EnquiryStatus } from '@shared/enums';
import type { EnquiryListQuery } from '@shared/schemas/enquiry';

import { prisma } from '../config/prisma';

import { notDeleted, orderBy, pageResult, skipTake, type PageResult } from './helpers';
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
    const where: Prisma.EnquiryWhereInput = {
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

  /**
   * Optimistic locking: a stale `version` is a 409 STALE_RESOURCE, like every admin write.
   *
   * A-179 (lead decision D8): an enquiry of a closed account loses the person as it closes (CLOSED
   * or SPAM), in the same transaction. Its account's row is locked first (FOR SHARE), the row
   * account closure locks before it anonymises the account's closed enquiries, so the two are
   * serialised and neither misses the other: a closure that commits first is seen here, and one
   * that commits after sees this enquiry closed.
   */
  update(
    id: string,
    version: number,
    data: Prisma.EnquiryUpdateInput,
    customerId: string | null,
  ): Promise<void> {
    const fields = data as Record<string, unknown>;
    if (customerId === null) return updateVersioned(prisma.enquiry, 'Enquiry', id, version, fields);

    return prisma.$transaction(async (tx) => {
      const [account] = await tx.$queryRaw<{ status: string }[]>`
        SELECT status FROM Customer WHERE id = ${customerId} FOR SHARE`;
      await updateVersioned(tx.enquiry, 'Enquiry', id, version, fields);
      if (account?.status === 'CLOSED') {
        await tx.enquiry.updateMany({
          where: { id, status: { in: [...CLOSED_ENQUIRY_STATUSES] }, anonymisedAt: null },
          data: withoutThePerson(new Date()),
        });
      }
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

  /** A form key is live while some active surface offers it (checked before anything is stored). */
  async isOfferedFormKey(formKey: string, liveCategoryIds: Set<string>): Promise<boolean> {
    const [navigation, categories, block] = await Promise.all([
      prisma.navigationItem.findFirst({
        where: { type: 'LEAD_FORM', leadFormKey: formKey, isActive: true },
        select: { id: true },
      }),
      prisma.category.findMany({
        where: { leadFormKey: formKey, ...notDeleted, isActive: true },
        select: { id: true },
      }),
      prisma.pageBlock.findFirst({
        where: {
          type: 'LEAD_FORM_CTA',
          isActive: true,
          configJson: { contains: `"leadFormKey":"${formKey}"` },
        },
        select: { id: true },
      }),
    ]);
    return (
      navigation !== null ||
      block !== null ||
      categories.some((category) => liveCategoryIds.has(category.id))
    );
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
