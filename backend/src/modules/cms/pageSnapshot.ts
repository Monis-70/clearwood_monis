import { createHash } from 'node:crypto';

import type { Prisma } from '@prisma/client';

import { jsonColumn } from '../../utils/jsonColumn';

/**
 * D3 (A-052) - what a page revision freezes, and how a frozen revision is read back.
 *
 * A page's own fields and blocks are its DRAFT. Publishing or scheduling freezes the draft into a
 * PageRevision (`toSnapshot`), and everything public renders from that snapshot (`livePage`), never
 * from the rows an editor is changing. `contentHash` digests what a snapshot shows customers, so
 * a draft whose hash equals its live revision's has nothing left to publish.
 */

/** A block as a revision freezes it. `id` is the draft block's id then (absent before D3). */
export interface SnapshotBlock {
  id?: string;
  type: string;
  position: number;
  isActive: boolean;
  deviceVisibility: string;
  configJson: string;
  rawConfigJson: string | null;
  startsAt: string | null;
  endsAt: string | null;
  anchorId: string | null;
  cssClass: string | null;
}

export interface PageSnapshot {
  slug: string;
  title: string;
  type: string;
  template: string | null;
  excerpt: string | null;
  heroMediaId: string | null;
  ogMediaId: string | null;
  seoTitle: string | null;
  seoDescription: string | null;
  seoKeywords: string | null;
  canonicalUrl: string | null;
  noIndex: boolean;
  blocks: SnapshotBlock[];
}

/** The draft a snapshot is taken from: a page's fields and its blocks. */
export interface DraftPage {
  slug: string;
  title: string;
  type: string;
  template: string | null;
  excerpt: string | null;
  heroMediaId: string | null;
  ogMediaId: string | null;
  seoTitle: string | null;
  seoDescription: string | null;
  seoKeywords: string | null;
  canonicalUrl: string | null;
  noIndex: boolean;
  blocks: {
    id: string;
    type: string;
    position: number;
    isActive: boolean;
    deviceVisibility: string;
    configJson: string;
    rawConfigJson: string | null;
    startsAt: Date | null;
    endsAt: Date | null;
    anchorId: string | null;
    cssClass: string | null;
  }[];
}

/** A block the renderer can hydrate, from the draft or from a frozen revision. */
export interface RenderableBlock {
  id: string;
  type: string;
  position: number;
  isActive: boolean;
  deviceVisibility: string;
  configJson: string;
  startsAt: Date | null;
  endsAt: Date | null;
  anchorId: string | null;
  cssClass: string | null;
}

/** A page the renderer can hydrate: the draft (admin preview) or its live revision. */
export interface RenderablePage {
  id: string;
  slug: string;
  title: string;
  type: string;
  status: string;
  excerpt: string | null;
  heroMediaId: string | null;
  ogMediaId: string | null;
  seoTitle: string | null;
  seoDescription: string | null;
  seoKeywords: string | null;
  canonicalUrl: string | null;
  noIndex: boolean;
  publishedAt: Date | null;
  updatedAt: Date;
  blocks: RenderableBlock[];
}

const snapshotColumn = jsonColumn<PageSnapshot>(undefined, 'PageRevision.snapshotJson');

function byPosition<T extends { position: number }>(blocks: T[], tieBreak: (block: T) => string) {
  return [...blocks].sort(
    (a, b) => a.position - b.position || tieBreak(a).localeCompare(tieBreak(b)),
  );
}

export function toSnapshot(page: DraftPage): PageSnapshot {
  return {
    slug: page.slug,
    title: page.title,
    type: page.type,
    template: page.template,
    excerpt: page.excerpt,
    heroMediaId: page.heroMediaId,
    ogMediaId: page.ogMediaId,
    seoTitle: page.seoTitle,
    seoDescription: page.seoDescription,
    seoKeywords: page.seoKeywords,
    canonicalUrl: page.canonicalUrl,
    noIndex: page.noIndex,
    blocks: byPosition(page.blocks, (block) => block.id).map((block) => ({
      id: block.id,
      type: block.type,
      position: block.position,
      isActive: block.isActive,
      deviceVisibility: block.deviceVisibility,
      configJson: block.configJson,
      rawConfigJson: block.rawConfigJson,
      startsAt: block.startsAt?.toISOString() ?? null,
      endsAt: block.endsAt?.toISOString() ?? null,
      anchorId: block.anchorId,
      cssClass: block.cssClass,
    })),
  };
}

/**
 * The digest of what a snapshot shows customers. Block ids (a restore gives new ones) and the raw
 * input an editor typed (`rawConfigJson`, never rendered) are left out, and blocks are put in a
 * canonical order, so equal content always has the equal hash.
 */
