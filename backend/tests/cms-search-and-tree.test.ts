import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { passwordService } from '../src/modules/auth/password.service';
import { catalogEvents } from '../src/events/catalogEvents';
import { catalogOutbox } from '../src/events/catalogOutbox';
import { helpService } from '../src/modules/cms/faq.service';
import { searchIndexerService } from '../src/modules/storefront/searchIndexer.service';
import { helpRepository } from '../src/repositories/faq.repository';
import { updateVersioned } from '../src/repositories/versioned';
import { AppError } from '../src/utils/AppError';

import { hold, raceAgainst } from './helpers/heldRace';
import { goLive } from './helpers/livePage';

/**
 * Prompt B1 Task 4 - the two loose ends left by 10A.
 *
 * `SearchDocument` accepted PAGE and HELP_ARTICLE but nothing ever wrote them, so the enum values
 * were a promise the indexer did not keep. And help re-parenting threw an unexplained 422.
 */

const app = createApp();
const API = '/api/v1';
const ADMIN_API = `${API}/admin`;
const TEST_PASSWORD = 'Rosewood-Teak-2026';

interface Session {
  header: string;
  csrf: string;
}

function cookiesOf(response: request.Response): string[] {
  const raw = response.headers['set-cookie'];
  return Array.isArray(raw) ? raw : raw ? [raw] : [];
}

async function admin(email: string): Promise<Session> {
  const role = await prisma.role.findUniqueOrThrow({ where: { code: 'SUPER_ADMIN' } });

  const user = await prisma.adminUser.upsert({
    where: { email },
    update: { status: 'ACTIVE', failedLoginCount: 0, lockedUntil: null, deletedAt: null },
    create: {
      email,
      name: 'B1 admin',
      passwordHash: await passwordService.hash(TEST_PASSWORD),
      status: 'ACTIVE',
    },
  });

  await prisma.adminUserRole.upsert({
    where: { adminUserId_roleId: { adminUserId: user.id, roleId: role.id } },
    update: {},
    create: { adminUserId: user.id, roleId: role.id },
  });

  const response = await request(app)
    .post(`${ADMIN_API}/auth/login`)
    .send({ email, password: TEST_PASSWORD });

  const jar = cookiesOf(response);
  return {
    header: jar.map((cookie) => cookie.split(';')[0]).join('; '),
    csrf:
      jar
        .find((cookie) => cookie.startsWith('cw_adm_csrf='))
        ?.split(';')[0]
        ?.split('=')[1] ?? '',
  };
}

let superAdmin: Session;

beforeAll(async () => {
  superAdmin = await admin('b1.super@clearwood.local');
});

/* ------------------------------------------------------ content in search */

