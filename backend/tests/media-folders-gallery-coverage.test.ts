import { randomUUID } from 'node:crypto';

import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { MAX_MEDIA_DEPTH } from '@shared/constants';
import { MEDIA_KINDS, MEDIA_ROLES, MEDIA_ROLES_BY_KIND, type MediaKind } from '@shared/enums';

import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { catalogEvents } from '../src/events/catalogEvents';
import { passwordService } from '../src/modules/auth/password.service';
import { mediaFolderService } from '../src/modules/media/mediaFolder.service';
import { mediaFolderRepository } from '../src/repositories/mediaFolder.repository';

import { hold, raceAgainst } from './helpers/heldRace';

/**
 * The media folder tree (create, nest, move with its subtree, delete only when empty, the folders
 * an upload path names) and a product's gallery (attach per option and per variant, one PRIMARY,
 * reorder, update, detach), with the usage ledger following every gallery row's owner.
 *
 * Fixtures live under names of their own, so exact sets can be asserted.
 */

const app = createApp();
const API = '/api/v1';
const PASSWORD = 'Rosewood-Teak-2026';
const tag = randomUUID().slice(0, 6);
const TAG = tag.toUpperCase().replace(/[^A-Z0-9]/g, 'X');
const UNKNOWN_ID = 'cnosuchrecord000000000000';

interface Session {
  header: string;
  csrf: string;
}

async function admin(email: string, roleCode: string): Promise<Session> {
  const role = await prisma.role.findUniqueOrThrow({ where: { code: roleCode } });
  const user = await prisma.adminUser.upsert({
    where: { email },
    update: { status: 'ACTIVE', failedLoginCount: 0, lockedUntil: null, deletedAt: null },
    create: {
      email,
      name: `Media ${roleCode}`,
      passwordHash: await passwordService.hash(PASSWORD),
      status: 'ACTIVE',
    },
  });
  await prisma.adminUserRole.upsert({
    where: { adminUserId_roleId: { adminUserId: user.id, roleId: role.id } },
    update: {},
    create: { adminUserId: user.id, roleId: role.id },
  });

  const login = await request(app)
    .post(`${API}/admin/auth/login`)
    .send({ email, password: PASSWORD });
  expect(login.status, JSON.stringify(login.body)).toBe(200);
  const raw = login.headers['set-cookie'];
  const cookies = Array.isArray(raw) ? raw : raw ? [raw] : [];

  return {
    header: cookies.map((cookie) => cookie.split(';')[0]).join('; '),
    csrf:
      cookies
        .find((cookie) => cookie.startsWith('cw_adm_csrf='))
        ?.split(';')[0]
        ?.split('=')[1] ?? '',
  };
}

let manager: Session;

function write(method: 'post' | 'patch' | 'delete', path: string, body?: object) {
  const call = request(app)
    [method](`${API}/admin${path}`)
    .set('Cookie', manager.header)
    .set('X-CSRF-Token', manager.csrf);
  return body === undefined ? call : call.send(body);
}

beforeAll(async () => {
  manager = await admin(`mfg.catalog.${tag}@clearwood.local`, 'CATALOG_MANAGER');
});

afterAll(async () => {
  await catalogEvents.settled();
});

/* ------------------------------------------------------------------ folders */

interface FolderNode {
  id: string;
  name: string;
  slug: string;
  path: string;
  depth: number;
  position: number;
  parentId: string | null;
  isSystem: boolean;
  mediaCount?: number;
  children?: FolderNode[];
}

async function folderTree(): Promise<FolderNode[]> {
  const response = await request(app)
    .get(`${API}/admin/media-folders`)
    .set('Cookie', manager.header);
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return response.body.data as FolderNode[];
}

function findNode(nodes: FolderNode[], id: string): FolderNode | undefined {
  for (const node of nodes) {
    if (node.id === id) return node;
    const found = findNode(node.children ?? [], id);
    if (found) return found;
  }
  return undefined;
}

async function folder(name: string, parentId?: string): Promise<FolderNode> {
  const response = await write('post', '/media-folders', {
    name: `${name} ${tag}`,
    ...(parentId ? { parentId } : {}),
  });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return response.body.data as FolderNode;
}

let assetSeq = 0;

/** A library asset, written as an upload would leave it (the upload pipeline is not under test). */
async function asset(
  data: {
    kind?: string;
    mimeType?: string;
    folderId?: string | null;
    width?: number | null;
    height?: number | null;
    deletedAt?: Date | null;
  } = {},
) {
  assetSeq += 1;
  const kind = data.kind ?? 'IMAGE';
  const extension = kind === 'DOCUMENT' ? 'pdf' : 'png';
  return prisma.media.create({
    data: {
      disk: 'local',
      path: `uploads/mfg-${tag}/asset-${assetSeq}.${extension}`,
      kind,
      mimeType: data.mimeType ?? (kind === 'DOCUMENT' ? 'application/pdf' : 'image/png'),
      originalName: `asset-${assetSeq}.${extension}`,
      sizeBytes: 2048,
      width: data.width === undefined ? (kind === 'IMAGE' ? 1600 : null) : data.width,
      height: data.height === undefined ? (kind === 'IMAGE' ? 1200 : null) : data.height,
      folderId: data.folderId ?? null,
      deletedAt: data.deletedAt ?? null,
    },
  });
}

