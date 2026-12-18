import { randomBytes } from 'node:crypto';

import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { cache } from '../src/container';
import { outbox } from '../src/events/outbox';
import { passwordService } from '../src/modules/auth/password.service';
import { STOREFRONT_CACHE_PREFIXES } from '../src/modules/catalog-admin/catalogCache.service';
import { faqService } from '../src/modules/cms/faq.service';
import { faqRepository } from '../src/repositories/faq.repository';
import { AppError } from '../src/utils/AppError';

import { hold, raceAgainst } from './helpers/heldRace';

/**
 * Prompt 10A - FAQs and the help centre as staff edit them and shoppers read them, over HTTP:
 * FAQ categories and FAQs (edits checked against their version, deletes, reordering, targeting a
 * catalog category), help categories (the nesting cap, moves that carry their branch, deletes
 * refused while sub-categories hang off them) and help articles (edits that re-render the body
 * and keep the first publish date, a taken slug, related articles, deletes and reordering).
 */

const app = createApp();
const API = '/api/v1';
const PASSWORD = 'Rosewood-Teak-2026';
const TAG = randomBytes(3).toString('hex');

let token = '';

const admin = {
  get: (path: string) =>
    request(app).get(`${API}/admin${path}`).set('Authorization', `Bearer ${token}`),
  post: (path: string, body: object = {}) =>
    request(app).post(`${API}/admin${path}`).set('Authorization', `Bearer ${token}`).send(body),
  patch: (path: string, body: object) =>
    request(app).patch(`${API}/admin${path}`).set('Authorization', `Bearer ${token}`).send(body),
  delete: (path: string) =>
    request(app).delete(`${API}/admin${path}`).set('Authorization', `Bearer ${token}`),
};

const shop = {
  get: (path: string) => request(app).get(`${API}${path}`),
  post: (path: string, body: object) => request(app).post(`${API}${path}`).send(body),
};

/** The `data` of a success with this status (a JSON body, so untyped). */
function data(response: request.Response, status = 200) {
  expect(response.status, JSON.stringify(response.body).slice(0, 600)).toBe(status);
  return response.body.data;
}

/** The `details` of a refusal with this status and code. */
function refused(response: request.Response, status: number, code: string): unknown {
  expect(response.status, JSON.stringify(response.body).slice(0, 600)).toBe(status);
  expect(response.body.error.code).toBe(code);
  return response.body.error.details;
}

const ids = (rows: { id: string }[]): string[] => rows.map((row) => row.id);

interface TreeNode {
  id: string;
  children: TreeNode[];
}

const treeIds = (nodes: TreeNode[]): string[] =>
  nodes.flatMap((node) => [node.id, ...treeIds(node.children)]);

beforeAll(async () => {
  const email = `faq.cov.${TAG}@clearwood.local`;
  const role = await prisma.role.findUniqueOrThrow({ where: { code: 'CONTENT_MANAGER' } });
  await prisma.adminUser.create({
    data: {
      email,
      name: 'FAQ coverage',
      passwordHash: await passwordService.hash(PASSWORD),
      status: 'ACTIVE',
      roles: { create: { roleId: role.id } },
    },
  });
  const login = await request(app)
    .post(`${API}/admin/auth/login`)
    .send({ email, password: PASSWORD });
  token = data(login).tokens.accessToken as string;
  expect(token.length).toBeGreaterThan(20);
});

/* -------------------------------------------------------------------- FAQ */

