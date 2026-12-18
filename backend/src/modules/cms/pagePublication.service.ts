import type { Prisma } from '@prisma/client';

import type { PagePublishInput, PageScheduleInput } from '@shared/schemas/cms';
import {
  PAGE_ACTIONS,
  type BlockType,
  type PageAction,
  type PagePublicationState,
  type PageStatus,
} from '@shared/enums';
import { formatIstDate, istParts } from '@shared/time';

import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { catalogOutbox } from '../../events/catalogOutbox';
import { outbox, runInTransaction, type OutboxTx } from '../../events/outbox';
import { auditLogRepository } from '../../repositories/auditLog.repository';
import {
  pageBlockRepository,
  pageRepository,
  pageRevisionRepository,
  type PageRevisionRecord,
  type PageWithBlocks,
} from '../../repositories/page.repository';
import { AppError } from '../../utils/AppError';
import { clock } from '../../utils/clock';
import { jsonColumn } from '../../utils/jsonColumn';
import { auditService, type AuditEntry } from '../auth/audit.service';
import { slugRedirectService } from '../catalog-admin/slugRedirect.service';

import { blockValidator, type ValidatedBlock } from './blockValidator';
import { cmsCacheService } from './cmsCache.service';
import { PAGE_LEFT_OUT, pageService } from './page.service';
import { auditRowFor, editChanges, SYSTEM_ACTOR, type Actor } from './pageAudit';
import { liveFromRows } from './pageLive';
import {
  blockRowsOf,
  contentHash,
  draftFieldsOf,
  parseSnapshot,
  toSnapshot,
  type PageSnapshot,
} from './pageSnapshot';

/**
 * D3 (A-052) - page publication.
 *
 * A page's own fields and blocks are its DRAFT; customers see only a frozen revision. Publishing
 * validates the draft (the publish gate), freezes it into a PageRevision and points the page at it
 * (`publishedRevisionId`, with the live revision's slug, title, type and noIndex beside it for the
 * public lookups). Scheduling freezes it the same way into `scheduledRevisionId`; the outbox
 * delivers its activation at `scheduledAt` (`page.schedule.due`), which moves the pointer. Until
 * then a live page stays live on what it showed before.
 *
 *   draft rows --publish--> revision N <-- publishedRevisionId   (live while status and window allow)
 *   draft rows --schedule-> revision M <-- scheduledRevisionId   (becomes the published one at its time)
 *
 * Every status write is a compare-and-set in one transaction with its revision, its audit row and
 * what it announces (S1), behind the page row's lock (S3), so a publish freezes a whole draft and
 * two writers to one page queue rather than interleave.
 */

/** What staff can do to a page's publication, and the system's own move (ACTIVATE). */
export type PagePublicationAction = PageAction | 'ACTIVATE';

/**
 * S1 - the one transition table: the status each action leaves a page in, from each status.
 * DISCARD_CHANGES keeps the status: it puts the page's newest frozen revision back into the draft.
 */
export const PAGE_TRANSITIONS: Record<
  PageStatus,
  Partial<Record<PagePublicationAction, PageStatus>>
> = {
  DRAFT: { PUBLISH: 'PUBLISHED', SCHEDULE: 'SCHEDULED' },
  // ACTIVATE is the system's: the scheduled revision's time came.
  SCHEDULED: {
    PUBLISH: 'PUBLISHED',
    SCHEDULE: 'SCHEDULED',
    UNPUBLISH: 'DRAFT',
    DISCARD_CHANGES: 'SCHEDULED',
    ACTIVATE: 'PUBLISHED',
  },
  PUBLISHED: {
    PUBLISH: 'PUBLISHED',
    SCHEDULE: 'SCHEDULED',
    UNPUBLISH: 'DRAFT',
    DISCARD_CHANGES: 'PUBLISHED',
  },
  ARCHIVED: { PUBLISH: 'PUBLISHED', SCHEDULE: 'SCHEDULED' },
};

const ACTION_WORDS: Record<PagePublicationAction, string> = {
  PUBLISH: 'published',
  SCHEDULE: 'scheduled',
  UNPUBLISH: 'unpublished',
  DISCARD_CHANGES: 'reset to its published version',
  ACTIVATE: 'activated',
};

/** A page as the admin is shown it: the draft, and how it stands against what is live (D3). */
export type PageView = PageWithBlocks &
  PagePublicationFacts & {
    /** The draft differs from the revision it was last published or scheduled as. */
    hasUnpublishedChanges: boolean;
    allowedActions: PageAction[];
  };

export interface PublishBlocker {
  code: string;
  blockId?: string;
  blockType?: string;
  detail?: unknown;
}

/** The columns a page shows nothing live with. */
const NOT_LIVE = {
  publishedRevisionId: null,
  liveSlug: null,
  liveTitle: null,
  liveType: null,
  liveNoIndex: null,
  liveAt: null,
} satisfies Prisma.PageUncheckedUpdateManyInput;

