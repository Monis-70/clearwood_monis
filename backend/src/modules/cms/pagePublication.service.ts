import type { Prisma } from '@prisma/client';

import type { PageScheduleInput } from '@shared/schemas/cms';
import type { PageStatus } from '@shared/enums';

import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { catalogOutbox } from '../../events/catalogOutbox';
import { outbox, runInTransaction, type OutboxTx } from '../../events/outbox';
import { auditLogRepository } from '../../repositories/auditLog.repository';
import {
  pageRepository,
  pageRevisionRepository,
  type PageRevisionRecord,
  type PageWithBlocks,
} from '../../repositories/page.repository';
import { AppError } from '../../utils/AppError';
import { clock } from '../../utils/clock';
import { jsonColumn } from '../../utils/jsonColumn';
import type { AuditEntry } from '../auth/audit.service';

import { blockValidator, type ValidatedBlock } from './blockValidator';
import { cmsCacheService } from './cmsCache.service';
import { auditRowFor, SYSTEM_ACTOR, type Actor } from './pageAudit';
import { contentHash, parseSnapshot, toSnapshot, type PageSnapshot } from './pageSnapshot';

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

/** What staff (and the scheduled activation) can do to a page's publication. */
export type PagePublicationAction = 'PUBLISH' | 'SCHEDULE' | 'UNPUBLISH' | 'ACTIVATE';

/** S1 - the one transition table: the status each action moves a page to, from each status. */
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
    ACTIVATE: 'PUBLISHED',
  },
  PUBLISHED: { PUBLISH: 'PUBLISHED', SCHEDULE: 'SCHEDULED', UNPUBLISH: 'DRAFT' },
  ARCHIVED: { PUBLISH: 'PUBLISHED', SCHEDULE: 'SCHEDULED' },
};