describe('FAQ categories', () => {
  it('creates, edits and deletes a category, which leaves the public list once hidden', async () => {
    const slug = `cov-assembly-${TAG}`;
    const created = data(
      await admin.post('/cms/faq-categories', {
        name: 'Assembly',
        slug,
        description: 'Putting it together',
      }),
      201,
    );
    expect(created).toMatchObject({
      slug,
      name: 'Assembly',
      description: 'Putting it together',
      iconMediaId: null,
      isActive: true,
      version: 0,
    });
    const shown = async () => ids(data(await shop.get('/content/faq-categories')));
    const listed = async () => ids(data(await admin.get('/cms/faq-categories')));
    expect(await shown()).toContain(created.id);

    const hidden = data(
      await admin.patch(`/cms/faq-categories/${created.id}`, {
        name: 'Assembly and fitting',
        isActive: false,
        version: created.version,
      }),
    );
    expect(hidden).toMatchObject({
      id: created.id,
      name: 'Assembly and fitting',
      isActive: false,
      version: created.version + 1,
    });
    // Hidden from shoppers; staff still see it.
    expect(await shown()).not.toContain(created.id);
    expect(await listed()).toContain(created.id);

    // An edit made from the version before is refused, naming both versions, and in words.
    const stale = await admin.patch(`/cms/faq-categories/${created.id}`, {
      name: 'Stale',
      version: created.version,
    });
    expect(refused(stale, 409, 'STALE_RESOURCE')).toMatchObject({
      entity: 'FaqCategory',
      id: created.id,
      yourVersion: 0,
      currentVersion: 1,
    });
    expect(stale.body.error.message).toBe(
      'This FAQ category was changed by someone else — reload and try again',
    );

    expect(data(await admin.delete(`/cms/faq-categories/${created.id}`))).toBeNull();
    expect(await listed()).not.toContain(created.id);
    expect(
      refused(await admin.delete(`/cms/faq-categories/${created.id}`), 404, 'NOT_FOUND'),
    ).toEqual({ id: created.id });
    expect(
      refused(
        await admin.patch(`/cms/faq-categories/${created.id}`, { name: 'Again', version: 1 }),
        404,
        'NOT_FOUND',
      ),
    ).toEqual({ id: created.id });
  });

  const ask = async (question: string, body: Record<string, unknown> = {}) =>
    data(
      await admin.post('/cms/faqs', { question: `${question} ${TAG}`, answer: 'Yes.', ...body }),
      201,
    );

  it('refuses to delete a category that holds FAQs, naming the first, and deletes it once they are gone (A-279)', async () => {
    const group = data(
      await admin.post('/cms/faq-categories', { name: 'Finishes', slug: `cov-finishes-${TAG}` }),
      201,
    );
    const matte = await ask('Is the matte finish washable?', { faqCategoryId: group.id });
    const listed = async () => ids(data(await admin.get('/cms/faq-categories')));

    // Refused, naming the FAQ in the way (S5).
    const blocked = await admin.delete(`/cms/faq-categories/${group.id}`);
    expect(refused(blocked, 409, 'FAQ_CATEGORY_HAS_FAQS')).toEqual({
      faqs: 1,
      conflictsWith: { id: matte.id, name: matte.question },
    });
    expect(blocked.body.error.message).toBe(`Move or delete the FAQ “${matte.question}” first`);

    // A hidden FAQ is still in it (staff see it); with two, the first as staff order them is
    // named and the rest are counted.
    const gloss = await ask('Is the gloss finish washable?', {
      faqCategoryId: group.id,
      position: 5,
      isActive: false,
    });
    const both = await admin.delete(`/cms/faq-categories/${group.id}`);
    expect(refused(both, 409, 'FAQ_CATEGORY_HAS_FAQS')).toEqual({
      faqs: 2,
      conflictsWith: { id: matte.id, name: matte.question },
    });
    expect(both.body.error.message).toBe(
      `Move or delete its 2 FAQs first, starting with “${matte.question}”`,
    );
    expect(await listed()).toContain(group.id);

    // One moved out of it, the other deleted: then the category goes.
    expect(
      data(
        await admin.patch(`/cms/faqs/${matte.id}`, { faqCategoryId: null, version: matte.version }),
      ),
    ).toMatchObject({ faqCategoryId: null, version: matte.version + 1 });
    expect(data(await admin.delete(`/cms/faqs/${gloss.id}`))).toBeNull();
    expect(data(await admin.delete(`/cms/faq-categories/${group.id}`))).toBeNull();
    expect(await listed()).not.toContain(group.id);
  });

  it('refuses a FAQ created in or moved to a deleted category, or one never made, on faqCategoryId (A-279)', async () => {
    const gone = data(
      await admin.post('/cms/faq-categories', { name: 'Gone', slug: `cov-gone-faqs-${TAG}` }),
      201,
    );
    expect(data(await admin.delete(`/cms/faq-categories/${gone.id}`))).toBeNull();
    const staying = await ask('Where does this one live?');
    expect(staying.faqCategoryId).toBeNull();

    for (const target of [gone.id, 'cnosuchfaqcategory0000000']) {
      const question = `Lost in ${target}? ${TAG}`;
      const created = await admin.post('/cms/faqs', {
        faqCategoryId: target,
        question,
        answer: 'Nowhere.',
      });
      expect(refused(created, 404, 'NOT_FOUND')).toEqual({ id: target, field: 'faqCategoryId' });
      expect(created.body.error.message).toBe('FAQ category not found');
      expect(await prisma.faq.count({ where: { question } })).toBe(0);

      const moved = await admin.patch(`/cms/faqs/${staying.id}`, {
        faqCategoryId: target,
        question: `Retitled by a refused move? ${TAG}`,
        version: staying.version,
      });
      expect(refused(moved, 404, 'NOT_FOUND')).toEqual({ id: target, field: 'faqCategoryId' });
      // Nothing of the edit was saved.
      expect(await prisma.faq.findUniqueOrThrow({ where: { id: staying.id } })).toMatchObject({
        faqCategoryId: null,
        question: staying.question,
        version: staying.version,
      });
    }
    expect(await prisma.faq.count({ where: { faqCategoryId: gone.id, deletedAt: null } })).toBe(0);

    // A live category takes it, with the rest of the edit.
    const shelf = data(
      await admin.post('/cms/faq-categories', { name: 'Shelf', slug: `cov-shelf-faqs-${TAG}` }),
      201,
    );
    expect(
      data(
        await admin.patch(`/cms/faqs/${staying.id}`, {
          faqCategoryId: shelf.id,
          question: `Moved to its shelf? ${TAG}`,
          version: staying.version,
        }),
      ),
    ).toMatchObject({
      faqCategoryId: shelf.id,
      question: `Moved to its shelf? ${TAG}`,
      version: staying.version + 1,
    });
  });
});

