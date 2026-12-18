import type { StoreLocation } from '@prisma/client';

import { PUBLIC_IMAGE_RENDITIONS } from '@shared/constants';
import {
  ASSISTED_ENQUIRY_FORM_SETTING,
  TYPICAL_ETA_DAYS_SETTING,
  type CmsReorderInput,
  type ContentSettingsInput,
  type NavigationItemCreateInput,
  type NavigationItemUpdateInput,
  type NavigationReorderInput,
  type StoreCreateInput,
  type StoreUpdateInput,
  type TestimonialCreateInput,
  type TestimonialUpdateInput,
} from '@shared/schemas/cms';
import type { ListQuery } from '@shared/schemas/common';
import type { ContentSettingsDto, PublicStoreDto } from '@shared/types/cms';
import type { PublicImageDto } from '@shared/types/storefront';

import { catalogOutbox, type Aggregate } from '../../events/catalogOutbox';
import { runInTransaction, type OutboxTx } from '../../events/outbox';
import {
  navigationAdminRepository,
  storeRepository,
  testimonialRepository,
} from '../../repositories/content.repository';
import { settingRepository } from '../../repositories/setting.repository';
import { updateVersioned } from '../../repositories/versioned';
import { settingService, type SettingRow } from '../../services/setting.service';
import { AppError } from '../../utils/AppError';
import { jsonColumn } from '../../utils/jsonColumn';
import { SYSTEM_ACTOR as SYSTEM_STATUS_ACTOR, type StatusActor } from '../auth/audit.service';
import { publicImageService, type PublicImages } from '../media/publicImage.service';
import { catalogCacheService } from '../catalog-admin/catalogCache.service';
import { mediaUsageService } from '../media/media-usage.service';

import { cmsCacheService } from './cmsCache.service';
import { toPublicStoreDto, toPublicTestimonialDto } from './cmsDto';
import { auditEdit, auditIn, auditReorder, SYSTEM_ACTOR, type Actor } from './pageAudit';

const idList = jsonColumn<string[]>(undefined, 'media id list');
const hours = jsonColumn<unknown[]>(undefined, 'StoreLocation.openingHoursJson');

const MAX_NAV_DEPTH = 3;

/** A-278's class: an item's parent is an item of the same menu (another menu's would hide it). */
function parentNotInMenu(parentId: string): AppError {
  return AppError.validation('That parent is not an item of this menu', {
    parentId,
    field: 'parentId',
  });
}

/**
 * A-129 - testimonials and stores render on pages, so each write announces the page content
 * (`content.changed`) in its own transaction; the page caches drop after the commit.
 */
function writeAnnounced<T>(aggregate: Aggregate, write: (tx: OutboxTx) => Promise<T>): Promise<T> {
  return runInTransaction(async (tx) => {
    const result = await write(tx);
    await catalogOutbox.content(tx, aggregate, 'page-write');
    return result;
  });
}