/** The columns a page has nothing waiting with. */
const NOT_SCHEDULED = {
  scheduledRevisionId: null,
  scheduledSlug: null,
  scheduledAt: null,
} satisfies Prisma.PageUncheckedUpdateManyInput;

const blockConfig = jsonColumn<Record<string, unknown>>(undefined, 'PageBlock.configJson');
const rawConfig = jsonColumn<Record<string, unknown>>(undefined, 'PageBlock.rawConfigJson');

/** The live revision's routing facts, written beside its pointer. */
function liveColumnsOf(
  revision: { id: string },
  snapshot: PageSnapshot,
  liveAt: Date,
): Prisma.PageUncheckedUpdateManyInput {
  return {
    publishedRevisionId: revision.id,
    liveSlug: snapshot.slug,
    liveTitle: snapshot.title,
    liveType: snapshot.type,
    liveNoIndex: snapshot.noIndex,
    liveAt,
  };
}

/** The status `action` moves this page to, or 409 naming what is allowed from here. */
function targetOf(page: { id: string; status: string }, action: PagePublicationAction): PageStatus {
  const from = page.status as PageStatus;
  const to = PAGE_TRANSITIONS[from]?.[action];
  if (!to) {
    throw new AppError(
      409,
      'INVALID_PAGE_TRANSITION',
      `This page is ${from.toLowerCase()}: it cannot be ${ACTION_WORDS[action]} from there`,
      {
        id: page.id,
        from,
        action,
        allowed: Object.keys(PAGE_TRANSITIONS[from] ?? {}).filter((name) => name !== 'ACTIVATE'),
      },
    );
  }
  return to;
}

/**
 * The revision a page's draft is compared with (D3): the scheduled one while one waits (it is the
 * newest frozen state), else the live one. None for a page that is not published or scheduled.
 */
function baselineIdOf(page: {
  status: string;
  publishedRevisionId: string | null;
  scheduledRevisionId: string | null;
}): string | null {
  if (page.status !== 'PUBLISHED' && page.status !== 'SCHEDULED') return null;
  return page.scheduledRevisionId ?? page.publishedRevisionId;
}

/** D10's pattern: what the transition table allows from this status, for staff. */
function allowedActionsOf(status: string, hasUnpublishedChanges: boolean): PageAction[] {
  const table = PAGE_TRANSITIONS[status as PageStatus] ?? {};
  return PAGE_ACTIONS.filter(
    (action) =>
      table[action] !== undefined && (action !== 'DISCARD_CHANGES' || hasUnpublishedChanges),
  );
}

/** An instant as a person in India reads it, `08/12/2026 18:30 IST` (S4: shared/src/time.ts). */
function istDateTime(instant: Date): string {
  const { hour, minute } = istParts(instant);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${formatIstDate(instant)} ${pad(hour)}:${pad(minute)} IST`;
}

/**
 * BC-53 (UX-34): a window whose end has already passed would show customers nothing, so it is
 * refused, naming the field to change and when it ended.
 */
function assertWindowOpen(expiresAt: Date | null, now: Date): void {
  if (expiresAt && expiresAt <= now) {
    throw new AppError(
      422,
      'PUBLISH_WINDOW_ENDED',
      `This page's end, ${istDateTime(expiresAt)}, has passed: clear the end or choose a later one`,
      { field: 'expiresAt', endedAt: expiresAt.toISOString() },
    );
  }
}

export interface PagePublicationFacts {
  state: PagePublicationState;
  /** When what customers see started (LIVE, ENDED) or starts (SCHEDULED). */
  liveFrom: Date | null;
  /** When it stops (LIVE, SCHEDULED) or stopped (ENDED); null: no end. */
  liveUntil: Date | null;
}

/** BC-53: what customers see of a page right now, from when, until when. */
function publicationOf(
  page: {
    status: string;
    publishedAt: Date | null;
    scheduledAt: Date | null;
    expiresAt: Date | null;
    publishedRevisionId: string | null;
    scheduledRevisionId: string | null;
  },
  now: Date,
): PagePublicationFacts {
  const listed = page.status === 'PUBLISHED' || page.status === 'SCHEDULED';
  // D3: with no pointer, a page the previous release published is shown from its rows, by its rule.
  const fromRows = !page.publishedRevisionId && !page.scheduledRevisionId;
  if (!listed || (fromRows && page.status === 'SCHEDULED' && !page.publishedAt)) {
    return { state: 'NOT_LIVE', liveFrom: null, liveUntil: null };
  }
  if (page.expiresAt && page.expiresAt <= now) {
    return { state: 'ENDED', liveFrom: page.publishedAt, liveUntil: page.expiresAt };
  }
  const shown = page.publishedRevisionId !== null || fromRows;
  if (shown && (!page.publishedAt || page.publishedAt <= now)) {
    return { state: 'LIVE', liveFrom: page.publishedAt, liveUntil: page.expiresAt };
  }
  return {
    state: 'SCHEDULED',
    liveFrom: shown ? page.publishedAt : page.scheduledAt,
    liveUntil: page.expiresAt,
  };
}