describe('published content is searchable', () => {
  it('indexes published pages and help articles', async () => {
    await searchIndexerService.indexPages();
    await searchIndexerService.indexHelpArticles();

    const [pageDocs, articleDocs] = await Promise.all([
      prisma.searchDocument.count({ where: { entityType: 'PAGE' } }),
      prisma.searchDocument.count({ where: { entityType: 'HELP_ARTICLE' } }),
    ]);

    // G1: the enum values were accepted long before anything wrote them; prove rows exist.
    expect(pageDocs).toBeGreaterThanOrEqual(8);
    expect(articleDocs).toBe(15);
  });

  it('indexes the readable body, not the raw block JSON', async () => {
    await searchIndexerService.indexPages();

    const about = await prisma.page.findUniqueOrThrow({ where: { slug: 'about-us' } });
    const document = await prisma.searchDocument.findFirstOrThrow({
      where: { entityType: 'PAGE', entityId: about.id },
    });

    expect(document.bodyText.length).toBeGreaterThan(100);
    expect(document.bodyText).toContain('workshop');
    // Flattened from the sanitised html, so no markup and no config keys leak into the index.
    expect(document.bodyText).not.toContain('<');
    expect(document.bodyText).not.toContain('configJson');
    expect(document.slug).toBe('about-us');
  });

  it('indexes a help article from its sanitised html', async () => {
    await searchIndexerService.indexHelpArticles();

    const article = await prisma.helpArticle.findUniqueOrThrow({
      where: { slug: 'what-to-check-on-arrival' },
    });
    const document = await prisma.searchDocument.findFirstOrThrow({
      where: { entityType: 'HELP_ARTICLE', entityId: article.id },
    });

    expect(document.title).toBe('What to check when it arrives');
    expect(document.bodyText).toContain('delivery team');
    expect(document.bodyText).not.toContain('<');
    expect(document.subtitle).toBeTruthy();
  });

  it('excludes a draft article and a noIndex page', async () => {
    const category = await prisma.helpCategory.findFirstOrThrow({ where: { deletedAt: null } });

    const draft = await prisma.helpArticle.create({
      data: {
        helpCategoryId: category.id,
        slug: 'b1-draft-article',
        title: 'Draft',
        bodyMarkdown: 'x',
        bodyHtml: '<p>x</p>',
        status: 'DRAFT',
      },
    });

    const hidden = await prisma.page.create({
      data: {
        slug: 'b1-hidden-page',
        title: 'Hidden',
        status: 'PUBLISHED',
        publishedAt: new Date(),
        noIndex: true,
      },
    });
    // D3: live through its live revision, so the noIndex below is the live page's.
    await goLive('b1-hidden-page');

    try {
      await searchIndexerService.indexPages();
      await searchIndexerService.indexHelpArticles();

      const total = await prisma.searchDocument.count({
        where: { entityType: { in: ['PAGE', 'HELP_ARTICLE'] } },
      });

      // G1: assert the index is populated before asserting what is missing from it.
      expect(total).toBeGreaterThan(20);

      expect(
        await prisma.searchDocument.count({
          where: { entityType: 'HELP_ARTICLE', entityId: draft.id },
        }),
      ).toBe(0);

      const hiddenDoc = await prisma.searchDocument.findFirst({
        where: { entityType: 'PAGE', entityId: hidden.id },
      });

      // A noIndex page may be indexed, but never as active.
      expect(hiddenDoc?.isActive ?? false).toBe(false);
    } finally {
      await prisma.helpArticle.delete({ where: { id: draft.id } });
      await prisma.page.delete({ where: { id: hidden.id } });
      await searchIndexerService.pruneContent();
    }
  });

  it('drops content from the index once it is withdrawn', async () => {
    const category = await prisma.helpCategory.findFirstOrThrow({ where: { deletedAt: null } });

    const article = await prisma.helpArticle.create({
      data: {
        helpCategoryId: category.id,
        slug: 'b1-temporary-article',
        title: 'Temporary',
        bodyMarkdown: 'Here for a moment.',
        bodyHtml: '<p>Here for a moment.</p>',
        status: 'PUBLISHED',
        publishedAt: new Date(),
      },
    });

    await searchIndexerService.indexHelpArticles();

    expect(
      await prisma.searchDocument.count({
        where: { entityType: 'HELP_ARTICLE', entityId: article.id },
      }),
    ).toBe(1);

    await prisma.helpArticle.update({
      where: { id: article.id },
      data: { deletedAt: new Date() },
    });

    const pruned = await searchIndexerService.pruneContent();

    expect(pruned).toBeGreaterThan(0);
    expect(
      await prisma.searchDocument.count({
        where: { entityType: 'HELP_ARTICLE', entityId: article.id },
      }),
    ).toBe(0);

    await prisma.helpArticle.delete({ where: { id: article.id } });
  });

  it('reindexAll covers content as well as catalog', async () => {
    const outcome = await searchIndexerService.reindexAll('PAGE');

    // `written` counts only CHANGED documents, so a warm index legitimately writes nothing.
    expect(outcome.failed).toBe(0);
    expect(
      await prisma.searchDocument.count({ where: { entityType: 'PAGE' } }),
    ).toBeGreaterThanOrEqual(8);
  });
});

/* ------------------------------------------------ help category moves */