export const testimonialService = {
  /** A-115: a page of them (R5). */
  list(filter: { featured?: boolean; includeInactive?: boolean }, query: ListQuery) {
    return testimonialRepository.page(filter, query);
  },

  /** The public list: a page of testimonials with their avatars resolved (PROJECT_CONTEXT §51). */
  async listPublic(filter: { featured?: boolean }, query: ListQuery) {
    const page = await testimonialRepository.page(filter, query);
    const labels = PUBLIC_IMAGE_RENDITIONS.avatar;
    const images = await publicImageService.load([
      { ids: page.items.map((row) => row.avatarMediaId), labels },
    ]);

    return {
      ...page,
      items: page.items.map((row) =>
        toPublicTestimonialDto(row, images.get(row.avatarMediaId, labels)),
      ),
    };
  },

  async get(id: string) {
    const row = await testimonialRepository.findById(id);
    if (!row) throw AppError.notFound('Testimonial not found', { id });
    return row;
  },

  /** A-128 (S1): the testimonial, its announcement and its audit row (CREATE) commit together. */
  async create(input: TestimonialCreateInput, actor: Actor = SYSTEM_ACTOR) {
    const { mediaIds, ...rest } = input;

    const row = await runInTransaction(async (tx) => {
      const created = await testimonialRepository.create(
        {
          ...rest,
          authorLocation: rest.authorLocation ?? null,
          authorRole: rest.authorRole ?? null,
          avatarMediaId: rest.avatarMediaId ?? null,
          ratingBp: rest.ratingBp ?? null,
          productId: rest.productId ?? null,
          capturedAt: rest.capturedAt ?? null,
          mediaIdsJson: idList.serialize(mediaIds ?? null),
        },
        tx,
      );
      await auditIn(tx, actor, {
        action: 'CREATE',
        entity: 'Testimonial',
        entityId: created.id,
        entityLabel: created.authorName,
        severity: 'NOTICE',
      });
      await catalogOutbox.content(tx, { type: 'Testimonial', id: created.id }, 'page-write');
      return created;
    });

    await this.syncMedia(row.id, [row.avatarMediaId, ...(mediaIds ?? [])]);
    await cmsCacheService.invalidatePages();

    return row;
  },

  /** A-128 (S1): the edit commits with its audit row: what it changed, read in its transaction. */
  async update(id: string, input: TestimonialUpdateInput, actor: Actor = SYSTEM_ACTOR) {
    const existing = await this.get(id);
    const { version, mediaIds, ...rest } = input;

    await writeAnnounced({ type: 'Testimonial', id }, async (tx) => {
      // As this transaction found it: its version makes it the state the edit replaces.
      const before = (await testimonialRepository.findById(id, tx)) ?? existing;
      await updateVersioned(tx.testimonial, 'Testimonial', id, version, {
        ...rest,
        ...(mediaIds !== undefined ? { mediaIdsJson: idList.serialize(mediaIds ?? null) } : {}),
      });
      const after = (await testimonialRepository.findById(id, tx)) ?? before;
      await auditEdit(tx, actor, {
        entity: 'Testimonial',
        entityId: id,
        label: after.authorName,
        fields: Object.keys(input).filter((key) => key !== 'version'),
        before,
        after,
      });
    });

    const row = await this.get(id);
    await this.syncMedia(id, [row.avatarMediaId, ...(idList.parseOrNull(row.mediaIdsJson) ?? [])]);
    await cmsCacheService.invalidatePages();

    return row;
  },

  async remove(id: string, actor: Actor = SYSTEM_ACTOR): Promise<void> {
    const row = await this.get(id);
    await writeAnnounced({ type: 'Testimonial', id }, async (tx) => {
      await testimonialRepository.softDelete(id, tx);
      await auditIn(tx, actor, {
        action: 'DELETE',
        entity: 'Testimonial',
        entityId: id,
        entityLabel: row.authorName,
        severity: 'WARNING',
      });
    });
    await mediaUsageService.detachEntity('CMS_PAGE', id);
    await cmsCacheService.invalidatePages();
  },

  /** A-128: one audit row per testimonial the reorder moved, in its transaction. */
  async reorder(input: CmsReorderInput, actor: Actor = SYSTEM_ACTOR): Promise<void> {
    await writeAnnounced({ type: 'Testimonial', id: 'reorder' }, async (tx) => {
      const before = await testimonialRepository.positionsOf(
        input.order.map((entry) => entry.id),
        tx,
      );
      await testimonialRepository.reorder(input.order, tx);
      await auditReorder(
        tx,
        actor,
        'Testimonial',
        before.map((row) => ({ id: row.id, position: row.position, label: row.authorName })),
        input.order,
      );
    });
    await cmsCacheService.invalidatePages();
  },

  async syncMedia(id: string, ids: (string | null | undefined)[]): Promise<void> {
    await mediaUsageService.sync('CMS_PAGE', id, [
      ...new Set(ids.filter((entry): entry is string => Boolean(entry))),
    ]);
  },
};