describe('a FAQ category deleted while a FAQ is put in it (A-279, S3)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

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

  const group = (slug: string) =>
    faqService.createCategory({ name: slug, slug: `${slug}-${TAG}`, position: 0, isActive: true });

  const faq = (question: string, faqCategoryId: string | null = null) =>
    faqService.create({
      faqCategoryId,
      question,
      answer: 'Twice a year.',
      visibility: 'GLOBAL',
      position: 0,
      isActive: true,
    });

  /** Live FAQs left in a FAQ category that is deleted. */
  async function orphansIn(id: string): Promise<number> {
    const deleted = await prisma.faqCategory.count({ where: { id, deletedAt: { not: null } } });
    if (deleted === 0) return 0;
    return prisma.faq.count({ where: { faqCategoryId: id, deletedAt: null } });
  }

  it('refuses a FAQ created in or moved to a category being deleted, after it is gone', async () => {
    const doomed = await group('cov-race-doomed');
    const moving = await faq(`Moving in late? ${TAG}`);

    // The delete has found the category empty, and is held before it deletes it.
    const held = hold();
    type SoftDelete = typeof faqRepository.softDeleteCategory;
    const softDelete: SoftDelete = faqRepository.softDeleteCategory.bind(faqRepository);
    vi.spyOn(faqRepository, 'softDeleteCategory').mockImplementation((async (
      ...args: Parameters<SoftDelete>
    ) => {
      if (args[0] === doomed.id) {
        held.reach();
        await held.released;
      }
      return softDelete(...args);
    }) as unknown as SoftDelete);

    const deleting = settled(faqService.removeCategory(doomed.id));
    await held.reached;
    const creating = settled(faq(`Put in late? ${TAG}`, doomed.id));
    const movingIn = settled(
      faqService.update(moving.id, { faqCategoryId: doomed.id, version: moving.version }),
    );
    await raceAgainst(held, [creating, movingIn]);

    expect(await deleting).toEqual({ value: undefined });
    const gone = {
      refused: {
        status: 404,
        code: 'NOT_FOUND',
        message: 'FAQ category not found',
        details: { id: doomed.id, field: 'faqCategoryId' },
      },
    };
    expect(await creating).toEqual(gone);
    expect(await movingIn).toEqual(gone);
    expect(await orphansIn(doomed.id)).toBe(0);
    expect(await prisma.faq.findUniqueOrThrow({ where: { id: moving.id } })).toMatchObject({
      faqCategoryId: null,
      version: moving.version,
    });
  });

  it('refuses to delete a category a FAQ is being put in, and names it', async () => {
    const shelf = await group('cov-race-shelf');
    const question = `Oiled before delivery? ${TAG}`;

    // The FAQ's category was found, and its write is held.
    const held = hold();
    type Create = typeof faqRepository.create;
    const create: Create = faqRepository.create.bind(faqRepository);
    vi.spyOn(faqRepository, 'create').mockImplementation((async (...args: Parameters<Create>) => {
      if (args[0].faqCategoryId === shelf.id) {
        held.reach();
        await held.released;
      }
      return create(...args);
    }) as unknown as Create);

    const creating = settled(faq(question, shelf.id));
    await held.reached;
    const deleting = settled(faqService.removeCategory(shelf.id));
    await raceAgainst(held, [deleting]);

    const created = await creating;
    if (!('value' in created)) throw new Error(`refused: ${JSON.stringify(created.refused)}`);
    expect(created.value.faqCategoryId).toBe(shelf.id);
    expect(await deleting).toEqual({
      refused: {
        status: 409,
        code: 'FAQ_CATEGORY_HAS_FAQS',
        message: `Move or delete the FAQ “${question}” first`,
        details: { faqs: 1, conflictsWith: { id: created.value.id, name: question } },
      },
    });
    expect(await prisma.faqCategory.count({ where: { id: shelf.id, deletedAt: null } })).toBe(1);
    expect(await orphansIn(shelf.id)).toBe(0);
  });
});