describe('help categories can be re-parented', () => {
  it('rewrites path and depth for the node and every descendant', async () => {
    const parentA = await helpService.createCategory({
      name: 'B1 Parent A',
      slug: 'b1-parent-a',
      position: 0,
      isActive: true,
    });

    const parentB = await helpService.createCategory({
      name: 'B1 Parent B',
      slug: 'b1-parent-b',
      position: 1,
      isActive: true,
    });

    const child = await helpService.createCategory({
      name: 'B1 Child',
      slug: 'b1-child',
      parentId: parentA.id,
      position: 0,
      isActive: true,
    });

    try {
      expect(child.path).toBe('b1-parent-a/b1-child');
      expect(child.depth).toBe(1);

      const moved = await helpService.updateCategory(child.id, {
        parentId: parentB.id,
        version: child.version,
      });

      expect(moved!.path).toBe('b1-parent-b/b1-child');
      expect(moved!.depth).toBe(1);
      expect(moved!.parentId).toBe(parentB.id);
    } finally {
      await prisma.helpCategory.deleteMany({
        where: { id: { in: [child.id, parentA.id, parentB.id] } },
      });
    }
  });

  it('refuses a move that would exceed the depth cap, and leaves the tree untouched', async () => {
    const root = await helpService.createCategory({
      name: 'B1 Deep Root',
      slug: 'b1-deep-root',
      position: 0,
      isActive: true,
    });
    const mid = await helpService.createCategory({
      name: 'B1 Deep Mid',
      slug: 'b1-deep-mid',
      parentId: root.id,
      position: 0,
      isActive: true,
    });
    const leaf = await helpService.createCategory({
      name: 'B1 Deep Leaf',
      slug: 'b1-deep-leaf',
      parentId: mid.id,
      position: 0,
      isActive: true,
    });

    const orphan = await helpService.createCategory({
      name: 'B1 Orphan',
      slug: 'b1-orphan',
      position: 9,
      isActive: true,
    });

    try {
      expect(leaf.depth).toBe(2);

      await expect(
        helpService.updateCategory(orphan.id, { parentId: leaf.id, version: orphan.version }),
      ).rejects.toThrow();

      // Nothing moved: a rejected move must not leave a half-applied tree.
      const after = await prisma.helpCategory.findUniqueOrThrow({ where: { id: orphan.id } });
      expect(after.parentId).toBeNull();
      expect(after.path).toBe('b1-orphan');
      expect(after.depth).toBe(0);
    } finally {
      await prisma.helpCategory.deleteMany({
        where: { id: { in: [leaf.id, mid.id, root.id, orphan.id] } },
      });
    }
  });

  it('refuses to make a category its own parent', async () => {
    const category = await helpService.createCategory({
      name: 'B1 Self',
      slug: 'b1-self',
      position: 0,
      isActive: true,
    });

    try {
      await expect(
        helpService.updateCategory(category.id, {
          parentId: category.id,
          version: category.version,
        }),
      ).rejects.toThrow();
    } finally {
      await prisma.helpCategory.delete({ where: { id: category.id } });
    }
  });

  it('moves through the admin route', async () => {
    const parent = await helpService.createCategory({
      name: 'B1 Route Parent',
      slug: 'b1-route-parent',
      position: 0,
      isActive: true,
    });
    const child = await helpService.createCategory({
      name: 'B1 Route Child',
      slug: 'b1-route-child',
      position: 1,
      isActive: true,
    });

    try {
      const response = await request(app)
        .patch(`${ADMIN_API}/cms/help/categories/${child.id}`)
        .set('Cookie', superAdmin.header)
        .set('X-CSRF-Token', superAdmin.csrf)
        .send({ parentId: parent.id, version: child.version });

      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect(response.body.data.path).toBe('b1-route-parent/b1-route-child');
      expect(response.body.data.depth).toBe(1);
    } finally {
      await prisma.helpCategory.deleteMany({ where: { id: { in: [child.id, parent.id] } } });
    }
  });

  /*
   * An edit, a move and a new slug are one transaction: a refusal leaves nothing of the edit
   * behind, and a new slug rewrites every path below the node, as the category tree does.
   */
  const category = (slug: string, parentId?: string) =>
    helpService.createCategory({ name: slug, slug, parentId, position: 0, isActive: true });

  const patchCategory = (id: string, body: object) =>
    request(app)
      .patch(`${ADMIN_API}/cms/help/categories/${id}`)
      .set('Cookie', superAdmin.header)
      .set('X-CSRF-Token', superAdmin.csrf)
      .send(body);

  const row = (id: string) => prisma.helpCategory.findUniqueOrThrow({ where: { id } });

  it('refuses a move it cannot make and saves none of the edit: no field, no version, no announcement', async () => {
    const root = await category('b1-cap-root');
    const mid = await category('b1-cap-mid', root.id);
    const deep = await category('b1-cap-deep', mid.id);
    const gone = await category('b1-cap-gone');
    await helpService.removeCategory(gone.id);
    const missing = 'cnosuchhelpcategory000000';

    type Node = { id: string; slug: string };
    const refusals: [
      label: string,
      parentOf: (mover: Node, child: Node) => string,
      status: number,
      code: string,
      details: (mover: Node, child: Node) => Record<string, unknown>,
    ][] = [
      [
        'past the depth cap',
        () => deep.id,
        422,
        'VALIDATION_ERROR',
        (mover) => ({ slug: mover.slug, depth: 3, maxDepth: 2, field: 'parentId' }),
      ],
      [
        'under a deleted category',
        () => gone.id,
        404,
        'NOT_FOUND',
        () => ({ parentId: gone.id, field: 'parentId' }),
      ],
      [
        'under a category never made',
        () => missing,
        404,
        'NOT_FOUND',
        () => ({ parentId: missing, field: 'parentId' }),
      ],
      [
        'under its own sub-category',
        (_mover, child) => child.id,
        409,
        'HELP_CATEGORY_CYCLE',
        (mover, child) => ({ nodeId: mover.id, parentId: child.id, field: 'parentId' }),
      ],
      [
        'under itself',
        (mover) => mover.id,
        409,
        'HELP_CATEGORY_CYCLE',
        (mover) => ({ nodeId: mover.id, field: 'parentId' }),
      ],
    ];

    // A fresh category with a sub-category per refusal, so each answer stands on its own.
    const seen: Record<string, unknown>[] = [];
    const expected: Record<string, unknown>[] = [];
    for (const [index, [label, parentOf, status, code, details]] of refusals.entries()) {
      const mover = await category(`b1-cap-mover-${index}`);
      const child = await category(`b1-cap-child-${index}`, mover.id);
      const announced = () =>
        prisma.outboxEvent.count({
          where: { aggregateType: 'HelpCategory', aggregateId: mover.id },
        });
      const before = await announced();
      // G1: its creation was announced, so a count that stays put is a real "nothing more".
      expect(before, label).toBeGreaterThan(0);

      const response = await patchCategory(mover.id, {
        name: 'Renamed by a refused move',
        parentId: parentOf(mover, child),
        version: mover.version,
      });
      const [after, childAfter] = await Promise.all([row(mover.id), row(child.id)]);

      seen.push({
        label,
        status: response.status,
        code: response.body.error?.code,
        details: response.body.error?.details,
        name: after.name,
        version: after.version,
        parentId: after.parentId,
        path: after.path,
        depth: after.depth,
        childPath: childAfter.path,
        announced: (await announced()) - before,
      });
      expected.push({
        label,
        status,
        code,
        details: details(mover, child),
        name: mover.name,
        version: mover.version,
        parentId: null,
        path: mover.slug,
        depth: 0,
        childPath: `${mover.slug}/${child.slug}`,
        announced: 0,
      });
    }

    expect(seen).toEqual(expected);
  });

  it('refuses a stale version and moves nothing', async () => {
    const from = await category('b1-stale-from');
    const to = await category('b1-stale-to');
    const child = await category('b1-stale-child', from.id);

    // Somebody else saved it after this editor opened it.
    const theirs = await patchCategory(child.id, { name: 'Theirs', version: child.version });
    expect(theirs.status, JSON.stringify(theirs.body)).toBe(200);

    const response = await patchCategory(child.id, { parentId: to.id, version: child.version });

    expect(response.status, JSON.stringify(response.body)).toBe(409);
    expect(response.body.error).toMatchObject({
      code: 'STALE_RESOURCE',
      message: 'This help category was changed by someone else — reload and try again',
      details: {
        entity: 'HelpCategory',
        id: child.id,
        yourVersion: child.version,
        currentVersion: child.version + 1,
      },
    });
    expect(await row(child.id)).toMatchObject({
      name: 'Theirs',
      version: child.version + 1,
      parentId: from.id,
      path: 'b1-stale-from/b1-stale-child',
      depth: 1,
    });
  });

  // Reached when the record goes between the service's read and its versioned write.
  it('names a help category in words when the record it would update is gone', async () => {
    const id = 'cnosuchhelpcategory000000';

    await expect(
      updateVersioned(prisma.helpCategory, 'HelpCategory', id, 0, { name: 'Gone' }),
    ).rejects.toMatchObject({
      statusCode: 404,
      code: 'NOT_FOUND',
      message: 'Help category not found',
      details: { id },
    });
  });

  it('rewrites the path of the category and of every descendant when its slug changes', async () => {
    const root = await category('b1-rename-root');
    const child = await category('b1-rename-child', root.id);
    const leaf = await category('b1-rename-leaf', child.id);

    const renamed = await patchCategory(root.id, {
      slug: 'b1-renamed-root',
      version: root.version,
    });

    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    expect(renamed.body.data).toMatchObject({
      slug: 'b1-renamed-root',
      path: 'b1-renamed-root',
      depth: 0,
    });
    expect(await row(child.id)).toMatchObject({
      path: 'b1-renamed-root/b1-rename-child',
      depth: 1,
    });
    expect(await row(leaf.id)).toMatchObject({
      path: 'b1-renamed-root/b1-rename-child/b1-rename-leaf',
      depth: 2,
    });

    // A sub-category made afterwards builds on the new path.
    const late = await category('b1-rename-late', root.id);
    expect(late.path).toBe('b1-renamed-root/b1-rename-late');

    // A sub-category's new slug rewrites its own branch, and nothing beside it.
    const middle = await patchCategory(child.id, {
      slug: 'b1-renamed-child',
      version: (await row(child.id)).version,
    });
    expect(middle.status, JSON.stringify(middle.body)).toBe(200);
    expect(middle.body.data.path).toBe('b1-renamed-root/b1-renamed-child');
    expect((await row(leaf.id)).path).toBe('b1-renamed-root/b1-renamed-child/b1-rename-leaf');
    expect((await row(late.id)).path).toBe('b1-renamed-root/b1-rename-late');
  });
});