export const storeService = {
  /** A-115: a page of them (R5). */
  list(includeInactive: boolean, query: ListQuery) {
    return storeRepository.page(includeInactive, query);
  },

  /** The public list: a page of stores with their photos resolved (PROJECT_CONTEXT §51). */
  async listPublic(query: ListQuery) {
    const page = await storeRepository.page(false, query);
    const images = await publicImageService.load([
      {
        ids: page.items.flatMap((row) => this.mediaIdsOf(row)),
        labels: PUBLIC_IMAGE_RENDITIONS.storePhoto,
      },
    ]);

    return { ...page, items: page.items.map((row) => this.withImages(row, images)) };
  },

  mediaIdsOf(store: { mediaIdsJson: string | null }): string[] {
    return idList.parseOrNull(store.mediaIdsJson) ?? [];
  },

  /** In `mediaIdsJson` order; a photo that is deleted or not READY is left out (BC-39: the DTO). */
  withImages(store: StoreLocation, images: PublicImages): PublicStoreDto {
    return toPublicStoreDto(
      store,
      this.mediaIdsOf(store)
        .map((id) => images.get(id, PUBLIC_IMAGE_RENDITIONS.storePhoto))
        .filter((image): image is PublicImageDto => image !== null),
    );
  },

  async get(id: string) {
    const row = await storeRepository.findById(id);
    if (!row) throw AppError.notFound('Store not found', { id });
    return row;
  },

  /** A-128 (S1): the store, its announcement and its audit row (CREATE) commit together. */
  async create(input: StoreCreateInput, actor: Actor = SYSTEM_ACTOR) {
    const clash = await storeRepository.slugExists(input.slug, null);
    if (clash) {
      throw new AppError(409, 'SLUG_TAKEN', `Another store uses "${input.slug}"`, {
        ...input,
        field: 'slug',
      });
    }

    const { openingHours, mediaIds, ...rest } = input;

    const row = await runInTransaction(async (tx) => {
      const created = await storeRepository.create(
        {
          ...rest,
          addressLine2: rest.addressLine2 ?? null,
          phone: rest.phone ?? null,
          email: rest.email ?? null,
          mapsUrl: rest.mapsUrl ?? null,
          latitude: rest.latitude ?? null,
          longitude: rest.longitude ?? null,
          openingHoursJson: hours.serialize(openingHours ?? null),
          mediaIdsJson: idList.serialize(mediaIds ?? null),
        },
        tx,
      );
      await auditIn(tx, actor, {
        action: 'CREATE',
        entity: 'StoreLocation',
        entityId: created.id,
        entityLabel: created.name,
        severity: 'NOTICE',
        meta: { slug: created.slug },
      });
      await catalogOutbox.content(tx, { type: 'StoreLocation', id: created.id }, 'page-write');
      return created;
    });

    await cmsCacheService.invalidatePages();
    return row;
  },

  /** A-128 (S1): the edit commits with its audit row: what it changed, read in its transaction. */
  async update(id: string, input: StoreUpdateInput, actor: Actor = SYSTEM_ACTOR) {
    const existing = await this.get(id);
    const { version, openingHours, mediaIds, ...rest } = input;

    if (rest.slug && rest.slug !== existing.slug) {
      const clash = await storeRepository.slugExists(rest.slug, id);
      if (clash) {
        throw new AppError(409, 'SLUG_TAKEN', `Another store uses "${rest.slug}"`, {
          ...rest,
          field: 'slug',
        });
      }
    }

    await writeAnnounced({ type: 'StoreLocation', id }, async (tx) => {
      // As this transaction found it: its version makes it the state the edit replaces.
      const before = (await storeRepository.findById(id, tx)) ?? existing;
      await updateVersioned(tx.storeLocation, 'StoreLocation', id, version, {
        ...rest,
        ...(openingHours !== undefined
          ? { openingHoursJson: hours.serialize(openingHours ?? null) }
          : {}),
        ...(mediaIds !== undefined ? { mediaIdsJson: idList.serialize(mediaIds ?? null) } : {}),
      });
      const after = (await storeRepository.findById(id, tx)) ?? before;
      await auditEdit(tx, actor, {
        entity: 'StoreLocation',
        entityId: id,
        label: after.name,
        fields: Object.keys(input).filter((key) => key !== 'version'),
        before,
        after,
      });
    });

    await cmsCacheService.invalidatePages();
    return this.get(id);
  },

  async remove(id: string, actor: Actor = SYSTEM_ACTOR): Promise<void> {
    const store = await this.get(id);
    await writeAnnounced({ type: 'StoreLocation', id }, async (tx) => {
      await storeRepository.softDelete(id, tx);
      await auditIn(tx, actor, {
        action: 'DELETE',
        entity: 'StoreLocation',
        entityId: id,
        entityLabel: store.name,
        severity: 'WARNING',
        meta: { slug: store.slug },
      });
    });
    await cmsCacheService.invalidatePages();
  },

  /** A-128: one audit row per store the reorder moved, in its transaction. */
  async reorder(input: CmsReorderInput, actor: Actor = SYSTEM_ACTOR): Promise<void> {
    await writeAnnounced({ type: 'StoreLocation', id: 'reorder' }, async (tx) => {
      const before = await storeRepository.positionsOf(
        input.order.map((entry) => entry.id),
        tx,
      );
      await storeRepository.reorder(input.order, tx);
      await auditReorder(
        tx,
        actor,
        'StoreLocation',
        before.map((row) => ({ id: row.id, position: row.position, label: row.name })),
        input.order,
      );
    });
    await cmsCacheService.invalidatePages();
  },
};