describe('FAQs, as staff edit them', () => {
  it('edits a FAQ: the answer is kept as text, targets are replaced or cleared, the version is checked', async () => {
    const [product, category] = await Promise.all([
      prisma.product.findFirstOrThrow({
        where: { status: 'ACTIVE', deletedAt: null },
        select: { id: true },
      }),
      prisma.category.findFirstOrThrow({
        where: { isActive: true, deletedAt: null },
        select: { id: true, slug: true },
      }),
    ]);
    const created = data(
      await admin.post('/cms/faqs', {
        question: `Can I oil it myself? ${TAG}`,
        answer: 'Yes.',
        visibility: 'CARE',
        targetProductIds: [product.id],
      }),
      201,
    );
    expect(JSON.parse(created.targetProductIdsJson as string)).toEqual([product.id]);

    const edited = data(
      await admin.patch(`/cms/faqs/${created.id}`, {
        answer: '<p>Yes, with <strong>teak oil</strong>, twice a year.</p>',
        targetProductIds: null,
        targetCategoryIds: [category.id],
        version: created.version,
      }),
    );
    expect(edited).toMatchObject({
      id: created.id,
      question: created.question,
      answer: 'Yes, with teak oil, twice a year.',
      targetProductIdsJson: null,
      targetCategoryIdsJson: JSON.stringify([category.id]),
      version: created.version + 1,
    });

    // Shoppers find it on its category now.
    const here = `/content/faqs?categorySlug=${category.slug}&limit=100`;
    expect(ids(data(await shop.get(here)))).toContain(created.id);

    // An edit that leaves the answer and the targets out keeps them.
    const hidden = data(
      await admin.patch(`/cms/faqs/${created.id}`, {
        isActive: false,
        position: 7,
        version: edited.version,
      }),
    );
    expect(hidden).toMatchObject({
      answer: edited.answer,
      targetProductIdsJson: null,
      targetCategoryIdsJson: edited.targetCategoryIdsJson,
      isActive: false,
      position: 7,
    });
    expect(ids(data(await shop.get(here)))).not.toContain(created.id);
    expect(ids(data(await admin.get('/cms/faqs?visibility=CARE')))).toContain(created.id);

    const stale = await admin.patch(`/cms/faqs/${created.id}`, {
      question: 'Stale?',
      version: created.version,
    });
    expect(refused(stale, 409, 'STALE_RESOURCE')).toMatchObject({
      entity: 'Faq',
      yourVersion: created.version,
      currentVersion: created.version + 2,
    });
    expect(stale.body.error.message).toBe(
      'This FAQ was changed by someone else — reload and try again',
    );
  });

  it('deletes a FAQ: gone for staff and shoppers, and a vote for it is a 404', async () => {
    const created = data(
      await admin.post('/cms/faqs', {
        question: `Is delivery free within the city? ${TAG}`,
        answer: 'Within city limits, yes.',
        visibility: 'SHIPPING',
      }),
      201,
    );
    const shown = async () =>
      ids(data(await shop.get('/content/faqs?visibility=SHIPPING&limit=100')));
    expect(await shown()).toContain(created.id);

    expect(data(await admin.delete(`/cms/faqs/${created.id}`))).toBeNull();

    expect(await shown()).not.toContain(created.id);
    expect(ids(data(await admin.get('/cms/faqs')))).not.toContain(created.id);
    expect(
      refused(
        await shop.post(`/content/faqs/${created.id}/helpful`, { helpful: true }),
        404,
        'NOT_FOUND',
      ),
    ).toEqual({ id: created.id });
    expect(refused(await admin.delete(`/cms/faqs/${created.id}`), 404, 'NOT_FOUND')).toEqual({
      id: created.id,
    });
    expect(
      refused(
        await admin.patch(`/cms/faqs/${created.id}`, { question: 'Back?', version: 0 }),
        404,
        'NOT_FOUND',
      ),
    ).toEqual({ id: created.id });
    // The row is kept, marked deleted, and the refused vote counted nothing.
    expect(await prisma.faq.findUniqueOrThrow({ where: { id: created.id } })).toMatchObject({
      helpfulYes: 0,
      deletedAt: expect.any(Date),
    });
  });

  it('reorders FAQs, and staff and shoppers both read the new order', async () => {
    const group = data(
      await admin.post('/cms/faq-categories', { name: 'Reorder', slug: `cov-reorder-${TAG}` }),
      201,
    );
    const make = async (question: string, position: number): Promise<string> =>
      data(
        await admin.post('/cms/faqs', {
          faqCategoryId: group.id,
          question: `${question} ${TAG}`,
          answer: 'An answer.',
          visibility: 'WARRANTY',
          position,
        }),
        201,
      ).id as string;
    const first = await make('First?', 0);
    const second = await make('Second?', 1);
    const third = await make('Third?', 2);
    const mine = [first, second, third];

    const inGroup = async () => ids(data(await admin.get(`/cms/faqs?categoryId=${group.id}`)));
    expect(await inGroup()).toEqual([first, second, third]);

    expect(
      data(
        await admin.post('/cms/faqs/reorder', {
          order: [
            { id: third, position: 0 },
            { id: first, position: 1 },
            { id: second, position: 2 },
          ],
        }),
      ),
    ).toBeNull();

    expect(await inGroup()).toEqual([third, first, second]);
    const shown = ids(data(await shop.get('/content/faqs?visibility=WARRANTY&limit=100')));
    expect(shown.filter((id) => mine.includes(id))).toEqual([third, first, second]);
  });
});

describe('FAQs, as shoppers read them', () => {
  it('narrows to a catalog category by its slug: untargeted FAQs stay, other targets do not', async () => {
    const [here, there] = await prisma.category.findMany({
      where: { isActive: true, deletedAt: null },
      select: { id: true, slug: true },
      orderBy: { slug: 'asc' },
      take: 2,
    });
    expect(there).toBeDefined();
    const ask = async (question: string, targetCategoryIds?: string[]) =>
      data(
        await admin.post('/cms/faqs', {
          question: `${question} ${TAG}`,
          answer: 'Yes.',
          ...(targetCategoryIds ? { targetCategoryIds } : {}),
        }),
        201,
      ).id as string;
    const mine = await ask('Is this about here?', [here!.id]);
    const theirs = await ask('Is this about there?', [there!.id]);
    const everywhere = await ask('Is this about anywhere?');

    const listed = ids(data(await shop.get(`/content/faqs?categorySlug=${here!.slug}&limit=100`)));
    expect(listed).toContain(mine);
    expect(listed).toContain(everywhere);
    expect(listed).not.toContain(theirs);

    // A slug no category has leaves the FAQs that apply everywhere.
    const nowhere = ids(
      data(await shop.get(`/content/faqs?categorySlug=no-such-category-${TAG}&limit=100`)),
    );
    expect(nowhere).toContain(everywhere);
    expect(nowhere).not.toContain(mine);
    expect(nowhere).not.toContain(theirs);

    // The limit caps the answer.
    expect(data(await shop.get(`/content/faqs?categorySlug=${here!.slug}&limit=2`))).toHaveLength(
      2,
    );
  });
});

