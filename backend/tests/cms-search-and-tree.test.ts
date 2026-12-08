import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { passwordService } from '../src/modules/auth/password.service';
import { helpService } from '../src/modules/cms/faq.service';
import { searchIndexerService } from '../src/modules/storefront/searchIndexer.service';
import { updateVersioned } from '../src/repositories/versioned';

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
      ['under a deleted category', () => gone.id, 404, 'NOT_FOUND', () => ({ parentId: gone.id })],
      [
        'under a category never made',
        () => missing,
        404,
        'NOT_FOUND',
        () => ({ parentId: missing }),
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
