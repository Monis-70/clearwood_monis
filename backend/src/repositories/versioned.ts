import { AppError } from '../utils/AppError';

/**
 * Optimistic locking (Prompt 5).
 *
 * The version is part of the WHERE clause, not a read-then-write check, so two concurrent PATCHes
 * can never both succeed: the second one matches zero rows and is reported as 409 STALE_RESOURCE
 * with the version it should reload.
 */

interface VersionedDelegate {
  updateMany(args: {
    where: Record<string, unknown>;
    data: Record<string, unknown>;
  }): Promise<{ count: number }>;
  findUnique(args: { where: { id: string } }): Promise<{ version: number } | null>;
}

export function asVersioned(delegate: unknown): VersionedDelegate {
  return delegate as VersionedDelegate;
}

/**
 * What staff call each record edited against its version, as a refusal names it: "This help
 * category was changed by someone else", never the model's name run together. `details.entity`
 * keeps the model's name. A record edited this way needs its name here: `entity` is typed by it.
 */
const ENTITY_NAMES = {
  Announcement: 'announcement',
  Attribute: 'attribute',
  AttributeValue: 'attribute value',
  Banner: 'banner',
  Brand: 'brand',
  Category: 'category',
  Collection: 'collection',
  Coupon: 'coupon',
  Customer: 'customer',
  CustomerGroup: 'customer group',
  DiscountRule: 'discount rule',
  Enquiry: 'enquiry',
  Faq: 'FAQ',
  FaqCategory: 'FAQ category',
  HelpArticle: 'help article',
  HelpCategory: 'help category',
  NavigationMenu: 'navigation menu',
  NotificationTemplate: 'notification template',
  Page: 'page',
  PageBlock: 'page block',
  PriceAdjustment: 'price adjustment',
  PriceList: 'price list',
  Product: 'product',
  ShippingPincodeRange: 'pincode range',
  ShippingRate: 'shipping rate',
  ShippingZone: 'shipping zone',
  StoreLocation: 'store',
  Testimonial: 'testimonial',
  TierPrice: 'tier price',
  Variant: 'variant',
} as const satisfies Record<string, string>;

type VersionedEntity = keyof typeof ENTITY_NAMES;

export async function updateVersioned(
  delegate: unknown,
  entity: VersionedEntity,
  id: string,
  expectedVersion: number,
  data: Record<string, unknown>,
): Promise<void> {
  const model = asVersioned(delegate);

  const { count } = await model.updateMany({
    where: { id, version: expectedVersion },
    data: { ...data, version: { increment: 1 } },
  });

  if (count > 0) return;

  await refuseVersionMiss(delegate, entity, id, expectedVersion);
}

/**
 * Why a write predicated on `expectedVersion` matched no row: 404 when the row is gone, else 409
 * STALE_RESOURCE with the version to reload. For a write whose own predicate is wider than the
 * version (it has ruled out its other reasons first).
 */
export async function refuseVersionMiss(
  delegate: unknown,
  entity: VersionedEntity,
  id: string,
  expectedVersion: number,
): Promise<never> {
  const name: string = ENTITY_NAMES[entity];
  const current = await asVersioned(delegate).findUnique({ where: { id } });
  if (!current) {
    throw AppError.notFound(`${name.charAt(0).toUpperCase()}${name.slice(1)} not found`, { id });
  }

  throw new AppError(
    409,
    'STALE_RESOURCE',
    `This ${name} was changed by someone else — reload and try again`,
    { entity, id, yourVersion: expectedVersion, currentVersion: current.version },
  );
}