/* ------------------------------------------------------------ help centre */

describe('help categories', () => {
  const create = async (name: string, slug: string, parentId?: string) =>
    data(
      await admin.post('/cms/help/categories', {
        name,
        slug: `${slug}-${TAG}`,
        ...(parentId ? { parentId } : {}),
      }),
      201,
    );

  it('refuses a sub-category under a missing parent, or below the third level, on its parentId', async () => {
    const missing = 'cnosuchhelpcategory000000';
    expect(
      refused(
        await admin.post('/cms/help/categories', {
          name: 'Orphan',
          slug: `cov-orphan-${TAG}`,
          parentId: missing,
        }),
        404,
        'NOT_FOUND',
      ),
    ).toEqual({ parentId: missing, field: 'parentId' });

    const root = await create('Care', 'cov-care');
    const child = await create('Wood', 'cov-wood', root.id);
    const grandchild = await create('Teak', 'cov-teak', child.id);
    expect([root.depth, child.depth, grandchild.depth]).toEqual([0, 1, 2]);
    expect(grandchild.path).toBe(`cov-care-${TAG}/cov-wood-${TAG}/cov-teak-${TAG}`);

    const tooDeep = await admin.post('/cms/help/categories', {
      name: 'Oil',
      slug: `cov-oil-${TAG}`,
      parentId: grandchild.id,
    });
    expect(refused(tooDeep, 422, 'VALIDATION_ERROR')).toEqual({
      depth: 3,
      max: 2,
      field: 'parentId',
    });
    expect(tooDeep.body.error.message).toBe('Help categories may nest 3 levels deep');
    expect(
      await prisma.helpCategory.count({
        where: { slug: { in: [`cov-orphan-${TAG}`, `cov-oil-${TAG}`] } },
      }),
    ).toBe(0);
  });

  it('refuses to delete a category with sub-categories, and deletes it once they are gone', async () => {
    const root = await create('Delivery days', 'cov-days');
    const child = await create('Weekends', 'cov-weekends', root.id);
    const tree = async () => treeIds(data(await admin.get('/cms/help/categories')) as TreeNode[]);
    expect(await tree()).toEqual(expect.arrayContaining([root.id, child.id]));

    // Refused, naming the sub-category in the way (S5).
    const blocked = await admin.delete(`/cms/help/categories/${root.id}`);
    expect(refused(blocked, 409, 'HELP_CATEGORY_HAS_CHILDREN')).toEqual({
      children: 1,
      conflictsWith: { id: child.id, name: 'Weekends' },
    });
    expect(blocked.body.error.message).toBe('Move or delete the sub-category “Weekends” first');
    expect(await tree()).toContain(root.id);

    // With more than one, the first as staff order them is named and the rest are counted.
    const holidays = data(
      await admin.post('/cms/help/categories', {
        name: 'Holidays',
        slug: `cov-holidays-${TAG}`,
        parentId: root.id,
        position: 5,
      }),
      201,
    );
    const both = await admin.delete(`/cms/help/categories/${root.id}`);
    expect(refused(both, 409, 'HELP_CATEGORY_HAS_CHILDREN')).toEqual({
      children: 2,
      conflictsWith: { id: child.id, name: 'Weekends' },
    });
    expect(both.body.error.message).toBe(
      'Move or delete its 2 sub-categories first, starting with “Weekends”',
    );
    expect(data(await admin.delete(`/cms/help/categories/${holidays.id}`))).toBeNull();

    expect(data(await admin.delete(`/cms/help/categories/${child.id}`))).toBeNull();
    expect(data(await admin.delete(`/cms/help/categories/${root.id}`))).toBeNull();

    const after = await tree();
    expect(after.length).toBeGreaterThan(0);
    expect(after).not.toContain(root.id);
    expect(after).not.toContain(child.id);
    expect(
      refused(await admin.delete(`/cms/help/categories/${root.id}`), 404, 'NOT_FOUND'),
    ).toEqual({ id: root.id });
    expect((await shop.get(`/content/help/${root.slug}`)).status).toBe(404);
  });

  it('moves a branch with its sub-categories: every descendant follows', async () => {
    const from = await create('From', 'cov-from');
    const to = await create('To', 'cov-to');
    const branch = await create('Branch', 'cov-branch', from.id);
    const leaf = await create('Leaf', 'cov-leaf', branch.id);
    expect(leaf.path).toBe(`${from.slug}/${branch.slug}/${leaf.slug}`);
    const leafRow = () => prisma.helpCategory.findUniqueOrThrow({ where: { id: leaf.id } });

    const moved = data(
      await admin.patch(`/cms/help/categories/${branch.id}`, {
        parentId: to.id,
        version: branch.version,
      }),
    );
    expect(moved).toMatchObject({ parentId: to.id, path: `${to.slug}/${branch.slug}`, depth: 1 });
    expect(await leafRow()).toMatchObject({
      parentId: branch.id,
      path: `${to.slug}/${branch.slug}/${leaf.slug}`,
      depth: 2,
    });

    // To the top: the leaf comes up a level with it.
    const lifted = data(
      await admin.patch(`/cms/help/categories/${branch.id}`, {
        parentId: null,
        version: moved.version,
      }),
    );
    expect(lifted).toMatchObject({ parentId: null, path: branch.slug, depth: 0 });
    expect(await leafRow()).toMatchObject({ path: `${branch.slug}/${leaf.slug}`, depth: 1 });
  });

  it('refuses a move under a deleted category, and leaves the category where it was', async () => {
    const gone = await create('Gone', 'cov-gone-parent');
    const staying = await create('Staying', 'cov-staying');
    expect(data(await admin.delete(`/cms/help/categories/${gone.id}`))).toBeNull();

    expect(
      refused(
        await admin.patch(`/cms/help/categories/${staying.id}`, {
          parentId: gone.id,
          version: staying.version,
        }),
        404,
        'NOT_FOUND',
      ),
    ).toEqual({ parentId: gone.id, field: 'parentId' });

    expect(
      await prisma.helpCategory.findUniqueOrThrow({ where: { id: staying.id } }),
    ).toMatchObject({ parentId: null, path: staying.slug, depth: 0 });
  });
});