/** S1 - the compare-and-set; a miss on a staff path is 409 with a stable code. */
async function move(
  page: { id: string; status: string },
  to: PageStatus,
  data: Prisma.PageUncheckedUpdateManyInput,
  tx: OutboxTx,
): Promise<void> {
  if (!(await pageRepository.movePublication(page.id, page.status, { ...data, status: to }, tx))) {
    throw new AppError(
      409,
      'PAGE_CHANGED',
      'This page changed while you were working on it - reload and try again',
      { id: page.id, from: page.status, to },
    );
  }
}

/** Freezes the draft into the page's next revision, in the caller's transaction. */
async function freeze(
  page: PageWithBlocks,
  actor: Actor,
  note: string,
  tx: OutboxTx,
): Promise<{ revision: PageRevisionRecord; snapshot: PageSnapshot }> {
  const snapshot = toSnapshot(page);
  const version = await pageRevisionRepository.nextVersion(page.id, tx);
  const revision = await pageRevisionRepository.create(
    {
      pageId: page.id,
      version,
      snapshotJson: JSON.stringify(snapshot),
      contentHash: contentHash(snapshot),
      editedById: actor.actorId,
      editedByName: actor.actorName,
      note,
    },
    tx,
  );
  return { revision, snapshot };
}

async function audit(tx: OutboxTx, actor: Actor, entry: AuditEntry): Promise<void> {
  await auditLogRepository.create(auditRowFor(actor, entry), tx);
}

/**
 * D3 - a new slug goes live: the old live URL redirects to it from now. Written after the page
 * row moved, in the same transaction (A-074: never a redirect without the rename it records).
 */
async function redirectLiveSlug(
  page: { id: string; liveSlug: string | null },
  slug: string,
  tx: OutboxTx,
): Promise<void> {
  if (!page.liveSlug || page.liveSlug === slug) return;
  await slugRedirectService.recordSlugChange('PAGE', page.id, page.liveSlug, slug, tx);
}

/**
 * What a publication change announces (A-129): the content search documents now, and once more
 * when the window ends by itself, so a page leaves search and the caches at its end.
 */
async function announce(
  tx: OutboxTx,
  pageId: string,
  expiresAt: Date | null,
  now: Date,
): Promise<void> {
  const aggregate = { type: 'Page', id: pageId };
  await catalogOutbox.content(tx, aggregate, 'page-write');
  if (expiresAt && expiresAt > now) {
    await catalogOutbox.content(tx, aggregate, 'page-write', { notBefore: expiresAt });
  }
}

/** The scheduled revision's activation, delivered by the outbox at its time. */
async function enqueueActivation(
  tx: OutboxTx,
  pageId: string,
  revisionId: string,
  at: Date,
): Promise<void> {
  await outbox.enqueue(tx, {
    topic: 'page.schedule.due',
    aggregateType: 'Page',
    aggregateId: pageId,
    payload: { pageId, revisionId },
    dedupeKey: `page.schedule.due:${revisionId}`,
    notBefore: at,
  });
}

/** What settling a page did (`settleLocked`); null: nothing to do. */
type SettleOutcome = 'live' | 'scheduled' | 'cleared' | null;

/**
 * D3 - settles a page the previous release left out of step with its revision pointers (the
 * repository's `DRIFT`), behind its lock in the caller's transaction:
 *   - PUBLISHED with no live revision, or published again by the previous release since its live
 *     revision was taken (a 'published' revision with no content hash, newer than `liveAt`): its
 *     rows become its live revision;
 *   - SCHEDULED with no scheduled revision (the previous release's schedule): its rows become the
 *     scheduled revision, live at once if its time has passed;
 *   - anything else carrying live or scheduled columns (unpublished by the previous release):
 *     cleared.
 * A page with no pointer was shown from these same rows, so customers see no change. One that
 * already had a live revision now shows the previous release's later publish, which is announced
 * (its search document, the caches).
 */
async function settleLocked(page: PageWithBlocks, tx: OutboxTx): Promise<SettleOutcome> {
  const now = clock.now();
  const outcome = await settleRows(page, tx, now);
  if (outcome !== null && outcome !== 'cleared' && page.publishedRevisionId !== null) {
    await announce(tx, page.id, page.expiresAt, now);
  }
  return outcome;
}