/* ------------------------------------- the help tree under concurrent moves */

/**
 * A-278 (S3) - moves and renames of the help tree at the same time, through the service (what the
 * routes call). One side is held part-way while the other runs, and let go once the other ended or
 * waits for a lock (`raceAgainst`), so the race is decided by the code, never by a timer.
 */
describe('the help tree under concurrent moves (A-278)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const category = (slug: string, parentId?: string) =>
    helpService.createCategory({ name: slug, slug, parentId, position: 0, isActive: true });
  const row = (id: string) => prisma.helpCategory.findUniqueOrThrow({ where: { id } });

  async function settled<T>(pending: Promise<T>): Promise<{ value: T } | { code: string }> {
    try {
      return { value: await pending };
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      return { code: error.code };
    }
  }

  /** Every node's path is its parent's path and its own slug, and no node is its own ancestor. */
  async function expectConsistent(ids: string[]): Promise<void> {
    for (const id of ids) {
      const node = await row(id);
      const parent = node.parentId ? await row(node.parentId) : null;
      expect(node.path, node.slug).toBe(parent ? `${parent.path}/${node.slug}` : node.slug);
      const seen = new Set([node.id]);
      for (let up = node.parentId; up; up = (await row(up)).parentId) {
        expect(seen.has(up), `${node.slug} is its own ancestor`).toBe(false);
        seen.add(up);
      }
    }
  }

  it('refuses the second of two opposite moves: A under B beside B under A leaves no cycle', async () => {
    const a = await category('a278-opposite-a');
    const b = await category('a278-opposite-b');
    const held = hold();
    const announce = catalogOutbox.content.bind(catalogOutbox);
    vi.spyOn(catalogOutbox, 'content').mockImplementation(async (tx, aggregate, reason) => {
      if (aggregate.id === a.id) {
        held.reach();
        await held.released;
      }
      return announce(tx, aggregate, reason);
    });
    await catalogEvents.settled();

    const first = settled(helpService.updateCategory(a.id, { parentId: b.id, version: a.version }));
    await held.reached;
    const second = settled(
      helpService.updateCategory(b.id, { parentId: a.id, version: b.version }),
    );
    await raceAgainst(held, [second]);

    expect(await first).toMatchObject({ value: { parentId: b.id } });
    expect(await second).toEqual({ code: 'HELP_CATEGORY_CYCLE' });
    expect((await row(b.id)).parentId).toBeNull();
    await expectConsistent([a.id, b.id]);
  });

  it("writes a sub-category renamed beside its parent's move under both the new place and the new slug", async () => {
    const parent = await category('a278-moving-parent');
    const child = await category('a278-renamed-child', parent.id);
    const target = await category('a278-target');
    const held = hold();
    let holding = true;
    type UpdateCategory = typeof helpRepository.updateCategory;
    const write: UpdateCategory = helpRepository.updateCategory.bind(helpRepository);
    // The move holds once it has read the sub-category, before it writes its new path. Typed by
    // Prisma's client, so stood in for as idempotency.test.ts does.
    vi.spyOn(helpRepository, 'updateCategory').mockImplementation((async (
      ...args: Parameters<UpdateCategory>
    ) => {
      const [id, data] = args;
      if (id === child.id && 'path' in data && holding) {
        holding = false;
        held.reach();
        await held.released;
      }
      return write(...args);
    }) as unknown as UpdateCategory);
    await catalogEvents.settled();

    const moving = settled(
      helpService.updateCategory(parent.id, { parentId: target.id, version: parent.version }),
    );
    await held.reached;
    const renaming = settled(
      helpService.updateCategory(child.id, {
        slug: 'a278-renamed-child-v2',
        version: child.version,
      }),
    );
    await raceAgainst(held, [renaming]);

    expect(await moving).toMatchObject({ value: { parentId: target.id } });
    expect(await renaming).toMatchObject({ value: { slug: 'a278-renamed-child-v2' } });
    expect(await row(child.id)).toMatchObject({
      path: 'a278-target/a278-moving-parent/a278-renamed-child-v2',
      depth: 2,
    });
    await expectConsistent([target.id, parent.id, child.id]);
  });
});