describe('help articles', () => {
  let shelf: { id: string; slug: string };

  beforeAll(async () => {
    shelf = data(
      await admin.post('/cms/help/categories', { name: 'Care guides', slug: `cov-guides-${TAG}` }),
      201,
    );
  });

  const write = async (slug: string, body: Record<string, unknown> = {}) =>
    data(
      await admin.post('/cms/help/articles', {
        helpCategoryId: shelf.id,
        slug: `${slug}-${TAG}`,
        title: slug,
        bodyMarkdown: `About ${slug}.`,
        ...body,
      }),
      201,
    );

  it('refuses an article in a category that is deleted or does not exist, on helpCategoryId (A-279)', async () => {
    const gone = data(
      await admin.post('/cms/help/categories', { name: 'Gone', slug: `cov-gone-shelf-${TAG}` }),
      201,
    );
    expect(data(await admin.delete(`/cms/help/categories/${gone.id}`))).toBeNull();

    for (const target of [gone.id, 'cnosuchhelpcategory000000']) {
      const slug = `cov-lost-${target.slice(-6)}-${TAG}`;
      const lost = await admin.post('/cms/help/articles', {
        helpCategoryId: target,
        slug,
        title: 'Lost',
        bodyMarkdown: 'Nowhere to go.',
      });
      expect(refused(lost, 404, 'NOT_FOUND')).toEqual({ id: target, field: 'helpCategoryId' });
      expect(lost.body.error.message).toBe('Help category not found');
      expect(await prisma.helpArticle.count({ where: { slug } })).toBe(0);
    }
  });

  it('edits an article: re-renders its body, links related articles, keeps its first publish date', async () => {
    const draft = await write('cov-oiling', { title: 'Oiling', bodyMarkdown: 'Draft.' });
    const other = await write('cov-polishing', {
      title: 'Polishing',
      bodyMarkdown: 'Use a soft cloth.',
      status: 'PUBLISHED',
    });
    expect(draft.publishedAt).toBeNull();

    // Another article's slug is refused on its field; its own is no clash.
    expect(
      refused(
        await admin.patch(`/cms/help/articles/${draft.id}`, {
          slug: other.slug,
          version: draft.version,
        }),
        409,
        'SLUG_TAKEN',
      ),
    ).toMatchObject({ field: 'slug', slug: other.slug });

    const published = data(
      await admin.patch(`/cms/help/articles/${draft.id}`, {
        slug: draft.slug,
        bodyMarkdown: '# Oiling\n\nTwice a year, with **teak oil**.',
        status: 'PUBLISHED',
        relatedArticleIds: [other.id],
        version: draft.version,
      }),
    );
    expect(published.bodyHtml).toContain('<h1>Oiling</h1>');
    expect(published.bodyHtml).toContain('<strong>teak oil</strong>');
    expect(published.publishedAt).not.toBeNull();
    expect(JSON.parse(published.relatedArticleIdsJson as string)).toEqual([other.id]);

    // Shoppers read it with its related article.
    const read = data(await shop.get(`/content/help/articles/${draft.slug}`));
    expect(read).toMatchObject({
      id: draft.id,
      title: 'Oiling',
      bodyHtml: published.bodyHtml,
      publishedAt: published.publishedAt,
    });
    expect(read.related).toEqual([
      { id: other.id, slug: other.slug, title: 'Polishing', excerpt: 'Use a soft cloth.' },
    ]);

    // A later edit keeps the date it was first published, and the body it did not touch.
    const retitled = data(
      await admin.patch(`/cms/help/articles/${draft.id}`, {
        title: 'Oiling teak',
        status: 'PUBLISHED',
        version: published.version,
      }),
    );
    expect(retitled).toMatchObject({
      title: 'Oiling teak',
      publishedAt: published.publishedAt,
      bodyHtml: published.bodyHtml,
      relatedArticleIdsJson: published.relatedArticleIdsJson,
    });

    // A free slug is taken, and shoppers find the article there.
    const moved = data(
      await admin.patch(`/cms/help/articles/${draft.id}`, {
        slug: `cov-oiling-teak-${TAG}`,
        version: retitled.version,
      }),
    );
    expect(moved.slug).toBe(`cov-oiling-teak-${TAG}`);
    expect(data(await shop.get(`/content/help/articles/cov-oiling-teak-${TAG}`)).id).toBe(draft.id);

    expect(
      refused(
        await admin.patch(`/cms/help/articles/${draft.id}`, {
          title: 'Stale',
          version: retitled.version,
        }),
        409,
        'STALE_RESOURCE',
      ),
    ).toMatchObject({
      entity: 'HelpArticle',
      yourVersion: retitled.version,
      currentVersion: moved.version,
    });
    const nobody = 'cnosucharticle00000000000';
    expect(
      refused(
        await admin.patch(`/cms/help/articles/${nobody}`, { title: 'Nobody', version: 0 }),
        404,
        'NOT_FOUND',
      ),
    ).toEqual({ id: nobody });
  });

  it('deletes an article: shoppers get a 404, staff no longer list it, and a vote for it is a 404', async () => {
    const article = await write('cov-soon-gone', { status: 'PUBLISHED' });
    const listed = async () =>
      ids(data(await admin.get(`/cms/help/articles?categoryId=${shelf.id}`)));
    expect(await listed()).toContain(article.id);
    expect(data(await shop.get(`/content/help/articles/${article.slug}`)).id).toBe(article.id);

    expect(data(await admin.delete(`/cms/help/articles/${article.id}`))).toBeNull();

    expect(await listed()).not.toContain(article.id);
    expect(
      refused(await shop.get(`/content/help/articles/${article.slug}`), 404, 'NOT_FOUND'),
    ).toEqual({ slug: article.slug });
    expect(
      refused(
        await shop.post(`/content/help/articles/${article.id}/helpful`, { helpful: true }),
        404,
        'NOT_FOUND',
      ),
    ).toEqual({ id: article.id });
    expect(
      refused(await admin.delete(`/cms/help/articles/${article.id}`), 404, 'NOT_FOUND'),
    ).toEqual({ id: article.id });
  });

  it('reorders articles, and the category page follows the new order', async () => {
    const rack = data(
      await admin.post('/cms/help/categories', { name: 'Rack', slug: `cov-rack-${TAG}` }),
      201,
    );
    const make = async (slug: string, position: number, status = 'PUBLISHED') =>
      data(
        await admin.post('/cms/help/articles', {
          helpCategoryId: rack.id,
          slug: `${slug}-${TAG}`,
          title: slug,
          bodyMarkdown: `About ${slug}.`,
          status,
          position,
        }),
        201,
      ).id as string;
    const a = await make('cov-first', 0);
    const b = await make('cov-second', 1);
    const c = await make('cov-third', 2);
    const draft = await make('cov-unfinished', 3, 'DRAFT');

    const shown = async () =>
      ids(data(await shop.get(`/content/help/${rack.slug}`)).articles as { id: string }[]);
    expect(await shown()).toEqual([a, b, c]);

    expect(
      data(
        await admin.post('/cms/help/articles/reorder', {
          order: [
            { id: c, position: 0 },
            { id: a, position: 1 },
            { id: b, position: 2 },
          ],
        }),
      ),
    ).toBeNull();

    expect(await shown()).toEqual([c, a, b]);
    // Staff read the same order, drafts included, and can narrow to the drafts.
    expect(ids(data(await admin.get(`/cms/help/articles?categoryId=${rack.id}`)))).toEqual([
      c,
      a,
      b,
      draft,
    ]);
    expect(
      ids(data(await admin.get(`/cms/help/articles?categoryId=${rack.id}&status=DRAFT`))),
    ).toEqual([draft]);
  });
});