/* ------------------------------------------------------------- navigation */

/**
 * Admin CRUD over the EXISTING NavigationMenu / NavigationItem models from Prompt 2.
 *
 * The validation here is the whole point of the service: a menu item is a link a customer will
 * click, so it must point at something that exists. A CATEGORY item with a deleted category, or a
 * PAGE item pointing at a draft, is a 404 in the main navigation — the most visible place on the
 * site to have one.
 */
export const navigationAdminService = {
  listMenus() {
    return navigationAdminRepository.listMenus();
  },

  async menu(key: string) {
    const menu = await navigationAdminRepository.findMenu(key);
    if (!menu) throw AppError.notFound('Navigation menu not found', { key });

    return { ...menu, items: await navigationAdminRepository.itemsForMenu(menu.id) };
  },

  /** Resolves and checks the target, returning the columns to store. */
  async resolveTarget(
    input: NavigationItemCreateInput | NavigationItemUpdateInput,
    currentType?: string,
  ): Promise<Record<string, unknown>> {
    const type = input.type ?? currentType;

    switch (type) {
      case 'CATEGORY': {
        if (!input.categoryId) {
          throw AppError.validation('A CATEGORY item needs a categoryId', { field: 'categoryId' });
        }

        const category = await navigationAdminRepository.categoryExists(input.categoryId);
        if (!category) {
          throw AppError.validation('That category does not exist or is not live', {
            categoryId: input.categoryId,
            field: 'categoryId',
          });
        }

        return { categoryId: input.categoryId, collectionId: null, url: null, leadFormKey: null };
      }

      case 'COLLECTION': {
        if (!input.collectionId) {
          throw AppError.validation('A COLLECTION item needs a collectionId', {
            field: 'collectionId',
          });
        }

        const collection = await navigationAdminRepository.collectionExists(input.collectionId);
        if (!collection) {
          throw AppError.validation('That collection does not exist or is not live', {
            collectionId: input.collectionId,
            field: 'collectionId',
          });
        }

        return { collectionId: input.collectionId, categoryId: null, url: null, leadFormKey: null };
      }

      case 'PAGE': {
        if (!input.pageSlug) {
          throw AppError.validation('A PAGE item needs a pageSlug', { field: 'pageSlug' });
        }

        const page = await navigationAdminRepository.publishedPage(input.pageSlug);
        if (!page) {
          throw AppError.validation('That page is not published', {
            pageSlug: input.pageSlug,
            field: 'pageSlug',
          });
        }

        // The existing model has no pageId column, so the slug is stored as the url (D-rule: wire
        // the existing columns, add none).
        return {
          url: `/${page.slug}`,
          categoryId: null,
          collectionId: null,
          leadFormKey: null,
        };
      }

      case 'LEAD_FORM': {
        if (!input.leadFormKey) {
          throw AppError.validation('A LEAD_FORM item needs a leadFormKey', {
            field: 'leadFormKey',
          });
        }

        // 10B registers the forms; any non-empty key is accepted until then.
        return {
          leadFormKey: input.leadFormKey,
          categoryId: null,
          collectionId: null,
          url: null,
        };
      }

      case 'URL': {
        if (!input.url) throw AppError.validation('A URL item needs a url', { field: 'url' });

        // The schema already refuses anything that is not relative or https, which is what keeps
        // `javascript:` out of the navigation.
        return { url: input.url, categoryId: null, collectionId: null, leadFormKey: null };
      }

      default:
        throw AppError.validation(`Unknown navigation item type "${String(type)}"`, {
          field: 'type',
        });
    }
  },

  async depthOf(parentId: string | null, client?: OutboxTx): Promise<number> {
    let depth = 0;
    let cursor = parentId;

    while (cursor) {
      const parent = await navigationAdminRepository.findItem(cursor, client);
      if (!parent) break;

      depth += 1;
      cursor = parent.parentId;

      if (depth > MAX_NAV_DEPTH + 1) break;
    }

    return depth;
  },

  /**
   * F4 (A-170) - every write to a menu claims the menu's row first, in its transaction (moving its
   * version, `navigationAdminRepository.claimMenu`), so writes to one menu run one at a time and
   * each checks the menu as the last one left it. The item answers carry the menu's new version
   * as `menuVersion`. A-128 (S1): each write's audit row commits in the same transaction.
   */
  async createItem(key: string, input: NavigationItemCreateInput, actor: Actor = SYSTEM_ACTOR) {
    const menu = await navigationAdminRepository.findMenu(key);
    if (!menu) throw AppError.notFound('Navigation menu not found', { key });

    const target = await this.resolveTarget(input);
    // pageSlug is consumed by resolveTarget (it becomes `url`); it is not a column.
    const { pageSlug: _pageSlug, ...rest } = input;

    const item = await runInTransaction(async (tx) => {
      const menuVersion = await navigationAdminRepository.claimMenu(menu.id, undefined, tx);

      if (input.parentId) {
        const parent = await navigationAdminRepository.findItem(input.parentId, tx);
        if (parent?.menuId !== menu.id) throw parentNotInMenu(input.parentId);
      }
      const depth = await this.depthOf(input.parentId ?? null, tx);
      if (depth >= MAX_NAV_DEPTH) {
        throw AppError.validation(`Navigation may nest ${MAX_NAV_DEPTH} levels deep`, {
          depth: depth + 1,
          max: MAX_NAV_DEPTH,
          field: 'parentId',
        });
      }

      const created = await navigationAdminRepository.createItem(
        {
          ...rest,
          menuId: menu.id,
          parentId: input.parentId ?? null,
          badgeText: input.badgeText ?? null,
          badgeColor: input.badgeColor ?? null,
          iconMediaId: input.iconMediaId ?? null,
          menuColumn: input.menuColumn ?? null,
          ...target,
        } as never,
        tx,
      );
      await auditIn(tx, actor, {
        action: 'CREATE',
        entity: 'NavigationItem',
        entityId: created.id,
        entityLabel: created.label,
        severity: 'NOTICE',
        meta: { menu: key, label: created.label },
      });
      return { ...created, menuVersion };
    });

    await catalogCacheService.invalidateNavigation();
    return item;
  },

  /**
   * S1 (class 3): the item's edit commits with its audit row, which says when it was hidden.
   * A-128: the row names the item and what the edit changed, read behind the menu's claim.
   */
  async updateItem(id: string, input: NavigationItemUpdateInput, actor: Actor = SYSTEM_ACTOR) {
    const existing = await navigationAdminRepository.findItem(id);
    if (!existing) throw AppError.notFound('Navigation item not found', { id });

    const touchesTarget =
      input.type !== undefined ||
      input.categoryId !== undefined ||
      input.collectionId !== undefined ||
      input.url !== undefined ||
      input.leadFormKey !== undefined ||
      input.pageSlug !== undefined;

    const target = touchesTarget ? await this.resolveTarget(input, existing.type) : {};
    const { pageSlug: _pageSlug, parentId, version, ...rest } = input;

    const item = await runInTransaction(async (tx) => {
      // F4 - a change that names the menu's version is refused when another came first.
      const menuVersion = await navigationAdminRepository.claimMenu(existing.menuId, version, tx);
      // As the menu's last write left it (its claim serialises them).
      const current = await navigationAdminRepository.findItem(id, tx);
      if (!current) throw AppError.notFound('Navigation item not found', { id });

      if (parentId !== undefined && parentId !== existing.parentId) {
        const depth = await this.depthOf(parentId ?? null, tx);
        if (depth >= MAX_NAV_DEPTH) {
          throw AppError.validation(`Navigation may nest ${MAX_NAV_DEPTH} levels deep`, {
            depth: depth + 1,
            max: MAX_NAV_DEPTH,
            field: 'parentId',
          });
        }
        if (parentId === id) {
          throw new AppError(409, 'NAVIGATION_CYCLE', 'An item cannot be its own parent', {
            id,
            field: 'parentId',
          });
        }
        if (parentId) {
          const parent = await navigationAdminRepository.findItem(parentId, tx);
          if (parent?.menuId !== existing.menuId) throw parentNotInMenu(parentId);
          // The parent may not sit inside the item: the two would hide each other. The walk is
          // bounded, as the depth cap bounds every branch.
          let cursor = parent.parentId;
          for (let hops = 0; cursor && hops <= MAX_NAV_DEPTH + 1; hops += 1) {
            if (cursor === id) {
              throw new AppError(
                409,
                'NAVIGATION_CYCLE',
                'The chosen parent is inside this item: move it out first',
                { id, parentId, field: 'parentId' },
              );
            }
            cursor = (await navigationAdminRepository.findItem(cursor, tx))?.parentId ?? null;
          }
        }
      }

      const updated = await navigationAdminRepository.updateItem(
        id,
        {
          ...rest,
          ...(parentId !== undefined ? { parentId: parentId ?? null } : {}),
          ...target,
        } as never,
        tx,
      );
      await auditEdit(tx, actor, {
        entity: 'NavigationItem',
        entityId: id,
        label: updated.label,
        fields: Object.keys(input).filter((key) => key !== 'version'),
        before: current,
        after: updated,
      });
      return { ...updated, menuVersion };
    });

    await catalogCacheService.invalidateNavigation();
    return item;
  },

  /** A-128 (S1): the delete and its audit row (DELETE, named) commit behind the menu's claim. */
  async removeItem(id: string, actor: Actor = SYSTEM_ACTOR): Promise<void> {
    const existing = await navigationAdminRepository.findItem(id);
    if (!existing) throw AppError.notFound('Navigation item not found', { id });

    await runInTransaction(async (tx) => {
      await navigationAdminRepository.claimMenu(existing.menuId, undefined, tx);

      // Cascade would take the children silently; saying so is better than surprising an editor.
      // Counted after the menu's claim: a sub-item put in meanwhile is named here (S5).
      const children = await navigationAdminRepository.childCount(id, tx);
      const child = children > 0 ? await navigationAdminRepository.firstChild(id, tx) : null;
      if (child) {
        throw new AppError(409, 'NAVIGATION_HAS_CHILDREN', 'Move or delete the sub-items first', {
          children,
          conflictsWith: { id: child.id, name: child.label },
        });
      }

      // As the menu's last write left it (its claim serialises them): the name its row keeps.
      const current = await navigationAdminRepository.findItem(id, tx);
      if (!current) throw AppError.notFound('Navigation item not found', { id });
      await navigationAdminRepository.deleteItem(id, tx);
      await auditIn(tx, actor, {
        action: 'DELETE',
        entity: 'NavigationItem',
        entityId: id,
        entityLabel: current.label,
        severity: 'WARNING',
      });
    });
    await catalogCacheService.invalidateNavigation();
  },

  /** A-128: one audit row per item the reorder moved, behind the menu's claim. */
  async reorder(
    key: string,
    input: NavigationReorderInput,
    actor: Actor = SYSTEM_ACTOR,
  ): Promise<void> {
    const menu = await navigationAdminRepository.findMenu(key);
    if (!menu) throw AppError.notFound('Navigation menu not found', { key });

    await runInTransaction(async (tx) => {
      // F4 - a reorder sent from a stale list is refused rather than undoing another's change.
      await navigationAdminRepository.claimMenu(menu.id, input.version, tx);
      const before = await navigationAdminRepository.positionsOf(
        menu.id,
        input.order.map((entry) => entry.id),
        tx,
      );
      await navigationAdminRepository.reorder(menu.id, input.order, tx);
      await auditReorder(
        tx,
        actor,
        'NavigationItem',
        before.map((row) => ({ id: row.id, position: row.position, label: row.label })),
        input.order,
        { menu: key },
      );
    });
    await catalogCacheService.invalidateNavigation();
  },
};