describe('the media folder tree', () => {
  it('nests each folder under its parent and counts only the live assets in each', async () => {
    const root = await folder('Cov Root');
    expect(root).toMatchObject({
      slug: `cov-root-${tag}`,
      path: `cov-root-${tag}`,
      depth: 0,
      parentId: null,
      isSystem: false,
      mediaCount: 0,
    });

    const placed = await write('post', '/media-folders', {
      name: `Cov Child ${tag}`,
      parentId: root.id,
      position: 3,
    });
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    const child = placed.body.data as FolderNode;
    expect(child).toMatchObject({
      path: `${root.slug}/${child.slug}`,
      depth: 1,
      parentId: root.id,
      position: 3,
    });

    await asset({ folderId: child.id });
    await asset({ folderId: child.id, deletedAt: new Date() });

    const tree = await folderTree();
    const rootNode = tree.find((node) => node.id === root.id);
    expect(rootNode, 'a folder without a parent is a root').toBeDefined();
    expect(rootNode!.mediaCount).toBe(0);
    expect(rootNode!.children!.map((node) => node.id)).toEqual([child.id]);
    expect(rootNode!.children![0]).toMatchObject({ mediaCount: 1, position: 3, depth: 1 });

    // The seeded system folders are roots too, and say so.
    const products = tree.find((node) => node.slug === 'products');
    expect(products).toMatchObject({ isSystem: true, depth: 0, parentId: null });
  });

  it('gives a folder whose name is taken a slug of its own', async () => {
    const first = await folder('Cov Twin');
    const second = await folder('Cov Twin');

    expect(first.slug).toBe(`cov-twin-${tag}`);
    expect(second.slug).toBe(`cov-twin-${tag}-2`);
    expect(second.path).toBe(second.slug);
    expect(second.id).not.toBe(first.id);
  });

  it('refuses a name with no letter or digit to make a slug from with 422 on slug, never a 500', async () => {
    const before = await prisma.mediaFolder.count();
    const refused = await write('post', '/media-folders', { name: '!!' });
    expect(refused.status).toBe(422);
    expect(refused.body.error).toMatchObject({
      code: 'VALIDATION_ERROR',
      message: '"!!" has no letter or digit to make a slug from',
      details: { value: '!!', field: 'slug' },
    });
    expect(await prisma.mediaFolder.count()).toBe(before);

    // Given a slug of its own, the same name is taken.
    const named = await write('post', '/media-folders', { name: '!!', slug: `bangs-${tag}` });
    expect(named.status, JSON.stringify(named.body)).toBe(201);
    expect(named.body.data).toMatchObject({ name: '!!', slug: `bangs-${tag}` });

    // An upload that names such a folder is refused on the field it named it in.
    await expect(mediaFolderService.resolveByPath('!!!')).rejects.toMatchObject({
      statusCode: 422,
      code: 'VALIDATION_ERROR',
      details: { value: '!!!', field: 'folderPath' },
    });
  });

  it('refuses an unknown parent with 404, and a folder below the depth cap with 422 on parentId', async () => {
    const orphan = await write('post', '/media-folders', {
      name: `Cov Orphan ${tag}`,
      parentId: UNKNOWN_ID,
    });
    expect(orphan.status).toBe(404);
    expect(orphan.body.error).toMatchObject({
      code: 'NOT_FOUND',
      details: { parentId: UNKNOWN_ID },
    });

    const deepest = await mediaFolderService.resolveByPath(
      `cov-deep-${tag}/d1-${tag}/d2-${tag}/d3-${tag}/d4-${tag}`,
    );
    expect(deepest.depth).toBe(MAX_MEDIA_DEPTH);

    const before = await prisma.mediaFolder.count();
    const tooDeep = await write('post', '/media-folders', {
      name: `Cov Too Deep ${tag}`,
      parentId: deepest.id,
    });
    expect(tooDeep.status).toBe(422);
    expect(tooDeep.body.error).toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { depth: MAX_MEDIA_DEPTH + 1, maxDepth: MAX_MEDIA_DEPTH, field: 'parentId' },
    });
    expect(await prisma.mediaFolder.count()).toBe(before);
  });

  it('creates the folders an upload path names once, under the ones that already exist', async () => {
    const top = `cov-up-${tag}`;
    const leaf = await mediaFolderService.resolveByPath(`/${top}/sofas-${tag}/fabric-${tag}/`);
    expect(leaf).toMatchObject({
      name: `fabric-${tag}`,
      path: `${top}/sofas-${tag}/fabric-${tag}`,
      depth: 2,
    });
    const middle = await prisma.mediaFolder.findFirstOrThrow({
      where: { path: `${top}/sofas-${tag}` },
    });
    expect(leaf.parentId).toBe(middle.id);
    expect(middle.depth).toBe(1);

    const before = await prisma.mediaFolder.count();
    const again = await mediaFolderService.resolveByPath(`${top}/sofas-${tag}/fabric-${tag}`);
    expect(again.id).toBe(leaf.id);
    expect(await prisma.mediaFolder.count()).toBe(before);

    // A new leaf beside it: only that one folder is created, under the existing parent.
    const sibling = await mediaFolderService.resolveByPath(`${top}/sofas-${tag}/leather-${tag}`);
    expect(sibling).toMatchObject({ parentId: middle.id, depth: 2 });
    expect(await prisma.mediaFolder.count()).toBe(before + 1);
  });

  it('refuses an upload path with no folder in it, or deeper than the cap, on folderPath', async () => {
    await expect(mediaFolderService.resolveByPath('///')).rejects.toMatchObject({
      statusCode: 422,
      code: 'VALIDATION_ERROR',
      details: { path: '///', field: 'folderPath' },
    });

    const top = `cov-cap-${tag}`;
    const tooDeep = `${top}/c1-${tag}/c2-${tag}/c3-${tag}/c4-${tag}/c5-${tag}`;
    await expect(mediaFolderService.resolveByPath(tooDeep)).rejects.toMatchObject({
      statusCode: 422,
      details: {
        slug: `c5-${tag}`,
        depth: MAX_MEDIA_DEPTH + 1,
        maxDepth: MAX_MEDIA_DEPTH,
        field: 'folderPath',
      },
    });
    expect(await prisma.mediaFolder.count({ where: { path: tooDeep } })).toBe(0);
  });

  it('moves a folder with its whole subtree, and back to the root', async () => {
    const a = await folder('Cov Move A');
    const b = await folder('Cov Move B');
    const c = await folder('Cov Move C', b.id);

    const moved = await write('patch', `/media-folders/${b.id}`, { parentId: a.id });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(moved.body.data).toMatchObject({
      parentId: a.id,
      path: `${a.slug}/${b.slug}`,
      depth: 1,
      mediaCount: 0,
    });
    expect(await prisma.mediaFolder.findUniqueOrThrow({ where: { id: c.id } })).toMatchObject({
      path: `${a.slug}/${b.slug}/${c.slug}`,
      depth: 2,
    });

    const back = await write('patch', `/media-folders/${b.id}`, { parentId: null });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(back.body.data).toMatchObject({ parentId: null, path: b.slug, depth: 0 });
    expect(await prisma.mediaFolder.findUniqueOrThrow({ where: { id: c.id } })).toMatchObject({
      path: `${b.slug}/${c.slug}`,
      depth: 1,
    });
  });

  /** Where folders are stored: what a refused move must leave exactly as it was. */
  const placement = (...ids: string[]) =>
    prisma.mediaFolder.findMany({
      where: { id: { in: ids } },
      select: { id: true, parentId: true, path: true, depth: true },
      orderBy: [{ depth: 'asc' }, { id: 'asc' }],
    });

  it('refuses a parent that is missing or deleted with 404 on parentId, and moves nothing', async () => {
    const home = await folder('Cov Stay Home');
    const movable = await folder('Cov Stay', home.id);
    const inside = await folder('Cov Stay Inside', movable.id);
    const gone = await folder('Cov Gone Parent');
    await write('delete', `/media-folders/${gone.id}`).expect(200);
    const before = await placement(movable.id, inside.id);
    expect(before.map((row) => row.path)).toEqual([
      `${home.slug}/${movable.slug}`,
      `${home.slug}/${movable.slug}/${inside.slug}`,
    ]);

    for (const parentId of [UNKNOWN_ID, gone.id]) {
      const refused = await write('patch', `/media-folders/${movable.id}`, { parentId });
      expect(refused.status, parentId).toBe(404);
      expect(refused.body.error).toMatchObject({
        code: 'NOT_FOUND',
        message: 'Parent folder not found',
        details: { parentId, field: 'parentId' },
      });
      // The folder and its child are where they were.
      expect(await placement(movable.id, inside.id), parentId).toEqual(before);
    }

    // A new folder under a deleted one is refused the same way.
    const orphan = await write('post', '/media-folders', {
      name: `Cov Orphan Two ${tag}`,
      parentId: gone.id,
    });
    expect(orphan.status).toBe(404);
    expect(orphan.body.error.details).toEqual({ parentId: gone.id, field: 'parentId' });
  });

  it('refuses a move past the depth cap or under its own subtree, and moves nothing', async () => {
    const floor = `cov-floor-${tag}/f1-${tag}/f2-${tag}/f3-${tag}`;
    const atThree = await mediaFolderService.resolveByPath(floor);
    const atFour = await mediaFolderService.resolveByPath(`${floor}/f4-${tag}`);
    expect([atThree.depth, atFour.depth]).toEqual([3, MAX_MEDIA_DEPTH]);
    const top = await folder('Cov Cap Top');
    const below = await folder('Cov Cap Below', top.id);
    const lone = await folder('Cov Cap Lone');
    const before = await placement(top.id, below.id, lone.id);
    expect(before).toHaveLength(3);
    expect(before.find((row) => row.id === below.id)).toEqual({
      id: below.id,
      parentId: top.id,
      path: `${top.slug}/${below.slug}`,
      depth: 1,
    });

    // Under a folder at depth 3 the top would sit at the cap, and its child past it.
    const subtree = await write('patch', `/media-folders/${top.id}`, { parentId: atThree.id });
    expect(subtree.status).toBe(422);
    expect(subtree.body.error).toMatchObject({
      code: 'VALIDATION_ERROR',
      details: {
        slug: below.slug,
        depth: MAX_MEDIA_DEPTH + 1,
        maxDepth: MAX_MEDIA_DEPTH,
        field: 'parentId',
      },
    });
    const alone = await write('patch', `/media-folders/${lone.id}`, { parentId: atFour.id });
    expect(alone.status).toBe(422);
    expect(alone.body.error.details).toMatchObject({
      slug: lone.slug,
      depth: MAX_MEDIA_DEPTH + 1,
      field: 'parentId',
    });
    // Under its own child: a cycle.
    const cycle = await write('patch', `/media-folders/${top.id}`, { parentId: below.id });
    expect(cycle.status).toBe(409);
    expect(cycle.body.error).toMatchObject({
      code: 'MEDIA_FOLDER_CYCLE',
      details: { field: 'parentId' },
    });
    expect(await placement(top.id, below.id, lone.id)).toEqual(before);

    // One level higher the same subtree fits, and moves whole.
    const moved = await write('patch', `/media-folders/${top.id}`, {
      parentId: atThree.parentId,
    });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    const twoUp = `cov-floor-${tag}/f1-${tag}/f2-${tag}`;
    expect(await placement(top.id, below.id)).toEqual([
      { id: top.id, parentId: atThree.parentId, path: `${twoUp}/${top.slug}`, depth: 3 },
      {
        id: below.id,
        parentId: top.id,
        path: `${twoUp}/${top.slug}/${below.slug}`,
        depth: MAX_MEDIA_DEPTH,
      },
    ]);
  });

  it('renames and repositions a folder in place, and reports its live assets', async () => {
    const parent = await folder('Cov Rename Parent');
    const target = await folder('Cov Rename', parent.id);
    await asset({ folderId: target.id });

    const renamed = await write('patch', `/media-folders/${target.id}`, {
      name: `Cov Renamed ${tag}`,
      position: 7,
    });
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    expect(renamed.body.data).toMatchObject({
      name: `Cov Renamed ${tag}`,
      position: 7,
      // A rename keeps the slug and therefore every stored path.
      slug: target.slug,
      path: target.path,
      parentId: parent.id,
      mediaCount: 1,
    });
  });

  it('refuses to rename, move or delete a system folder, and answers an unknown folder with 404', async () => {
    const system = await prisma.mediaFolder.findFirstOrThrow({
      where: { slug: 'products', isSystem: true },
    });
    const elsewhere = await folder('Cov System Target');

    for (const body of [{ name: 'Goods' }, { parentId: elsewhere.id }]) {
      const refused = await write('patch', `/media-folders/${system.id}`, body);
      expect(refused.status, JSON.stringify(body)).toBe(403);
      expect(refused.body.error).toMatchObject({
        code: 'FORBIDDEN',
        details: { slug: 'products' },
      });
    }
    // Its place among its siblings is not its identity: that may change.
    const reordered = await write('patch', `/media-folders/${system.id}`, {
      position: system.position + 50,
    });
    expect(reordered.status, JSON.stringify(reordered.body)).toBe(200);
    expect(reordered.body.data).toMatchObject({
      name: system.name,
      path: system.path,
      position: system.position + 50,
    });

    const deleted = await write('delete', `/media-folders/${system.id}`);
    expect(deleted.status).toBe(403);
    expect(deleted.body.error.details).toEqual({ slug: 'products' });
    expect(
      (await prisma.mediaFolder.findUniqueOrThrow({ where: { id: system.id } })).deletedAt,
    ).toBeNull();

    for (const [method, body] of [
      ['patch', { name: 'Nobody' }],
      ['delete', undefined],
    ] as const) {
      const missing = await write(method, `/media-folders/${UNKNOWN_ID}`, body);
      expect(missing.status, method).toBe(404);
      expect(missing.body.error).toMatchObject({ code: 'NOT_FOUND', details: { id: UNKNOWN_ID } });
    }
  });

  it('deletes only an empty folder: children or live assets refuse with 409 and say how many', async () => {
    const parent = await folder('Cov Delete Parent');
    const child = await folder('Cov Delete Child', parent.id);
    const inside = await asset({ folderId: child.id });

    const withChildren = await write('delete', `/media-folders/${parent.id}`);
    expect(withChildren.status).toBe(409);
    expect(withChildren.body.error).toMatchObject({ code: 'CONFLICT', details: { children: 1 } });

    const withAssets = await write('delete', `/media-folders/${child.id}`);
    expect(withAssets.status).toBe(409);
    expect(withAssets.body.error).toMatchObject({ code: 'CONFLICT', details: { mediaCount: 1 } });

    // A deleted asset no longer holds its folder.
    await prisma.media.update({ where: { id: inside.id }, data: { deletedAt: new Date() } });
    const emptied = await write('delete', `/media-folders/${child.id}`);
    expect(emptied.status, JSON.stringify(emptied.body)).toBe(200);
    expect(emptied.body.data).toEqual({ deleted: true });
    expect(
      (await prisma.mediaFolder.findUniqueOrThrow({ where: { id: child.id } })).deletedAt,
    ).not.toBeNull();
    expect(findNode(await folderTree(), child.id)).toBeUndefined();
    expect(findNode(await folderTree(), parent.id)?.children).toEqual([]);

    expect((await write('delete', `/media-folders/${child.id}`)).status).toBe(404);
    expect((await write('delete', `/media-folders/${parent.id}`)).status).toBe(200);
  });

  /*
   * A-278 (S3) - moves of the folder tree beside other writes to it. The move is held part-way (a
   * spy on its write of the moved folder's own path) while the other write runs, and let go once
   * the other ended or waits for a lock (`raceAgainst`).
   */
  describe('under concurrent moves (A-278)', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    const row = (id: string) => prisma.mediaFolder.findUniqueOrThrow({ where: { id } });

    /** Holds the move of folder `id` as it writes its own new path. */
    function holdMoveOf(id: string) {
      const held = hold();
      const save = mediaFolderRepository.updatePathAndDepth.bind(mediaFolderRepository);
      vi.spyOn(mediaFolderRepository, 'updatePathAndDepth').mockImplementation(
        async (folderId, ...rest) => {
          if (folderId === id) {
            held.reach();
            await held.released;
          }
          return save(folderId, ...rest);
        },
      );
      return held;
    }

    /** Every folder's path is its parent's path and its own slug, and none is its own ancestor. */
    async function expectConsistent(ids: string[]): Promise<void> {
      for (const id of ids) {
        const folderRow = await row(id);
        const parent = folderRow.parentId ? await row(folderRow.parentId) : null;
        expect(folderRow.path, folderRow.slug).toBe(
          parent ? `${parent.path}/${folderRow.slug}` : folderRow.slug,
        );
        const seen = new Set([folderRow.id]);
        for (let up = folderRow.parentId; up; up = (await row(up)).parentId) {
          expect(seen.has(up), `${folderRow.slug} is its own ancestor`).toBe(false);
          seen.add(up);
        }
      }
    }

    it('refuses the second of two opposite moves: A under B beside B under A leaves no cycle', async () => {
      const a = await folder('Race Opposite A');
      const b = await folder('Race Opposite B');
      const held = holdMoveOf(a.id);
      await catalogEvents.settled();

      const first = write('patch', `/media-folders/${a.id}`, { parentId: b.id }).then((r) => r);
      await held.reached;
      const second = write('patch', `/media-folders/${b.id}`, { parentId: a.id }).then((r) => r);
      await raceAgainst(held, [second]);
      const [moved, refused] = await Promise.all([first, second]);

      expect(moved.status, JSON.stringify(moved.body)).toBe(200);
      expect(refused.status, JSON.stringify(refused.body)).toBe(409);
      expect(refused.body.error.code).toBe('MEDIA_FOLDER_CYCLE');
      expect((await row(b.id)).parentId).toBeNull();
      await expectConsistent([a.id, b.id]);
    });

    it("builds a folder made under a moving folder on that folder's new path", async () => {
      const parent = await folder('Race Moving Folder');
      const target = await folder('Race Folder Target');
      const held = holdMoveOf(parent.id);
      await catalogEvents.settled();

      const moving = write('patch', `/media-folders/${parent.id}`, { parentId: target.id }).then(
        (r) => r,
      );
      await held.reached;
      const creating = write('post', '/media-folders', {
        name: `Race Late Folder ${tag}`,
        parentId: parent.id,
      }).then((r) => r);
      await raceAgainst(held, [creating]);
      const [moved, created] = await Promise.all([moving, creating]);

      expect(moved.status, JSON.stringify(moved.body)).toBe(200);
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const late = created.body.data as FolderNode;
      expect(late.path).toBe(`${target.slug}/${parent.slug}/${late.slug}`);
      await expectConsistent([target.id, parent.id, late.id]);
    });
  });
});