describe('a hidden help category hides its whole branch from shoppers (class 1)', () => {
  it('takes its sub-categories and every article under it off the tree, the pages, the related lists and the sitemap', async () => {
    const make = async (name: string, parentId?: string) =>
      data(
        await admin.post('/cms/help/categories', {
          name,
          slug: `cov-hide-${name.toLowerCase()}-${TAG}`,
          ...(parentId ? { parentId } : {}),
        }),
        201,
      );
    const article = async (slug: string, helpCategoryId: string, body: object = {}) =>
      data(
        await admin.post('/cms/help/articles', {
          helpCategoryId,
          slug: `${slug}-${TAG}`,
          // First in the overview's featured list (position 0, a title sorting before the seed's).
          title: `!${slug}`,
          bodyMarkdown: `About ${slug}.`,
          status: 'PUBLISHED',
          position: 0,
          ...body,
        }),
        201,
      );
    const root = await make('Branch');
    const leaf = await make('Leaf', root.id);
    const inLeaf = await article('cov-hide-in-leaf', leaf.id);
    const inRoot = await article('cov-hide-in-root', root.id);
    const elsewhere = await make('Elsewhere');
    const pointing = await article('cov-hide-pointing', elsewhere.id, {
      relatedArticleIds: [inLeaf.id, inRoot.id],
    });

    const treeIdsShown = async () =>
      treeIds(data(await shop.get('/content/help')).categories as TreeNode[]);
    const rootIdsShown = async () =>
      ids(data(await shop.get('/content/help')).categories as { id: string }[]);
    const featured = async () =>
      ids(data(await shop.get('/content/help')).featured as { id: string }[]);
    const related = async () =>
      ids(data(await shop.get(`/content/help/articles/${pointing.slug}`)).related);
    const sitemap = async () => (await request(app).get('/sitemap-help.xml')).text;
    const opens = async (path: string) => (await shop.get(path)).status;

    // Shown while the branch is shown (G1: each check below has something to lose).
    expect(await treeIdsShown()).toEqual(expect.arrayContaining([root.id, leaf.id]));
    expect(await featured()).toEqual(expect.arrayContaining([inLeaf.id, inRoot.id]));
    expect(await related()).toEqual(expect.arrayContaining([inLeaf.id, inRoot.id]));
    expect(await sitemap()).toContain(`/help/articles/${inLeaf.slug}<`);
    for (const path of [
      `/content/help/${root.slug}`,
      `/content/help/${leaf.slug}`,
      `/content/help/articles/${inLeaf.slug}`,
      `/content/help/articles/${inRoot.slug}`,
    ]) {
      expect(await opens(path), path).toBe(200);
    }

    data(await admin.patch(`/cms/help/categories/${root.id}`, { isActive: false, version: 0 }));

    // The sub-category does not surface at the top of the tree, nor anywhere in it.
    expect(await rootIdsShown()).not.toContain(leaf.id);
    const shownNow = await treeIdsShown();
    expect(shownNow).toContain(elsewhere.id);
    expect(shownNow).not.toContain(root.id);
    expect(shownNow).not.toContain(leaf.id);
    for (const path of [
      `/content/help/${root.slug}`,
      `/content/help/${leaf.slug}`,
      `/content/help/articles/${inLeaf.slug}`,
      `/content/help/articles/${inRoot.slug}`,
    ]) {
      expect(await opens(path), path).toBe(404);
    }
    const listed = await featured();
    expect(listed).not.toContain(inLeaf.id);
    expect(listed).not.toContain(inRoot.id);
    expect(await related()).toEqual([]);
    const xml = await sitemap();
    expect(xml).toContain(`/help/articles/${pointing.slug}<`);
    expect(xml).not.toContain(`/help/articles/${inLeaf.slug}<`);
    expect(xml).not.toContain(`/help/articles/${inRoot.slug}<`);

    // Staff still see and edit all of it; shown again, it is back.
    expect(treeIds(data(await admin.get('/cms/help/categories')) as TreeNode[])).toEqual(
      expect.arrayContaining([root.id, leaf.id]),
    );
    data(await admin.patch(`/cms/help/categories/${root.id}`, { isActive: true, version: 1 }));
    expect(await opens(`/content/help/articles/${inLeaf.slug}`)).toBe(200);
    expect(await treeIdsShown()).toEqual(expect.arrayContaining([root.id, leaf.id]));
  });
});