/* ---------------------------------------------------------- site settings */

/** The keys an admin may write through the content screen. Anything else is refused. */
const WRITABLE_SETTINGS = new Set([
  'site.contact_phone',
  'site.whatsapp_number',
  'site.support_email',
  'site.address',
  'site.gstin_display',
  'site.social.instagram',
  'site.social.facebook',
  'site.social.youtube',
  'site.social.pinterest',
  'site.social.linkedin',
  'site.business_hours',
  'site.announcement_enabled',
  'site.newsletter_enabled',
  'site.usp_lines',
  'seo.default_title_template',
  'seo.default_description',
  'seo.og_default_media_id',
  'seo.robots_extra',
  'seo.google_site_verification',
  'cms.whitelisted_iframe_hosts',
]);

/**
 * BC-35, BC-38: public settings that exist only while an admin has set them. Writing `null`
 * removes the row, so `GET /settings/public` carries the key exactly when it is set; their value
 * shapes are checked by `contentSettingsSchema`.
 */
const OPTIONAL_SETTINGS: ReadonlyMap<string, { valueType: 'string' | 'json'; group: string }> =
  new Map([
    [ASSISTED_ENQUIRY_FORM_SETTING, { valueType: 'string', group: 'checkout' }],
    [TYPICAL_ETA_DAYS_SETTING, { valueType: 'json', group: 'shipping' }],
  ]);