/* -------------------------------- a help category deleted while it is filled */

/**
 * S3 - deleting a help category and putting a sub-category or an article in it, at the same time,
 * through the service (what the routes call). One side is held part-way (a spy on the write it is
 * about to make) while the other runs; the held one is let go only once the other has ended, or
 * MySQL shows it waiting for a row lock, so the race is decided by the code, never by a timer.
 * Whichever lands first, nothing ends up in a deleted category.
 */
describe('a help category deleted while something is put in it (S3)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const category = (slug: string, parentId?: string) =>
    helpService.createCategory({ name: slug, slug, parentId, position: 0, isActive: true });

  interface Refusal {
    status: number;
    code: string;
    message: string;
    details: unknown;
  }
  type Settled<T> = { value: T } | { refused: Refusal };

  /** What a service call ended with: its value, or its refusal as the API answers it. */
  async function settled<T>(pending: Promise<T>): Promise<Settled<T>> {
    try {
      return { value: await pending };
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      const { statusCode: status, code, message, details } = error;
      return { refused: { status, code, message, details } };
    }
  }

  function valueOf<T>(result: Settled<T>): T {
    if ('refused' in result) throw new Error(`refused: ${JSON.stringify(result.refused)}`);
    return result.value;
  }

  /** A write held part-way: `reached` once it got there, and it waits until `release()`. */
  function hold() {
    let reach!: () => void;
    const reached = new Promise<void>((resolve) => (reach = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    return { reach, reached, release, released };
  }

  /** Holds the delete of help category `id` after its checks, before it deletes it. */
  function holdDeleteOf(id: string) {
    const held = hold();
    type SoftDelete = typeof helpRepository.softDeleteCategory;
    const softDelete: SoftDelete = helpRepository.softDeleteCategory.bind(helpRepository);
    // Typed by Prisma's client, so stood in for as idempotency.test.ts does.
    vi.spyOn(helpRepository, 'softDeleteCategory').mockImplementation((async (
      ...args: Parameters<SoftDelete>
    ) => {
      if (args[0] === id) {
        held.reach();
        await held.released;
      }
      return softDelete(...args);
    }) as unknown as SoftDelete);
    return held;
  }

  /**
   * Row-lock waits on this file's database right now. Read live from performance_schema:
   * information_schema.INNODB_TRX is a cache that refreshes only after 100 ms without a reader,
   * so polling it reads the same stale rows for ever.
   */
  async function lockWaits(): Promise<number> {
    const rows = await prisma.$queryRaw<{ n: bigint }[]>`
      SELECT COUNT(*) AS n FROM performance_schema.data_lock_waits w
      JOIN performance_schema.data_locks l ON l.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID
      WHERE l.OBJECT_SCHEMA = DATABASE()`;
    return Number(rows[0]?.n ?? 0);
  }

  /**
   * Lets the held write go once every racing call has ended or waits for a lock it holds - and
   * always, even when that is not seen in time, so a held transaction never outlives the test.
   */
  async function raceAgainst(held: { release(): void }, racing: Promise<unknown>[]) {
    let ended = 0;
    for (const pending of racing) {
      void pending.then(
        () => (ended += 1),
        () => (ended += 1),
      );
    }
    try {
      for (const stop = Date.now() + 3_000; ended + (await lockWaits()) < racing.length;) {
        if (Date.now() > stop)
          throw new Error('the racing calls neither ended nor waited for a lock');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    } finally {
      held.release();
    }
  }

  /** Live sub-categories and articles left under a category that is deleted. */
  async function orphansUnder(id: string): Promise<number> {
    const deleted = await prisma.helpCategory.count({ where: { id, deletedAt: { not: null } } });
    if (deleted === 0) return 0;
    const [categories, articles] = await Promise.all([
      prisma.helpCategory.count({ where: { parentId: id, deletedAt: null } }),
      prisma.helpArticle.count({ where: { helpCategoryId: id, deletedAt: null } }),
    ]);
    return categories + articles;
  }

  it('refuses a sub-category and an article put in a category being deleted, after it is gone', async () => {
    const doomed = await category('b1-race-doomed');
    const held = holdDeleteOf(doomed.id);

    // The delete has found the category empty, and is held before it deletes it.
    const deleting = settled(helpService.removeCategory(doomed.id));
    await held.reached;
    const subCategory = settled(category('b1-race-late-sub', doomed.id));
    const article = settled(
      helpService.createArticle({
        helpCategoryId: doomed.id,
        slug: 'b1-race-late-article',
        title: 'Late article',
        bodyMarkdown: 'Put in a category that was being deleted.',
        status: 'DRAFT',
        position: 0,
      }),
    );
    await raceAgainst(held, [subCategory, article]);

    expect(await deleting).toEqual({ value: undefined });
    expect(await subCategory).toEqual({
      refused: {
        status: 404,
        code: 'NOT_FOUND',
        message: 'Parent help category not found',
        details: { parentId: doomed.id, field: 'parentId' },
      },
    });
    expect(await article).toEqual({
      refused: {
        status: 404,
        code: 'NOT_FOUND',
        message: 'Help category not found',
        details: { id: doomed.id, field: 'helpCategoryId' },
      },
    });
    expect(await orphansUnder(doomed.id)).toBe(0);
  });

  it('refuses to delete a category a sub-category is being put in, and names it', async () => {
    const parent = await category('b1-race-parent');
    const held = hold();
    type Create = typeof helpRepository.createCategory;
    const create: Create = helpRepository.createCategory.bind(helpRepository);
    vi.spyOn(helpRepository, 'createCategory').mockImplementation((async (
      ...args: Parameters<Create>
    ) => {
      if (args[0].parentId === parent.id) {
        held.reach();
        await held.released;
      }
      return create(...args);
    }) as unknown as Create);

    // The sub-category's parent was found, and its write is held.
    const creating = settled(
      helpService.createCategory({
        name: 'Weekend deliveries',
        slug: 'b1-race-weekends',
        parentId: parent.id,
        position: 0,
        isActive: true,
      }),
    );
    await held.reached;
    const deleting = settled(helpService.removeCategory(parent.id));
    await raceAgainst(held, [deleting]);

    const created = valueOf(await creating);
    expect(created.parentId).toBe(parent.id);
    expect(await deleting).toEqual({
      refused: {
        status: 409,
        code: 'HELP_CATEGORY_HAS_CHILDREN',
        message: 'Move or delete the sub-category “Weekend deliveries” first',
        details: { children: 1, conflictsWith: { id: created.id, name: 'Weekend deliveries' } },
      },
    });
    expect(await prisma.helpCategory.count({ where: { id: parent.id, deletedAt: null } })).toBe(1);
    expect(await orphansUnder(parent.id)).toBe(0);
  });

  it('refuses to delete a category an article is being put in, and names it', async () => {
    const shelf = await category('b1-race-shelf');
    const held = hold();
    type Create = typeof helpRepository.createArticle;
    const create: Create = helpRepository.createArticle.bind(helpRepository);
    vi.spyOn(helpRepository, 'createArticle').mockImplementation((async (
      ...args: Parameters<Create>
    ) => {
      if (args[0].helpCategoryId === shelf.id) {
        held.reach();
        await held.released;
      }
      return create(...args);
    }) as unknown as Create);

    const creating = settled(
      helpService.createArticle({
        helpCategoryId: shelf.id,
        slug: 'b1-race-oiling',
        title: 'Oiling, step by step',
        bodyMarkdown: 'Twice a year, with teak oil.',
        status: 'DRAFT',
        position: 0,
      }),
    );
    await held.reached;
    const deleting = settled(helpService.removeCategory(shelf.id));
    await raceAgainst(held, [deleting]);

    const created = valueOf(await creating);
    expect(created.helpCategoryId).toBe(shelf.id);
    expect(await deleting).toEqual({
      refused: {
        status: 409,
        code: 'HELP_CATEGORY_HAS_ARTICLES',
        message: 'Move or delete the article “Oiling, step by step” first',
        details: { articles: 1, conflictsWith: { id: created.id, name: 'Oiling, step by step' } },
      },
    });
    expect(await prisma.helpCategory.count({ where: { id: shelf.id, deletedAt: null } })).toBe(1);
    expect(await orphansUnder(shelf.id)).toBe(0);
  });

  /** An admin request, as the help-centre screen sends it. */
  const adminRequest = (method: 'post' | 'patch', path: string, body: object) =>
    request(app)
      [method](`${ADMIN_API}${path}`)
      .set('Cookie', superAdmin.header)
      .set('X-CSRF-Token', superAdmin.csrf)
      .send(body);

  /** A published article in a fresh category of its own. */
  async function articleIn(slug: string) {
    const home = await category(`${slug}-home`);
    return helpService.createArticle({
      helpCategoryId: home.id,
      slug,
      title: `Article ${slug}`,
      bodyMarkdown: 'Moved around.',
      status: 'PUBLISHED',
      position: 0,
    });
  }

  it('moves an article into a live category, and refuses a deleted one or one never made, on helpCategoryId', async () => {
    const moving = await articleIn('b1-move-article');
    const gone = await category('b1-move-gone');
    await helpService.removeCategory(gone.id);

    for (const target of [gone.id, 'cnosuchhelpcategory000000']) {
      const moved = await adminRequest('patch', `/cms/help/articles/${moving.id}`, {
        helpCategoryId: target,
        title: 'Retitled by a refused move',
        version: moving.version,
      });

      expect(moved.status, `${target}: ${JSON.stringify(moved.body)}`).toBe(404);
      expect(moved.body.error).toMatchObject({
        code: 'NOT_FOUND',
        message: 'Help category not found',
        details: { id: target, field: 'helpCategoryId' },
      });
      // Nothing of the edit was saved.
      expect(
        await prisma.helpArticle.findUniqueOrThrow({ where: { id: moving.id } }),
      ).toMatchObject({
        helpCategoryId: moving.helpCategoryId,
        title: 'Article b1-move-article',
        version: moving.version,
      });
    }
    expect(await orphansUnder(gone.id)).toBe(0);

    // A live category takes it, with the rest of the edit.
    const shelf = await category('b1-move-shelf');
    const moved = await adminRequest('patch', `/cms/help/articles/${moving.id}`, {
      helpCategoryId: shelf.id,
      title: 'Moved to its shelf',
      version: moving.version,
    });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(moved.body.data).toMatchObject({
      helpCategoryId: shelf.id,
      title: 'Moved to its shelf',
      version: moving.version + 1,
    });
    expect(shelf.id).not.toBe(moving.helpCategoryId);
  });

  it('refuses to move a category or an article into a category being deleted', async () => {
    const doomed = await category('b1-race-move-doomed');
    const mover = await category('b1-race-mover');
    const moving = await articleIn('b1-race-moving-article');
    const held = holdDeleteOf(doomed.id);

    const deleting = settled(helpService.removeCategory(doomed.id));
    await held.reached;
    const movingCategory = settled(
      helpService.updateCategory(mover.id, { parentId: doomed.id, version: mover.version }),
    );
    const movingArticle = settled(
      helpService.updateArticle(moving.id, { helpCategoryId: doomed.id, version: moving.version }),
    );
    await raceAgainst(held, [movingCategory, movingArticle]);

    expect(await deleting).toEqual({ value: undefined });
    expect(await movingCategory).toEqual({
      refused: {
        status: 404,
        code: 'NOT_FOUND',
        message: 'Parent help category not found',
        details: { parentId: doomed.id, field: 'parentId' },
      },
    });
    expect(await movingArticle).toEqual({
      refused: {
        status: 404,
        code: 'NOT_FOUND',
        message: 'Help category not found',
        details: { id: doomed.id, field: 'helpCategoryId' },
      },
    });
    expect(await orphansUnder(doomed.id)).toBe(0);
    // Both stayed where they were, their versions unspent.
    expect(await prisma.helpCategory.findUniqueOrThrow({ where: { id: mover.id } })).toMatchObject({
      parentId: null,
      version: mover.version,
    });
    expect(await prisma.helpArticle.findUniqueOrThrow({ where: { id: moving.id } })).toMatchObject({
      helpCategoryId: moving.helpCategoryId,
      version: moving.version,
    });
  });
});