export function contentHash(snapshot: PageSnapshot): string {
  const blocks = snapshot.blocks
    .map((block) => ({
      position: block.position,
      text: JSON.stringify([
        block.type,
        block.position,
        block.isActive,
        block.deviceVisibility,
        block.configJson,
        block.startsAt,
        block.endsAt,
        block.anchorId,
        block.cssClass,
      ]),
    }))
    .sort((a, b) => a.position - b.position || a.text.localeCompare(b.text))
    .map((entry) => entry.text);

  const canonical = JSON.stringify([
    snapshot.slug,
    snapshot.title,
    snapshot.type,
    snapshot.template,
    snapshot.excerpt,
    snapshot.heroMediaId,
    snapshot.ogMediaId,
    snapshot.seoTitle,
    snapshot.seoDescription,
    snapshot.seoKeywords,
    snapshot.canonicalUrl,
    snapshot.noIndex,
    blocks,
  ]);

  return createHash('sha256').update(canonical).digest('hex');
}

/** A stored snapshot, or null when it cannot be read. */
export function parseSnapshot(json: string): PageSnapshot | null {
  const parsed = snapshotColumn.parseOrNull(json);
  if (!parsed || typeof parsed.slug !== 'string' || !Array.isArray(parsed.blocks)) return null;
  return parsed;
}

/** The page fields a snapshot holds, as a draft update writes them. */
export function draftFieldsOf(snapshot: PageSnapshot): Prisma.PageUncheckedUpdateInput {
  return {
    slug: snapshot.slug,
    title: snapshot.title,
    type: snapshot.type,
    template: snapshot.template,
    excerpt: snapshot.excerpt,
    heroMediaId: snapshot.heroMediaId,
    ogMediaId: snapshot.ogMediaId,
    seoTitle: snapshot.seoTitle,
    seoDescription: snapshot.seoDescription,
    seoKeywords: snapshot.seoKeywords,
    canonicalUrl: snapshot.canonicalUrl,
    noIndex: snapshot.noIndex,
  };
}

/** A snapshot's blocks as draft rows; `keepIds` gives each block the id it was frozen with. */
export function blockRowsOf(
  snapshot: PageSnapshot,
  pageId: string,
  options: { keepIds: boolean },
): Prisma.PageBlockCreateManyInput[] {
  return snapshot.blocks.map((block) => ({
    ...(options.keepIds && block.id ? { id: block.id } : {}),
    pageId,
    type: block.type,
    position: block.position,
    isActive: block.isActive,
    deviceVisibility: block.deviceVisibility,
    configJson: block.configJson,
    rawConfigJson: block.rawConfigJson,
    startsAt: block.startsAt ? new Date(block.startsAt) : null,
    endsAt: block.endsAt ? new Date(block.endsAt) : null,
    anchorId: block.anchorId,
    cssClass: block.cssClass,
  }));
}

/** The page row's columns a live render needs beside the revision. */
export interface LivePageRow {
  id: string;
  status: string;
  publishedAt: Date | null;
  liveAt: Date | null;
}

/**
 * The live page customers see: the page's identity and window from its row, everything else from
 * the frozen revision. A block frozen before D3 has no id of its own and is given a stable one.
 */
export function livePage(
  row: LivePageRow,
  revision: { id: string; createdAt: Date },
  snapshot: PageSnapshot,
): RenderablePage {
  return {
    id: row.id,
    slug: snapshot.slug,
    title: snapshot.title,
    type: snapshot.type,
    status: row.status,
    excerpt: snapshot.excerpt,
    heroMediaId: snapshot.heroMediaId,
    ogMediaId: snapshot.ogMediaId,
    seoTitle: snapshot.seoTitle,
    seoDescription: snapshot.seoDescription,
    seoKeywords: snapshot.seoKeywords,
    canonicalUrl: snapshot.canonicalUrl,
    noIndex: snapshot.noIndex,
    publishedAt: row.publishedAt,
    updatedAt: row.liveAt ?? revision.createdAt,
    blocks: snapshot.blocks.map((block, index) => ({
      id: block.id ?? `${revision.id}-${index}`,
      type: block.type,
      position: block.position,
      isActive: block.isActive,
      deviceVisibility: block.deviceVisibility,
      configJson: block.configJson,
      startsAt: block.startsAt ? new Date(block.startsAt) : null,
      endsAt: block.endsAt ? new Date(block.endsAt) : null,
      anchorId: block.anchorId,
      cssClass: block.cssClass,
    })),
  };
}