async function settleRows(page: PageWithBlocks, tx: OutboxTx, now: Date): Promise<SettleOutcome> {
  if (page.status === 'PUBLISHED') {
    const legacy = await pageRevisionRepository.findLegacyPublish(page.id, tx);
    const republished =
      page.publishedRevisionId !== null &&
      legacy !== null &&
      (page.liveAt === null || legacy.createdAt > page.liveAt);
    if (page.publishedRevisionId && !republished) return null;

    // At or after the previous release's last publish (its clock and ours may differ), so a
    // second run finds nothing newer: idempotent. A page shown from its rows showed `updatedAt`,
    // and shows the same from its revision.
    const liveAt = legacy && legacy.createdAt > page.updatedAt ? legacy.createdAt : page.updatedAt;
    const { revision, snapshot } = await freeze(page, SYSTEM_ACTOR, 'live at deploy', tx);
    await move(
      page,
      'PUBLISHED',
      { ...liveColumnsOf(revision, snapshot, liveAt), ...NOT_SCHEDULED },
      tx,
    );
    return 'live';
  }

  if (page.status === 'SCHEDULED') {
    if (page.scheduledRevisionId) return null;

    const start = page.publishedAt ?? page.scheduledAt;
    const { revision, snapshot } = await freeze(page, SYSTEM_ACTOR, 'scheduled at deploy', tx);
    if (!start || start <= now) {
      await move(
        page,
        'PUBLISHED',
        { ...liveColumnsOf(revision, snapshot, start ?? now), ...NOT_SCHEDULED },
        tx,
      );
      return 'live';
    }
    await move(
      page,
      'SCHEDULED',
      {
        ...NOT_LIVE,
        scheduledRevisionId: revision.id,
        scheduledSlug: snapshot.slug,
        scheduledAt: start,
        publishedAt: start,
      },
      tx,
    );
    await enqueueActivation(tx, page.id, revision.id, start);
    return 'scheduled';
  }

  const stale =
    page.publishedRevisionId !== null ||
    page.scheduledRevisionId !== null ||
    page.liveSlug !== null;
  if (!stale) return null;
  await move(page, page.status as PageStatus, { ...NOT_LIVE, ...NOT_SCHEDULED }, tx);
  return 'cleared';
}

/**
 * A page behind its lock for a publication write (S3), settled first when the previous release
 * left it out of step (D3, `settleLocked`), so the write starts from what customers are shown.
 */
async function lockSettled(id: string, tx: OutboxTx): Promise<PageWithBlocks | null> {
  const page = await pageRepository.lockForWrite(id, tx);
  if (!page || !(await pageRepository.isDrifted(id, tx))) return page;
  await settleLocked(page, tx);
  return pageRepository.findById(id, tx);
}