const ACTION_WORDS: Record<PagePublicationAction, string> = {
  PUBLISH: 'published',
  SCHEDULE: 'scheduled',
  UNPUBLISH: 'unpublished',
  ACTIVATE: 'activated',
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

export const pagePublicationService = {
  transitions: PAGE_TRANSITIONS,

  /** Is this page visible to the public right now? The JS twin of `livePageWhere`. */
  isLive(
    page: {
      status: string;
      publishedAt: Date | null;
      expiresAt: Date | null;
      publishedRevisionId: string | null;
    },
    now = clock.now(),
  ): boolean {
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

  /** Freezes the draft and makes it the live revision now (the publish gate first). */
  async publish(id: string, actor: Actor = SYSTEM_ACTOR): Promise<PageWithBlocks> {
    const now = clock.now();

    await runInTransaction(async (tx) => {
      const page = await pageRepository.lockForWrite(id, tx);
      if (!page) throw AppError.notFound('Page not found', { id });

      const to = targetOf(page, 'PUBLISH');
      await this.assertPublishable(page, 'published');

      const { revision, snapshot } = await freeze(page, actor, 'published', tx);
      await move(
        page,
        to,
        {
          ...liveColumnsOf(revision, snapshot, now),
          ...NOT_SCHEDULED,
          publishedAt: page.publishedAt ?? now,
          lastEditedById: actor.actorId,
        },
        tx,
      );
      await this.prune(page.id, tx);

      await audit(tx, actor, {
        action: 'UPDATE',
        entity: 'Page',
        entityId: id,
        severity: 'CRITICAL',
        meta: { slug: snapshot.slug, status: to, revision: revision.version },
      });
      await announce(tx, id, page.expiresAt, now);
    });

    await cmsCacheService.invalidatePages();
    return this.reload(id);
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
      const page = await pageRepository.lockForWrite(id, tx);
      if (!page) throw AppError.notFound('Page not found', { id });

      targetOf(page, 'SCHEDULE');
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
        severity: 'CRITICAL',
        meta: {
          slug: snapshot.slug,
          status: to,
          revision: revision.version,
          scheduledAt: input.scheduledAt.toISOString(),
          expiresAt: expiresAt?.toISOString() ?? null,
        },
      });
      await announce(tx, id, expiresAt, now);
    });

    await cmsCacheService.invalidatePages();
    return this.reload(id);
  },

  /** Takes the page off the storefront: nothing live, nothing waiting. A draft stays a draft. */
  async unpublish(id: string, actor: Actor = SYSTEM_ACTOR): Promise<PageWithBlocks> {
    const now = clock.now();

    await runInTransaction(async (tx) => {
      const page = await pageRepository.lockForWrite(id, tx);
      if (!page) throw AppError.notFound('Page not found', { id });
      // Already off the storefront: the same answer twice, not a conflict.
      if (page.status === 'DRAFT') return;

      const to = targetOf(page, 'UNPUBLISH');
      await move(page, to, { ...NOT_LIVE, ...NOT_SCHEDULED, lastEditedById: actor.actorId }, tx);

      await audit(tx, actor, {
        action: 'UPDATE',
        entity: 'Page',
        entityId: id,
        severity: 'CRITICAL',
        meta: { slug: page.liveSlug ?? page.slug, status: to },
      });
      await announce(tx, id, null, now);
    });

    await cmsCacheService.invalidatePages();
    return this.reload(id);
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

    await audit(tx, SYSTEM_ACTOR, {
      action: 'UPDATE',
      entity: 'Page',
      entityId: page.id,
      severity: 'NOTICE',
      meta: { slug: snapshot.slug, status: to, revision: revision.version, scheduled: true },
    });
    await announce(tx, page.id, page.expiresAt, now);
    logger.info({ pageId: page.id, revision: revision.version }, 'cms: scheduled page went live');
    return true;
  },

  /** Keeps the newest CMS_MAX_REVISIONS revisions of a page; history is capped. */
  async prune(pageId: string, tx: OutboxTx): Promise<void> {
    const pruned = await pageRevisionRepository.prune(pageId, env.CMS_MAX_REVISIONS, tx);
    if (pruned > 0) logger.debug({ pageId, pruned }, 'cms: pruned old page revisions');
  },

  async reload(id: string): Promise<PageWithBlocks> {
    const page = await pageRepository.findById(id);
    if (!page) throw AppError.notFound('Page not found', { id });
    return page;
  },

  /* -------------------------------------------------- the deploy snapshot (D3) */

  /**
   * The post-deploy command (`npm run cms:snapshot-live`) and the seed: every page the previous
   * release published, scheduled or unpublished is given the revision pointers the new release
   * reads, from its current rows - so nothing a customer sees changes on deploy. Idempotent (a page
   * it settled is not visited again) and batched by id.
   */
  async snapshotLegacyPages(
    options: { batchSize?: number } = {},
  ): Promise<{ visited: number; live: number; scheduled: number; cleared: number }> {
    const batchSize = Math.max(1, options.batchSize ?? 100);
    const outcome = { visited: 0, live: 0, scheduled: 0, cleared: 0 };
    let afterId: string | null = null;

    for (;;) {
      const rows = await pageRepository.findPublicationDrift(afterId, batchSize);
      for (const row of rows) {
        outcome.visited += 1;
        const result = await this.settleLegacyPage(row.id);
        if (result) outcome[result] += 1;
      }
      if (rows.length < batchSize) break;
      afterId = rows[rows.length - 1]!.id;
    }

    return outcome;
  },

  /**
   * One page, behind its lock:
   *   - PUBLISHED with no live revision, or published again by the previous release since its
   *     live revision was taken (a 'published' revision with no content hash, newer than `liveAt`):
   *     its rows become its live revision;
   *   - SCHEDULED with no scheduled revision (the previous release's schedule): its rows become the
   *     scheduled revision, live at once if its time has passed;
   *   - anything else carrying live or scheduled columns (unpublished by the previous release):
   *     cleared.
   */
  async settleLegacyPage(pageId: string): Promise<'live' | 'scheduled' | 'cleared' | null> {
    return runInTransaction(async (tx) => {
      const page = await pageRepository.lockForWrite(pageId, tx);
      if (!page) return null;
      const now = clock.now();

      if (page.status === 'PUBLISHED') {
        const legacy = await pageRevisionRepository.findLegacyPublish(page.id, tx);
        const republished =
          page.publishedRevisionId !== null &&
          legacy !== null &&
          (page.liveAt === null || legacy.createdAt > page.liveAt);
        if (page.publishedRevisionId && !republished) return null;

        // At or after the previous release's last publish (its clock and ours may differ), so a
        // second run finds nothing newer: idempotent.
        const liveAt =
          legacy && legacy.createdAt > page.updatedAt ? legacy.createdAt : page.updatedAt;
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
    });
  },
};