describe('a hidden help branch leaves search as it leaves the pages (A-315)', () => {
  it('drops every article under a hidden category from search, and finds them again once it is shown', async () => {
    const word = `quillon${TAG}`;
    const make = async (name: string, parentId?: string) =>
      data(
        await admin.post('/cms/help/categories', {
          name,
          slug: `cov-find-${name.toLowerCase()}-${TAG}`,
          ...(parentId ? { parentId } : {}),
        }),
        201,
      );
    const article = async (name: string, helpCategoryId: string) =>
      data(
        await admin.post('/cms/help/articles', {
          helpCategoryId,
          slug: `cov-find-${name}-${TAG}`,
          title: `The ${word} ${name}`,
          bodyMarkdown: `How the ${word} is cared for.`,
          status: 'PUBLISHED',
        }),
        201,
      );
    const root = await make('Shelf');
    const leaf = await make('Ledge', root.id);
    const inRoot = await article('root', root.id);
    const inLeaf = await article('leaf', leaf.id);
    const both = [inRoot.id as string, inLeaf.id as string].sort();

    // What each write announced (`content.changed`) has been delivered before the index is read.
    const indexed = async () => {
      await outbox.settled();
      const rows = await prisma.searchDocument.findMany({
        where: { entityType: 'HELP_ARTICLE', entityId: { in: both } },
        select: { entityId: true },
      });
      return rows.map((row) => row.entityId).sort();
    };
    // The suggestions a shopper types into, past their one-minute cache.
    const suggested = async () => {
      await cache.delByPrefix(STOREFRONT_CACHE_PREFIXES.suggest);
      const hits = data(await shop.get(`/search/suggest?q=${word}`)) as {
        type: string;
        entityId: string | null;
      }[];
      return hits
        .filter((hit) => hit.type === 'HELP_ARTICLE')
        .map((hit) => hit.entityId)
        .sort();
    };

    // G1: found while the branch is shown, so each check below has something to lose.
    expect(await indexed()).toEqual(both);
    expect(await suggested()).toEqual(both);

    data(await admin.patch(`/cms/help/categories/${root.id}`, { isActive: false, version: 0 }));
    expect((await shop.get(`/content/help/articles/${inLeaf.slug}`)).status).toBe(404);
    expect((await shop.get(`/content/help/articles/${inRoot.slug}`)).status).toBe(404);
    expect(await indexed()).toEqual([]);
    expect(await suggested()).toEqual([]);

    data(await admin.patch(`/cms/help/categories/${root.id}`, { isActive: true, version: 1 }));
    expect(await indexed()).toEqual(both);
    expect(await suggested()).toEqual(both);
  });
});