export const pagePublicationService = {
  transitions: PAGE_TRANSITIONS,

  /** Is this page visible to the public right now? The JS twin of `livePageWhere`. */
  isLive(
    page: {
      status: string;
      publishedAt: Date | null;
      expiresAt: Date | null;
      publishedRevisionId: string | null;
      scheduledRevisionId: string | null;
    },
    now = clock.now(),
  ): boolean {
    if (liveFromRows(page, now)) return true;
    if (page.status !== 'PUBLISHED' && page.status !== 'SCHEDULED') return false;
    if (!page.publishedRevisionId) return false;
    if (page.publishedAt && page.publishedAt > now) return false;
    return !page.expiresAt || page.expiresAt > now;
  },

  /**
   * Every reason this page cannot be shown to customers, collected in one pass.
   *
   * Mirrors the product publish gate (PROJECT_CONTEXT): the save-time schema lets an editor store
   * half-finished work; this gate is what decides the work is finished.
   */
  async publishBlockers(page: PageWithBlocks): Promise<PublishBlocker[]> {
    const blockers: PublishBlocker[] = [];

    if (page.blocks.length === 0) blockers.push({ code: 'NO_BLOCKS' });
    if (!page.title.trim()) blockers.push({ code: 'NO_TITLE' });

    const validated: ValidatedBlock[] = [];

    for (const block of page.blocks) {
      if (!block.isActive) continue;

      const config = blockConfig.parse(block.configJson, {});

      try {
        validated.push(blockValidator.validate(block.type, config, { forPublish: true }));
      } catch (error) {
        blockers.push({
          code: 'BLOCK_INCOMPLETE',
          blockId: block.id,
          blockType: block.type,
          detail: error instanceof AppError ? error.details : String(error),
        });
      }
    }

    if (validated.length > 0) {
      try {
        await blockValidator.assertReferencesExist(validated);
      } catch (error) {
        blockers.push({
          code: 'BLOCK_REFERENCE_MISSING',
          detail: error instanceof AppError ? error.details : String(error),
        });
      }
    }

    return blockers;
  },

  async assertPublishable(page: PageWithBlocks, verb: 'published' | 'scheduled'): Promise<void> {
    const blockers = await this.publishBlockers(page);
    if (blockers.length > 0) {
      throw new AppError(422, 'PAGE_NOT_PUBLISHABLE', `This page is not ready to be ${verb}`, {
        blockers,
      });
    }
  },

  /**
   * Freezes the draft and makes it the live revision NOW (the publish gate first). BC-53 (UX-34),
   * A-101: a stored start still in the future is replaced by now; the end is kept unless the
   * request moves (`expiresAt`) or clears it (`null`); an end that has passed is refused (422
   * PUBLISH_WINDOW_ENDED) - publishing would show nothing.
   */
  async publish(
    id: string,
    input: PagePublishInput = {},
    actor: Actor = SYSTEM_ACTOR,
  ): Promise<PageWithBlocks> {
    const now = clock.now();

    await runInTransaction(async (tx) => {
      const page = await lockSettled(id, tx);
      if (!page) throw AppError.notFound('Page not found', { id });

      const to = targetOf(page, 'PUBLISH');
      const expiresAt = input.expiresAt === undefined ? page.expiresAt : input.expiresAt;
      assertWindowOpen(expiresAt, now);
      await this.assertPublishable(page, 'published');

      const { revision, snapshot } = await freeze(page, actor, 'published', tx);
      const publishedAt = page.publishedAt && page.publishedAt <= now ? page.publishedAt : now;
      await move(
        page,
        to,
        {
          ...liveColumnsOf(revision, snapshot, now),
          ...NOT_SCHEDULED,
          publishedAt,
          expiresAt,
          lastEditedById: actor.actorId,
        },
        tx,
      );
      await redirectLiveSlug(page, snapshot.slug, tx);
      await this.prune(page.id, tx);

      await audit(tx, actor, {
        action: 'UPDATE',
        entity: 'Page',
        entityId: id,
        entityLabel: snapshot.title,
        severity: 'CRITICAL',
        meta: {
          slug: snapshot.slug,
          status: to,
          revision: revision.version,
          liveFrom: publishedAt.toISOString(),
          liveUntil: expiresAt?.toISOString() ?? null,
          ...(page.liveSlug && page.liveSlug !== snapshot.slug
            ? { previousSlug: page.liveSlug }
            : {}),
        },
        changes: auditService.diff(
          { status: page.status, liveSlug: page.liveSlug, expiresAt: page.expiresAt },
          { status: to, liveSlug: snapshot.slug, expiresAt },
        ),
      });
      await announce(tx, id, expiresAt, now);
    });

    await cmsCacheService.invalidatePages();
    return this.afterPublicationChange(id);
  },

  /**
   * Freezes the draft to go live at `scheduledAt` (the publish gate first). A live page stays live
   * on what it shows now until then; one that is not live shows nothing until then. A time already
   * passed goes live at once, as it would have at its time.
   */
  async schedule(
    id: string,
    input: PageScheduleInput,
    actor: Actor = SYSTEM_ACTOR,
  ): Promise<PageWithBlocks> {
    const now = clock.now();
    const expiresAt = input.expiresAt ?? null;

    await runInTransaction(async (tx) => {
      const page = await lockSettled(id, tx);
      if (!page) throw AppError.notFound('Page not found', { id });

      targetOf(page, 'SCHEDULE');
      assertWindowOpen(expiresAt, now);
      await this.assertPublishable(page, 'scheduled');

      const { revision, snapshot } = await freeze(page, actor, 'scheduled', tx);
      const due = input.scheduledAt <= now;
      const to: PageStatus = due ? 'PUBLISHED' : 'SCHEDULED';

      if (due) {
        await move(
          page,
          to,
          {
            ...liveColumnsOf(revision, snapshot, now),
            ...NOT_SCHEDULED,
            publishedAt: input.scheduledAt,
            expiresAt,
            lastEditedById: actor.actorId,
          },
          tx,
        );
        await redirectLiveSlug(page, snapshot.slug, tx);
      } else {
        const liveNow = this.isLive(page, now);
        await move(
          page,
          to,
          {
            scheduledRevisionId: revision.id,
            scheduledSlug: snapshot.slug,
            scheduledAt: input.scheduledAt,
            expiresAt,
            // Not live now: nothing shows until the scheduled revision does.
            ...(liveNow ? {} : { ...NOT_LIVE, publishedAt: input.scheduledAt }),
            lastEditedById: actor.actorId,
          },
          tx,
        );
        await enqueueActivation(tx, page.id, revision.id, input.scheduledAt);
      }
      await this.prune(page.id, tx);

      await audit(tx, actor, {
        action: 'UPDATE',
        entity: 'Page',
        entityId: id,
        entityLabel: snapshot.title,
        severity: 'CRITICAL',
        meta: {
          slug: snapshot.slug,
          status: to,
          revision: revision.version,
          scheduledAt: input.scheduledAt.toISOString(),
          expiresAt: expiresAt?.toISOString() ?? null,
        },
        changes: auditService.diff(
          { status: page.status, scheduledAt: page.scheduledAt, expiresAt: page.expiresAt },
          { status: to, scheduledAt: due ? null : input.scheduledAt, expiresAt },
        ),
      });
      await announce(tx, id, expiresAt, now);
    });

    await cmsCacheService.invalidatePages();
    return this.afterPublicationChange(id);
  },

  /** Takes the page off the storefront: nothing live, nothing waiting. A draft stays a draft. */
  async unpublish(id: string, actor: Actor = SYSTEM_ACTOR): Promise<PageWithBlocks> {
    const now = clock.now();

    await runInTransaction(async (tx) => {
      const page = await lockSettled(id, tx);
      if (!page) throw AppError.notFound('Page not found', { id });
      // Already off the storefront: the same answer twice, not a conflict.
      if (page.status === 'DRAFT') return;

      const to = targetOf(page, 'UNPUBLISH');
      await move(page, to, { ...NOT_LIVE, ...NOT_SCHEDULED, lastEditedById: actor.actorId }, tx);

      await audit(tx, actor, {
        action: 'UPDATE',
        entity: 'Page',
        entityId: id,
        entityLabel: page.liveTitle ?? page.title,
        severity: 'CRITICAL',
        meta: { slug: page.liveSlug ?? page.slug, status: to },
        changes: auditService.diff(
          { status: page.status, liveSlug: page.liveSlug },
          { status: to, liveSlug: null },
        ),
      });
      await announce(tx, id, null, now);
    });

    await cmsCacheService.invalidatePages();
    return this.afterPublicationChange(id);
  },

  /**
   * Discard changes (D3): the page's newest frozen revision - the scheduled one, else the live
   * one - goes back into the draft, fields and blocks (with their ids). The draft it replaces is
   * kept as a revision first, so restoring that undoes the discard. Nothing to discard is the
   * same answer again; a page that is not published or scheduled is refused (409).
   */
  async discard(id: string, actor: Actor = SYSTEM_ACTOR): Promise<PageWithBlocks> {
    let discarded = false;

    await runInTransaction(async (tx) => {
      const page = await lockSettled(id, tx);
      if (!page) throw AppError.notFound('Page not found', { id });

      const baselineId = baselineIdOf(page);
      if (!baselineId || !PAGE_TRANSITIONS[page.status as PageStatus]?.DISCARD_CHANGES) {
        throw new AppError(
          409,
          'NO_PUBLISHED_REVISION',
          'This page is not published or scheduled, so there is no published version to go back to',
          { id, status: page.status },
        );
      }

      const revision = await pageRevisionRepository.findById(baselineId, tx);
      const snapshot = revision ? parseSnapshot(revision.snapshotJson) : null;
      if (!revision || !snapshot) {
        throw new Error(`the revision ${baselineId} of page ${id} is unreadable`);
      }
      if (contentHash(toSnapshot(page)) === (revision.contentHash ?? contentHash(snapshot))) return;

      const { revision: kept } = await freeze(page, actor, 'draft before discarding changes', tx);
      const after = await pageRepository.update(
        id,
        { ...draftFieldsOf(snapshot), version: { increment: 1 }, lastEditedById: actor.actorId },
        tx,
      );
      await pageBlockRepository.replaceAll(id, blockRowsOf(snapshot, id, { keepIds: true }), tx);
      await this.prune(id, tx);

      await audit(tx, actor, {
        action: 'UPDATE',
        entity: 'Page',
        entityId: id,
        entityLabel: snapshot.title,
        severity: 'NOTICE',
        meta: {
          change: 'CHANGES_DISCARDED',
          slug: snapshot.slug,
          title: snapshot.title,
          revision: revision.version,
          keptAsRevision: kept.version,
        },
        // A-128: the draft's own fields it put back (its blocks are the revisions' to compare).
        changes: editChanges(page, after, PAGE_LEFT_OUT),
      });
      discarded = true;
    });

    const page = await this.reload(id);
    if (discarded) await pageService.syncPageMedia(page);
    return page;
  },

  /**
   * A-074, D3 - restoring copies an old revision into the DRAFT, never onto the live page, and
   * through today's rules: every block re-validated and re-sanitised with the current settings
   * (from what the editor wrote, `rawConfigJson`, where sanitising had changed it), the per-type
   * caps and the block cap; a revision those rules no longer accept is refused (422
   * REVISION_NOT_RESTORABLE, every failing block named). A slug it brings back must be free; no
   * redirect is written (that happens when a slug goes live). The draft it replaces is kept as a
   * revision first, so the restore can itself be undone.
   */
  async restore(pageId: string, version: number, actor: Actor = SYSTEM_ACTOR) {
    const iframeHosts = await cmsCacheService.iframeHosts();

    await runInTransaction(async (tx) => {
      const page = await lockSettled(pageId, tx);
      if (!page) throw AppError.notFound('Page not found', { id: pageId });

      const revision = await pageRevisionRepository.find(pageId, version, tx);
      if (!revision) throw AppError.notFound('Revision not found', { pageId, version });
      const restored = parseSnapshot(revision.snapshotJson);
      if (!restored) throw AppError.validation('That revision is unreadable', { pageId, version });

      const problems: { position: number; type: string; detail: unknown }[] = [];
      const rows: Prisma.PageBlockCreateManyInput[] = [];
      for (const block of restored.blocks) {
        const source = {
          ...blockConfig.parse(block.configJson, {}),
          ...rawConfig.parse(block.rawConfigJson, {}),
        };
        try {
          const validated = blockValidator.validate(block.type, source, { iframeHosts });
          rows.push({
            pageId,
            type: validated.type,
            position: block.position,
            isActive: block.isActive,
            deviceVisibility: block.deviceVisibility,
            configJson: JSON.stringify(validated.config),
            rawConfigJson: validated.rawConfig ? JSON.stringify(validated.rawConfig) : null,
            startsAt: block.startsAt ? new Date(block.startsAt) : null,
            endsAt: block.endsAt ? new Date(block.endsAt) : null,
            anchorId: block.anchorId,
            cssClass: block.cssClass,
          });
        } catch (error) {
          problems.push({
            position: block.position,
            type: block.type,
            detail: error instanceof AppError ? error.details : String(error),
          });
        }
      }
      if (rows.length > env.CMS_MAX_BLOCKS_PER_PAGE) {
        problems.push({
          position: -1,
          type: 'PAGE',
          detail: { max: env.CMS_MAX_BLOCKS_PER_PAGE, count: rows.length },
        });
      }
      if (problems.length === 0) {
        try {
          blockValidator.assertWithinPerTypeCaps(
            rows.map((row) => ({ type: row.type as BlockType })),
          );
        } catch (error) {
          problems.push({
            position: -1,
            type: 'PAGE',
            detail: error instanceof AppError ? error.details : String(error),
          });
        }
      }
      if (problems.length > 0) {
        throw new AppError(
          422,
          'REVISION_NOT_RESTORABLE',
          `Version ${version} cannot be restored: some of its blocks are not accepted any more`,
          { pageId, version, blocks: problems },
        );
      }

      if (restored.slug !== page.slug) await pageService.assertSlugFree(restored.slug, pageId);

      const { revision: kept } = await freeze(
        page,
        actor,
        `draft before restoring v${version}`,
        tx,
      );
      const after = await pageRepository.update(
        pageId,
        { ...draftFieldsOf(restored), version: { increment: 1 }, lastEditedById: actor.actorId },
        tx,
      );
      await pageBlockRepository.replaceAll(pageId, rows, tx);
      await this.prune(pageId, tx);

      await audit(tx, actor, {
        action: 'UPDATE',
        entity: 'Page',
        entityId: pageId,
        entityLabel: restored.title,
        severity: 'NOTICE',
        meta: {
          change: 'REVISION_RESTORED',
          restoredVersion: version,
          keptAsRevision: kept.version,
          slug: restored.slug,
          title: restored.title,
        },
        // A-128: the draft's own fields it brought back (its blocks are the revisions' to compare).
        changes: editChanges(page, after, PAGE_LEFT_OUT),
      });
    });

    const page = await this.reload(pageId);
    await pageService.syncPageMedia(page);
    return page;
  },

  /** The admin's view of pages: each draft against its newest frozen revision, in one query. */
  async views(pages: PageWithBlocks[]): Promise<PageView[]> {
    const ids = [...new Set(pages.map(baselineIdOf).filter((id): id is string => id !== null))];
    const hashes = new Map<string, string>();
    for (const revision of await pageRevisionRepository.findHashes(ids)) {
      const hash =
        revision.contentHash ??
        (await pageRevisionRepository
          .findById(revision.id)
          .then((full) => (full ? parseSnapshot(full.snapshotJson) : null))
          .then((snapshot) => (snapshot ? contentHash(snapshot) : null)));
      if (hash) hashes.set(revision.id, hash);
    }

    const now = clock.now();
    return pages.map((page) => {
      const baselineId = baselineIdOf(page);
      const baseline = baselineId ? hashes.get(baselineId) : undefined;
      const hasUnpublishedChanges =
        baseline !== undefined && contentHash(toSnapshot(page)) !== baseline;
      return {
        ...page,
        ...publicationOf(page, now),
        hasUnpublishedChanges,
        allowedActions: allowedActionsOf(page.status, hasUnpublishedChanges),
      };
    });
  },

  async view(page: PageWithBlocks): Promise<PageView> {
    const [view] = await this.views([page]);
    return view!;
  },

  /**
   * The system path (S1): `page.schedule.due`, delivered by the outbox at the scheduled time, in
   * its acknowledgement's transaction. Only the revision still scheduled is activated; anything
   * else (unscheduled, rescheduled, unpublished, deleted) is re-evaluated as nothing to do.
   */
  async activateScheduled(
    payload: { pageId: string; revisionId: string },
    tx: OutboxTx,
  ): Promise<boolean> {
    const page = await pageRepository.lockForWrite(payload.pageId, tx);
    if (!page || page.status !== 'SCHEDULED' || page.scheduledRevisionId !== payload.revisionId) {
      return false;
    }

    const now = clock.now();
    if (page.scheduledAt && page.scheduledAt > now) {
      // Delivered early (another clock): due again at its own time.
      await outbox.enqueue(tx, {
        topic: 'page.schedule.due',
        aggregateType: 'Page',
        aggregateId: page.id,
        payload,
        notBefore: page.scheduledAt,
      });
      return false;
    }

    const revision = await pageRevisionRepository.findById(payload.revisionId, tx);
    const snapshot = revision ? parseSnapshot(revision.snapshotJson) : null;
    if (!revision || !snapshot) {
      // Failing leaves the row to its retries and, in the end, the attention queue.
      throw new Error(
        `the scheduled revision ${payload.revisionId} of page ${page.id} is unreadable`,
      );
    }

    const to = targetOf(page, 'ACTIVATE');
    await move(
      page,
      to,
      {
        ...liveColumnsOf(revision, snapshot, now),
        ...NOT_SCHEDULED,
        publishedAt: page.publishedAt ?? page.scheduledAt ?? now,
      },
      tx,
    );
    await redirectLiveSlug(page, snapshot.slug, tx);

    await audit(tx, SYSTEM_ACTOR, {
      action: 'UPDATE',
      entity: 'Page',
      entityId: page.id,
      entityLabel: snapshot.title,
      severity: 'NOTICE',
      meta: { slug: snapshot.slug, status: to, revision: revision.version, scheduled: true },
      changes: auditService.diff(
        { status: page.status, liveSlug: page.liveSlug },
        { status: to, liveSlug: snapshot.slug },
      ),
    });
    await announce(tx, page.id, page.expiresAt, now);
    logger.info({ pageId: page.id, revision: revision.version }, 'cms: scheduled page went live');
    return true;
  },

  /**
   * Keeps the newest CMS_MAX_REVISIONS revisions of a page, and always the live and the scheduled
   * one (D3): pruning must never take away what customers see or what is due to go live.
   */
  async prune(pageId: string, tx: OutboxTx): Promise<void> {
    const pointers = await pageRepository.pointersOf(pageId, tx);
    const pruned = await pageRevisionRepository.prune(
      pageId,
      env.CMS_MAX_REVISIONS,
      [pointers?.publishedRevisionId ?? null, pointers?.scheduledRevisionId ?? null],
      tx,
    );
    if (pruned > 0) logger.debug({ pageId, pruned }, 'cms: pruned old page revisions');
  },

  async reload(id: string): Promise<PageWithBlocks> {
    const page = await pageRepository.findById(id);
    if (!page) throw AppError.notFound('Page not found', { id });
    return page;
  },

  /** After a publication change: the media the page's draft and frozen revisions show (D3). */
  async afterPublicationChange(id: string): Promise<PageWithBlocks> {
    const page = await this.reload(id);
    await pageService.syncPageMedia(page);
    return page;
  },

  /* -------------------------------------------------- the deploy snapshot (D3) */

  /**
   * The deploy snapshot: every page the previous release published, scheduled or unpublished is
   * given the revision pointers this release reads, from its current rows (`settleLegacyPage`).
   * Until then such a page is served from its rows (`livePageWhere`), so nothing a customer sees
   * changes on deploy whenever this runs. The seed and `npm run cms:snapshot-live` run it to the
   * end; the worker's `cms-snapshot-live` job one bounded batch per run (`maxBatches`, with its
   * `keepAlive` between pages); a page's first write settles that page (`settleForWrite`).
   * Idempotent: a settled page is not visited again, so a run with nothing to settle is one
   * indexed read. Each page is isolated: one that cannot be settled is logged and counted, and
   * stays served from its rows.
   */
  async snapshotLegacyPages(
    options: { batchSize?: number; maxBatches?: number; keepAlive?: () => Promise<void> } = {},
  ): Promise<{
    visited: number;
    live: number;
    scheduled: number;
    cleared: number;
    failed: number;
  }> {
    const batchSize = Math.max(1, options.batchSize ?? 100);
    const maxBatches = options.maxBatches ?? Number.POSITIVE_INFINITY;
    const outcome = { visited: 0, live: 0, scheduled: 0, cleared: 0, failed: 0 };
    let afterId: string | null = null;

    for (let batch = 0; batch < maxBatches; batch += 1) {
      const rows = await pageRepository.findPublicationDrift(afterId, batchSize);
      for (const row of rows) {
        // A job's run stops here once its time is up (JobTimeoutError), never inside a page.
        await options.keepAlive?.();
        outcome.visited += 1;
        try {
          const result = await this.settleLegacyPage(row.id);
          if (result) outcome[result] += 1;
        } catch (error) {
          outcome.failed += 1;
          logger.error(
            { err: error, pageId: row.id },
            'cms: a page could not be given its revision',
          );
        }
      }
      if (rows.length < batchSize) break;
      afterId = rows[rows.length - 1]!.id;
    }

    return outcome;
  },

  /** One page, settled behind its lock in a transaction of its own (`settleLocked`). */
  async settleLegacyPage(pageId: string): Promise<SettleOutcome> {
    return runInTransaction(async (tx) => {
      const page = await pageRepository.lockForWrite(pageId, tx);
      return page ? settleLocked(page, tx) : null;
    });
  },

  /**
   * D3 - before anything writes a page's draft, a page the previous release left out of step is
   * settled, in the writer's transaction and behind the page's lock: the rows customers are shown
   * become its revision first. So an edit never goes live through the row fallback, and no later
   * snapshot freezes an edit made since. Two reads when there is nothing to settle.
   */
  async settleForWrite(pageId: string, tx: OutboxTx): Promise<void> {
    await pageRepository.lock(pageId, tx);
    if (!(await pageRepository.isDrifted(pageId, tx))) return;
    const page = await pageRepository.findById(pageId, tx);
    if (page) await settleLocked(page, tx);
  },
};