/* ------------------------------------------------------------ product gallery */

interface GalleryItem {
  id: string;
  mediaId: string;
  role: string;
  position: number;
  altText: string | null;
  deviceTarget: string;
  attributeValueId: string | null;
  variantId: string | null;
}

describe("a product's gallery", () => {
  let productId: string;
  let variantId: string;
  let otherProductId: string;
  let otherVariantId: string;
  let teakId: string;
  let sizeAttributeId: string;
  let largeId: string;

  beforeAll(async () => {
    const product = await prisma.product.create({
      data: { sku: `MFG-${TAG}`, slug: `mfg-${tag}`, name: `Gallery ${tag}`, status: 'DRAFT' },
    });
    productId = product.id;
    variantId = (await prisma.productVariant.create({ data: { productId, sku: `MFG-${TAG}-V1` } }))
      .id;

    const other = await prisma.product.create({
      data: {
        sku: `MFG-${TAG}-OTHER`,
        slug: `mfg-other-${tag}`,
        name: `Other ${tag}`,
        status: 'DRAFT',
      },
    });
    otherProductId = other.id;
    otherVariantId = (
      await prisma.productVariant.create({
        data: { productId: otherProductId, sku: `MFG-${TAG}-OV` },
      })
    ).id;

    const finish = await prisma.attribute.create({
      data: {
        code: `MFG_FINISH_${TAG}`,
        name: `Finish ${tag}`,
        inputType: 'SELECT',
        values: { create: [{ code: 'TEAK', label: 'Teak' }] },
      },
      include: { values: true },
    });
    teakId = finish.values[0]!.id;
    await prisma.productAttributeValue.create({
      data: { productId, attributeId: finish.id, attributeValueId: teakId },
    });

    // An attribute this product does not use at all.
    const size = await prisma.attribute.create({
      data: {
        code: `MFG_SIZE_${TAG}`,
        name: `Size ${tag}`,
        inputType: 'SELECT',
        values: { create: [{ code: 'L', label: 'Large' }] },
      },
      include: { values: true },
    });
    sizeAttributeId = size.id;
    largeId = size.values[0]!.id;
  });

  const attach = (items: object[], product = productId) =>
    write('post', `/products/${product}/media`, { items });

  async function attached(items: object[]): Promise<GalleryItem[]> {
    const response = await attach(items);
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    return response.body.data as GalleryItem[];
  }

  async function gallery(product = productId): Promise<GalleryItem[]> {
    const response = await request(app)
      .get(`${API}/admin/products/${product}/media`)
      .set('Cookie', manager.header);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    return response.body.data as GalleryItem[];
  }

  const usage = (mediaId: string, usageType: string, entityId: string) =>
    prisma.mediaUsage.count({ where: { mediaId, usageType, entityId, field: 'gallery' } });

  it('lists a gallery in position order, and a new PRIMARY demotes the current one', async () => {
    const first = await asset();
    const second = await asset();

    const [front] = await attached([{ mediaId: first.id, role: 'PRIMARY', position: 5 }]);
    const [hero] = await attached([{ mediaId: second.id, role: 'PRIMARY', position: 1 }]);

    const items = await gallery();
    const ours = items.filter((item) => [front!.id, hero!.id].includes(item.id));
    expect(ours.map((item) => [item.id, item.role, item.position])).toEqual([
      [hero!.id, 'PRIMARY', 1],
      [front!.id, 'GALLERY', 5],
    ]);
    expect(await prisma.productMedia.count({ where: { productId, primaryMark: true } })).toBe(1);
  });

  it('refuses an unknown product or asset with 404, and an option or variant it does not have with 422', async () => {
    const image = await asset();

    const noProduct = await attach([{ mediaId: image.id }], UNKNOWN_ID);
    expect(noProduct.status).toBe(404);
    expect(noProduct.body.error).toMatchObject({
      code: 'NOT_FOUND',
      details: { productId: UNKNOWN_ID },
    });

    const noMedia = await attach([{ mediaId: UNKNOWN_ID }]);
    expect(noMedia.status).toBe(404);
    expect(noMedia.body.error).toMatchObject({
      code: 'NOT_FOUND',
      details: { mediaId: UNKNOWN_ID },
    });

    const noValue = await attach([{ mediaId: image.id, attributeValueId: UNKNOWN_ID }]);
    expect(noValue.status).toBe(422);
    expect(noValue.body.error).toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { attributeValueId: UNKNOWN_ID, field: 'items.0.attributeValueId' },
    });

    const unusedAttribute = await attach([{ mediaId: image.id, attributeValueId: largeId }]);
    expect(unusedAttribute.status).toBe(422);
    expect(unusedAttribute.body.error.details).toEqual({
      attributeValueId: largeId,
      attributeId: sizeAttributeId,
      field: 'items.0.attributeValueId',
    });

    const foreignVariant = await attach([{ mediaId: image.id, variantId: otherVariantId }]);
    expect(foreignVariant.status).toBe(422);
    expect(foreignVariant.body.error.details).toEqual({
      variantId: otherVariantId,
      field: 'items.0.variantId',
    });

    expect(await prisma.productMedia.count({ where: { mediaId: image.id } })).toBe(0);
    expect(await prisma.mediaUsage.count({ where: { mediaId: image.id } })).toBe(0);
  });

  it('attaches per option and per variant, records each owner, and refuses the same attachment twice', async () => {
    const image = await asset();

    const [perOption] = await attached([{ mediaId: image.id, attributeValueId: teakId }]);
    expect(perOption).toMatchObject({ attributeValueId: teakId, variantId: null, role: 'GALLERY' });
    const [perVariant] = await attached([{ mediaId: image.id, variantId }]);
    expect(perVariant).toMatchObject({ variantId, attributeValueId: null });

    expect(await usage(image.id, 'PRODUCT', productId)).toBe(1);
    expect(await usage(image.id, 'PRODUCT_VARIANT', variantId)).toBe(1);
    expect((await prisma.media.findUniqueOrThrow({ where: { id: image.id } })).usageCount).toBe(2);

    const twice = await attach([{ mediaId: image.id, attributeValueId: teakId }]);
    expect(twice.status).toBe(409);
    expect(twice.body.error).toMatchObject({
      code: 'CONFLICT',
      details: { mediaId: image.id, field: 'items.0.mediaId' },
    });
    expect(await prisma.productMedia.count({ where: { productId, mediaId: image.id } })).toBe(2);
  });

  it('updates the role, alt text and device of an item, and refuses what an attach refuses', async () => {
    const photo = await asset();
    const other = await asset();
    const sheet = await asset({ kind: 'DOCUMENT' });
    const [item] = await attached([{ mediaId: photo.id, role: 'GALLERY' }]);
    const [primary] = await attached([{ mediaId: other.id, role: 'PRIMARY' }]);
    const [document] = await attached([{ mediaId: sheet.id, role: 'DIMENSION_SHEET' }]);

    const promoted = await write('patch', `/products/${productId}/media/${item!.id}`, {
      role: 'PRIMARY',
      altText: 'The front, in teak',
      deviceTarget: 'MOBILE',
    });
    expect(promoted.status, JSON.stringify(promoted.body)).toBe(200);
    expect(promoted.body.data).toMatchObject({
      id: item!.id,
      role: 'PRIMARY',
      altText: 'The front, in teak',
      deviceTarget: 'MOBILE',
    });
    // Still exactly one PRIMARY: the one it replaced is a gallery image now.
    expect((await prisma.productMedia.findUniqueOrThrow({ where: { id: primary!.id } })).role).toBe(
      'GALLERY',
    );
    expect(await prisma.productMedia.count({ where: { productId, primaryMark: true } })).toBe(1);

    const cleared = await write('patch', `/products/${productId}/media/${item!.id}`, {
      altText: null,
    });
    expect(cleared.status).toBe(200);
    expect(cleared.body.data).toMatchObject({ altText: null, role: 'PRIMARY' });

    const wrongKind = await write('patch', `/products/${productId}/media/${document!.id}`, {
      role: 'PRIMARY',
    });
    expect(wrongKind.status).toBe(422);
    expect(wrongKind.body.error).toMatchObject({
      code: 'MEDIA_KIND_NOT_ALLOWED',
      details: {
        mediaId: sheet.id,
        kind: 'DOCUMENT',
        role: 'PRIMARY',
        allowedRoles: ['DIMENSION_SHEET'],
        field: 'role',
      },
    });

    const unusedAttribute = await write('patch', `/products/${productId}/media/${item!.id}`, {
      attributeValueId: largeId,
    });
    expect(unusedAttribute.status).toBe(422);
    expect(unusedAttribute.body.error.details).toMatchObject({
      attributeId: sizeAttributeId,
      field: 'attributeValueId',
    });

    const foreignVariant = await write('patch', `/products/${productId}/media/${item!.id}`, {
      variantId: otherVariantId,
    });
    expect(foreignVariant.status).toBe(422);
    expect(foreignVariant.body.error.details).toEqual({
      variantId: otherVariantId,
      field: 'variantId',
    });

    // An option the product does use is accepted.
    const perOption = await write('patch', `/products/${productId}/media/${item!.id}`, {
      attributeValueId: teakId,
    });
    expect(perOption.status, JSON.stringify(perOption.body)).toBe(200);
    expect(perOption.body.data).toMatchObject({ attributeValueId: teakId, variantId: null });

    // An item is only ever reached through its own product.
    for (const [product, id] of [
      [productId, UNKNOWN_ID],
      [otherProductId, item!.id],
    ]) {
      const missing = await write('patch', `/products/${product}/media/${id}`, { altText: 'x' });
      expect(missing.status).toBe(404);
      expect(missing.body.error).toMatchObject({ code: 'NOT_FOUND', details: { id } });
    }
    expect((await prisma.productMedia.findUniqueOrThrow({ where: { id: item!.id } })).role).toBe(
      'PRIMARY',
    );
  });

  it('moves an item between the product and a variant, and the usage ledger follows its owner', async () => {
    const image = await asset();
    const [plain] = await attached([{ mediaId: image.id }]);
    // The product still shows the asset through this row when the plain one moves away.
    await attached([{ mediaId: image.id, attributeValueId: teakId }]);
    expect(await usage(image.id, 'PRODUCT', productId)).toBe(1);

    const toVariant = await write('patch', `/products/${productId}/media/${plain!.id}`, {
      variantId,
    });
    expect(toVariant.status, JSON.stringify(toVariant.body)).toBe(200);
    expect(toVariant.body.data.variantId).toBe(variantId);
    expect(await usage(image.id, 'PRODUCT_VARIANT', variantId)).toBe(1);
    expect(await usage(image.id, 'PRODUCT', productId)).toBe(1);

    const back = await write('patch', `/products/${productId}/media/${plain!.id}`, {
      variantId: null,
    });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(back.body.data.variantId).toBeNull();
    expect(await usage(image.id, 'PRODUCT_VARIANT', variantId)).toBe(0);
    expect(await usage(image.id, 'PRODUCT', productId)).toBe(1);
    expect((await prisma.media.findUniqueOrThrow({ where: { id: image.id } })).usageCount).toBe(1);
  });

  it("reorders a gallery, and refuses an item that is not this product's", async () => {
    const [left] = await attached([{ mediaId: (await asset()).id, position: 10 }]);
    const [right] = await attached([{ mediaId: (await asset()).id, position: 11 }]);
    const [foreign] = (await attach([{ mediaId: (await asset()).id }], otherProductId).expect(201))
      .body.data as GalleryItem[];

    for (const id of [UNKNOWN_ID, foreign!.id]) {
      const refused = await write('patch', `/products/${productId}/media/reorder`, {
        items: [{ id, position: 77 }],
      });
      expect(refused.status).toBe(404);
      expect(refused.body.error).toMatchObject({ code: 'NOT_FOUND', details: { id } });
    }
    expect(
      (await prisma.productMedia.findUniqueOrThrow({ where: { id: foreign!.id } })).position,
    ).toBe(foreign!.position);
    expect(foreign!.position).not.toBe(77);

    const reordered = await write('patch', `/products/${productId}/media/reorder`, {
      items: [
        { id: left!.id, position: 31 },
        { id: right!.id, position: 30 },
      ],
    });
    expect(reordered.status, JSON.stringify(reordered.body)).toBe(200);
    const ours = (reordered.body.data as GalleryItem[]).filter((item) =>
      [left!.id, right!.id].includes(item.id),
    );
    expect(ours.map((item) => [item.id, item.position])).toEqual([
      [right!.id, 30],
      [left!.id, 31],
    ]);
  });

  it('detaches an item, dropping the usage row only once the product no longer shows the asset', async () => {
    const image = await asset();
    const [plain] = await attached([{ mediaId: image.id }]);
    const [perOption] = await attached([{ mediaId: image.id, attributeValueId: teakId }]);

    for (const [product, id] of [
      [productId, UNKNOWN_ID],
      [otherProductId, plain!.id],
    ]) {
      const missing = await write('delete', `/products/${product}/media/${id}`);
      expect(missing.status).toBe(404);
      expect(missing.body.error).toMatchObject({ code: 'NOT_FOUND', details: { id } });
    }

    const first = await write('delete', `/products/${productId}/media/${plain!.id}`);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(await prisma.productMedia.count({ where: { id: plain!.id } })).toBe(0);
    expect(await usage(image.id, 'PRODUCT', productId)).toBe(1);

    const last = await write('delete', `/products/${productId}/media/${perOption!.id}`);
    expect(last.status, JSON.stringify(last.body)).toBe(200);
    expect(await usage(image.id, 'PRODUCT', productId)).toBe(0);
    expect((await prisma.media.findUniqueOrThrow({ where: { id: image.id } })).usageCount).toBe(0);
    expect((await gallery()).some((item) => item.mediaId === image.id)).toBe(false);
  });

  it("drops an owner's usage row once none of its own rows shows the asset, whatever another owner keeps", async () => {
    const image = await asset();
    const [plain] = await attached([{ mediaId: image.id }]);
    const [perVariant] = await attached([{ mediaId: image.id, variantId }]);
    expect(await usage(image.id, 'PRODUCT', productId)).toBe(1);
    expect(await usage(image.id, 'PRODUCT_VARIANT', variantId)).toBe(1);

    // The variant no longer shows the asset; the product still does, through its own row.
    await write('delete', `/products/${productId}/media/${perVariant!.id}`).expect(200);
    expect(await usage(image.id, 'PRODUCT_VARIANT', variantId)).toBe(0);
    expect(await usage(image.id, 'PRODUCT', productId)).toBe(1);
    expect((await prisma.media.findUniqueOrThrow({ where: { id: image.id } })).usageCount).toBe(1);

    await write('delete', `/products/${productId}/media/${plain!.id}`).expect(200);
    // Nothing shows the asset any more, so nothing holds it.
    expect(await prisma.productMedia.count({ where: { mediaId: image.id } })).toBe(0);
    expect(await prisma.mediaUsage.count({ where: { mediaId: image.id } })).toBe(0);
    expect((await prisma.media.findUniqueOrThrow({ where: { id: image.id } })).usageCount).toBe(0);

    // The other way round: the product's own row goes first while the variant still shows it.
    const second = await asset();
    const [ownRow] = await attached([{ mediaId: second.id }]);
    const [variantRow] = await attached([{ mediaId: second.id, variantId }]);
    await write('delete', `/products/${productId}/media/${ownRow!.id}`).expect(200);
    expect(await usage(second.id, 'PRODUCT', productId)).toBe(0);
    expect(await usage(second.id, 'PRODUCT_VARIANT', variantId)).toBe(1);
    await write('delete', `/products/${productId}/media/${variantRow!.id}`).expect(200);
    expect(await prisma.mediaUsage.count({ where: { mediaId: second.id } })).toBe(0);
    expect((await prisma.media.findUniqueOrThrow({ where: { id: second.id } })).usageCount).toBe(0);
  });

  it('writes none of the images an attach lists when one of them is refused', async () => {
    const [current] = await attached([{ mediaId: (await asset()).id, role: 'PRIMARY' }]);
    const taken = await asset();
    await attached([{ mediaId: taken.id }]);
    const sheet = await asset({ kind: 'DOCUMENT' });
    const fresh = await asset();
    const before = await prisma.productMedia.count({ where: { productId } });

    // The first image is valid each time; the second is refused, on the field it is refused for.
    const refusals: [object, number, string, string][] = [
      [
        { mediaId: fresh.id, attributeValueId: UNKNOWN_ID },
        422,
        'VALIDATION_ERROR',
        'attributeValueId',
      ],
      [
        { mediaId: fresh.id, attributeValueId: largeId },
        422,
        'VALIDATION_ERROR',
        'attributeValueId',
      ],
      [{ mediaId: fresh.id, variantId: otherVariantId }, 422, 'VALIDATION_ERROR', 'variantId'],
      [{ mediaId: UNKNOWN_ID }, 404, 'NOT_FOUND', 'mediaId'],
      [{ mediaId: sheet.id, role: 'PRIMARY' }, 422, 'MEDIA_KIND_NOT_ALLOWED', 'role'],
      [{ mediaId: taken.id }, 409, 'CONFLICT', 'mediaId'],
      [{ mediaId: fresh.id }, 409, 'CONFLICT', 'mediaId'],
    ];
    for (const [second, status, code, field] of refusals) {
      const refused = await attach([{ mediaId: fresh.id, role: 'PRIMARY' }, second]);
      expect(refused.status, JSON.stringify(second)).toBe(status);
      expect(refused.body.error, JSON.stringify(second)).toMatchObject({
        code,
        details: { field: `items.1.${field}` },
      });
    }

    // Not even the valid first image was written, and the current PRIMARY kept its role.
    expect(await prisma.productMedia.count({ where: { productId } })).toBe(before);
    expect(await prisma.productMedia.count({ where: { mediaId: fresh.id } })).toBe(0);
    expect(await prisma.mediaUsage.count({ where: { mediaId: fresh.id } })).toBe(0);
    expect((await prisma.productMedia.findUniqueOrThrow({ where: { id: current!.id } })).role).toBe(
      'PRIMARY',
    );

    // The list without its refused image is written whole, in one go.
    const accepted = await attached([
      { mediaId: fresh.id, role: 'PRIMARY' },
      { mediaId: fresh.id, variantId },
    ]);
    expect(accepted.map((item) => [item.mediaId, item.role, item.variantId])).toEqual([
      [fresh.id, 'PRIMARY', null],
      [fresh.id, 'GALLERY', variantId],
    ]);
    expect(accepted[1]!.position).toBe(accepted[0]!.position + 1);
    expect((await prisma.productMedia.findUniqueOrThrow({ where: { id: current!.id } })).role).toBe(
      'GALLERY',
    );
    expect(await usage(fresh.id, 'PRODUCT', productId)).toBe(1);
    expect(await usage(fresh.id, 'PRODUCT_VARIANT', variantId)).toBe(1);
    expect((await prisma.media.findUniqueOrThrow({ where: { id: fresh.id } })).usageCount).toBe(2);
  });

  it('moves none of the items a reorder lists when one of them is refused', async () => {
    const [left] = await attached([{ mediaId: (await asset()).id, position: 12 }]);
    const [right] = await attached([{ mediaId: (await asset()).id, position: 13 }]);
    const [foreign] = (await attach([{ mediaId: (await asset()).id }], otherProductId).expect(201))
      .body.data as GalleryItem[];

    const refusals: request.Response[] = [];
    for (const id of [UNKNOWN_ID, foreign!.id]) {
      const refused = await write('patch', `/products/${productId}/media/reorder`, {
        items: [
          { id: left!.id, position: 40 },
          { id: right!.id, position: 41 },
          { id, position: 42 },
        ],
      });
      expect(refused.status).toBe(404);
      refusals.push(refused);
    }

    // Nothing moved: not the two items listed before the refused one, nor the other product's.
    const ours = (await gallery()).filter((item) => [left!.id, right!.id].includes(item.id));
    expect(ours.map((item) => [item.id, item.position])).toEqual([
      [left!.id, 12],
      [right!.id, 13],
    ]);
    expect(
      (await prisma.productMedia.findUniqueOrThrow({ where: { id: foreign!.id } })).position,
    ).toBe(foreign!.position);

    // Each refusal names the item it is about.
    expect(refusals.map((refused) => refused.body.error)).toEqual([
      expect.objectContaining({
        code: 'NOT_FOUND',
        details: { id: UNKNOWN_ID, field: 'items.2.id' },
      }),
      expect.objectContaining({
        code: 'NOT_FOUND',
        details: { id: foreign!.id, field: 'items.2.id' },
      }),
    ]);
  });

  it('refuses a reorder of more than 200 items on items, and moves nothing (A-261)', async () => {
    const [item] = await attached([{ mediaId: (await asset()).id, position: 14 }]);
    const list = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ id: item!.id, position: 100 + index }));

    const refused = await write('patch', `/products/${productId}/media/reorder`, {
      items: list(201),
    });
    expect(refused.status, JSON.stringify(refused.body)).toBe(422);
    expect(refused.body.error.code).toBe('VALIDATION_ERROR');
    expect(refused.body.error.details).toEqual([
      expect.objectContaining({ path: 'items', code: 'too_big', type: 'array', maximum: 200 }),
    ]);
    expect(
      (await prisma.productMedia.findUniqueOrThrow({ where: { id: item!.id } })).position,
    ).toBe(14);

    // The cap itself is a list the reorder takes: the last position given wins.
    const accepted = await write('patch', `/products/${productId}/media/reorder`, {
      items: list(200),
    });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(
      (await prisma.productMedia.findUniqueOrThrow({ where: { id: item!.id } })).position,
    ).toBe(299);
  });

  it('lets each kind of file fill exactly the roles shared names for it (BC-73)', async () => {
    const files: Record<MediaKind, { kind: MediaKind; mimeType: string }> = {
      IMAGE: { kind: 'IMAGE', mimeType: 'image/png' },
      VIDEO: { kind: 'VIDEO', mimeType: 'video/mp4' },
      DOCUMENT: { kind: 'DOCUMENT', mimeType: 'application/pdf' },
    };

    for (const kind of MEDIA_KINDS) {
      const allowed = MEDIA_ROLES_BY_KIND[kind];
      // G1: a kind with no role would only ever be refused, and prove nothing about the map.
      expect(allowed.length, kind).toBeGreaterThan(0);
      const [row] = await attached([{ mediaId: (await asset(files[kind])).id, role: allowed[0] }]);

      for (const role of MEDIA_ROLES) {
        const answer = await write('patch', `/products/${productId}/media/${row!.id}`, { role });
        if (allowed.includes(role)) {
          expect(answer.status, `${kind} as ${role}: ${JSON.stringify(answer.body)}`).toBe(200);
          continue;
        }
        expect(answer.status, `${kind} as ${role}`).toBe(422);
        expect(answer.body.error).toMatchObject({
          code: 'MEDIA_KIND_NOT_ALLOWED',
          details: { kind, role, allowedRoles: [...allowed], field: 'role' },
        });
      }
    }
  });
});