export const siteSettingsService = {
  async get(): Promise<ContentSettingsDto> {
    const [content, seo, cms, optional] = await Promise.all([
      settingService.getGroup('content'),
      settingService.getGroup('seo'),
      settingService.getGroup('cms'),
      settingService.getKeys([...OPTIONAL_SETTINGS.keys()]),
    ]);

    return { ...content, ...seo, ...cms, ...optional };
  },

  /**
   * Writes only whitelisted keys. An open key/value writer over AppSetting would let the content
   * screen change the payment or pricing configuration, which is emphatically not content.
   *
   * A-128 (S1): the save's audit row commits with it, in the settings' transaction, with the values
   * before and after under the keys the content screen uses (`settingService.write`'s audit).
   */
  async set(
    input: ContentSettingsInput,
    actor: StatusActor = SYSTEM_STATUS_ACTOR,
  ): Promise<ContentSettingsDto> {
    const rejected = Object.keys(input).filter(
      (key) => !WRITABLE_SETTINGS.has(key) && !OPTIONAL_SETTINGS.has(key),
    );

    if (rejected.length > 0) {
      throw AppError.validation('These settings are not editable from the content screen', {
        rejected,
        writable: [...WRITABLE_SETTINGS, ...OPTIONAL_SETTINGS.keys()],
        field: rejected[0],
      });
    }

    const existing = await settingRepository.findByKeys(Object.keys(input));
    const typeOf = new Map(existing.map((row) => [row.key, row]));

    // Checked before anything is written: a refused request changes nothing.
    for (const [key, value] of Object.entries(input)) {
      if (OPTIONAL_SETTINGS.has(key)) continue;
      const valueType = typeOf.get(key)?.valueType ?? null;
      if (Array.isArray(value) && valueType !== 'json') {
        throw AppError.validation(`"${key}" is not a list setting`, { key, valueType, field: key });
      }
    }

    const rows: SettingRow[] = [];
    const removed: string[] = [];

    for (const [key, value] of Object.entries(input)) {
      const optional = OPTIONAL_SETTINGS.get(key);
      if (optional) {
        if (value === null) {
          removed.push(key);
        } else {
          rows.push({
            key,
            value: optional.valueType === 'json' ? JSON.stringify(value) : String(value),
            valueType: optional.valueType,
            group: optional.group,
            isPublic: true,
          });
        }
        continue;
      }

      const current = typeOf.get(key);
      const valueType =
        current?.valueType ??
        (typeof value === 'boolean' ? 'boolean' : typeof value === 'number' ? 'number' : 'string');

      rows.push({
        key,
        value: valueType === 'json' ? JSON.stringify(value) : value === null ? '' : String(value),
        valueType,
        group:
          current?.group ??
          (key.startsWith('seo.') ? 'seo' : key.startsWith('cms.') ? 'cms' : 'content'),
        isPublic: current?.isPublic ?? !key.startsWith('cms.'),
      });
    }

    // A-146: one transaction, with the outbox row that drops the public settings and tells the
    // storefront; a refused or failed write changes nothing. A-128: and with its audit row.
    await settingService.write('content', rows, removed, [], {
      actor,
      action: 'UPDATE',
      entity: 'AppSetting',
      entityId: 'content',
      entityLabel: 'Content settings',
      severity: 'CRITICAL',
    });
    await cmsCacheService.invalidateSettings();

    return this.get();
  },
};
