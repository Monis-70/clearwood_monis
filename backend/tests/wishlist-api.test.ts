import request from 'supertest';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { DEFAULT_WISHLIST_ID } from '@shared/constants';

import { createApp } from '../src/app';
import { env } from '../src/config/env';
import { prisma } from '../src/config/prisma';
import { catalogEvents } from '../src/events/catalogEvents';
import { passwordService } from '../src/modules/auth/password.service';
import { wishlistRepository } from '../src/repositories/cart.repository';

/**
 * Wishlists beyond the default list: named lists, their limits, item edits, ownership, the guest
 * lists that fold into an account at sign-in, and the admin "most wished for" view.
 *
 * Everything is driven through the HTTP API the storefront and the admin use; every customer and
 * list is created here with a per-run tag, so the file depends on nothing but the seed catalog.
 */

const app = createApp();
const API = '/api/v1';
const ADMIN_PASSWORD = 'Rosewood-Teak-2026';
const CUSTOMER_PASSWORD = 'WishlistTester@2026';
const TAG = Math.random().toString(36).slice(2, 8);

/* ------------------------------------------------------------------ helpers */

interface Session {
  header: string;
  csrf: string;
  id: string;
}

interface WishlistItemBody {
  id: string;
  lineKey: string;
  productId: string;
  variantId: string | null;
  priority: string;
  note: string | null;
  position: number;
}

interface WishlistBody {
  id: string;
  name: string;
  isDefault: boolean;
  isPublic: boolean;
  shareToken: string | null;
  itemCount: number;
  items: WishlistItemBody[];
  version: number;
}

function cookiesOf(response: request.Response): string[] {
  const raw = response.headers['set-cookie'];
  return Array.isArray(raw) ? raw : raw ? [raw] : [];
}

function sessionFrom(response: request.Response, csrfCookie: string, id: string): Session {
  const cookies = cookiesOf(response);
  return {
    header: cookies.map((cookie) => cookie.split(';')[0]).join('; '),
    csrf:
      cookies
        .find((cookie) => cookie.startsWith(`${csrfCookie}=`))
        ?.split(';')[0]
        ?.split('=')[1] ?? '',
    id,
  };
}

async function admin(email: string, roleCode: string): Promise<Session> {
  const role = await prisma.role.findUniqueOrThrow({ where: { code: roleCode } });
  const user = await prisma.adminUser.upsert({
    where: { email },
    update: { status: 'ACTIVE', failedLoginCount: 0, lockedUntil: null, deletedAt: null },
    create: {
      email,
      name: `Wishlist ${roleCode}`,
      passwordHash: await passwordService.hash(ADMIN_PASSWORD),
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
    .send({ email, password: ADMIN_PASSWORD });
  expect(login.status).toBe(200);

  return sessionFrom(login, 'cw_adm_csrf', user.id);
}

async function customer(name: string): Promise<Session> {
  const email = `wishlist.${name}.${TAG}@example.com`;
  const row = await prisma.customer.create({
    data: {
      email,
      name: `Wishlist ${name}`,
      status: 'ACTIVE',
      passwordHash: await passwordService.hash(CUSTOMER_PASSWORD),
      emailVerifiedAt: new Date(),
    },
  });

  const login = await request(app)
    .post(`${API}/auth/login`)
    .send({ identifier: email, password: CUSTOMER_PASSWORD });
  expect(login.status).toBe(200);

  return sessionFrom(login, 'cw_cus_csrf', row.id);
}

function as(session: Session) {
  const withCsrf = (req: request.Test) =>
    req.set('Cookie', session.header).set('X-CSRF-Token', session.csrf);

  return {
    get: (url: string) => request(app).get(`${API}${url}`).set('Cookie', session.header),
    post: (url: string) => withCsrf(request(app).post(`${API}${url}`)),
    patch: (url: string) => withCsrf(request(app).patch(`${API}${url}`)),
    delete: (url: string) => withCsrf(request(app).delete(`${API}${url}`)),
  };
}

/** A guest browser: the signed cart cookie is what identifies its lists. */
class Guest {
  cookie = '';

  private capture(response: request.Response): request.Response {
    const cart = cookiesOf(response).find((value) => value.startsWith('cw_cart='));
    if (cart) this.cookie = cart.split(';')[0]!;
    return response;
  }

  private send(req: request.Test, body?: unknown): Promise<request.Response> {
    const withCookie = this.cookie ? req.set('Cookie', this.cookie) : req;
    return withCookie.send(body ?? {}).then((response) => this.capture(response));
  }

  get(url: string) {
    const req = request(app).get(`${API}${url}`);
    return (this.cookie ? req.set('Cookie', this.cookie) : req).then((response) =>
      this.capture(response),
    );
  }

  post(url: string, body?: unknown) {
    return this.send(request(app).post(`${API}${url}`), body);
  }

  patch(url: string, body?: unknown) {
    return this.send(request(app).patch(`${API}${url}`), body);
  }

  delete(url: string) {
    return this.send(request(app).delete(`${API}${url}`));
  }
}

interface ProductFixture {
  id: string;
  slug: string;
  name: string;
  sku: string;
  variantId: string;
}

async function product(slug: string): Promise<ProductFixture> {
  const row = await prisma.product.findUniqueOrThrow({
    where: { slug },
    include: { variants: { where: { deletedAt: null }, orderBy: { sku: 'asc' }, take: 1 } },
  });
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    sku: row.sku,
    variantId: row.variants[0]!.id,
  };
}

async function listsOf(session: Session): Promise<WishlistBody[]> {
  const lists = await as(session).get('/wishlists');
  expect(lists.status).toBe(200);
  return lists.body.data as WishlistBody[];
}

async function defaultListOf(session: Session): Promise<WishlistBody> {
  const found = (await listsOf(session)).find((list) => list.isDefault);
  expect(found).toBeDefined();
  return found!;
}

/**
 * Starts the default list the way a shopper does, by moving a cart line into it. A write, so the
 * test does not lean on `GET /wishlists` creating rows (AUDIT A-066 wants that read write-free).
 */
async function defaultListByMove(session: Session, item: ProductFixture): Promise<WishlistBody> {
  const added = await as(session)
    .post('/cart/items')
    .send({ productId: item.id, variantId: item.variantId, qty: 1 });
  expect(added.status, JSON.stringify(added.body)).toBe(201);
  const lineId = (added.body.data.lines as { id: string }[])[0]!.id;

  const moved = await as(session).post(`/cart/items/${lineId}/move-to-wishlist`).send({});
  expect(moved.status, JSON.stringify(moved.body)).toBe(200);
  expect(moved.body.data.lines).toStrictEqual([]);

  const fallback = await defaultListOf(session);
  expect(fallback.items.map((entry) => entry.productId)).toStrictEqual([item.id]);
  return fallback;
}

async function createList(session: Session, name: string): Promise<WishlistBody> {
  const created = await as(session).post('/wishlists').send({ name });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return created.body.data as WishlistBody;
}

let sofa: ProductFixture;
let table: ProductFixture;
let chair: ProductFixture;
let orderManager: Session;
let catalogManager: Session;

beforeAll(async () => {
  sofa = await product('kabir-3-seater-fabric-sofa');
  table = await product('ashoka-nesting-table-set');
  chair = await product('nilgiri-rocking-chair');
  orderManager = await admin(`wishlist.order.${TAG}@clearwood.local`, 'ORDER_MANAGER');
  catalogManager = await admin(`wishlist.catalog.${TAG}@clearwood.local`, 'CATALOG_MANAGER');
});

/* ------------------------------------------------------------ named lists */

describe('named wishlists', () => {
  it('creates a named list beside the default one and lists the default first', async () => {
    const shopper = await customer('named');
    const fallback = await defaultListByMove(shopper, table);

    const created = await as(shopper)
      .post('/wishlists')
      .send({ name: '  Bedroom ideas  ', isPublic: false });

    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      success: true,
      data: {
        name: 'Bedroom ideas',
        isDefault: false,
        isPublic: false,
        shareToken: null,
        itemCount: 0,
        items: [],
      },
    });

    const lists = await listsOf(shopper);
    expect(lists.map((list) => [list.id, list.isDefault])).toStrictEqual([
      [fallback.id, true],
      [created.body.data.id, false],
    ]);
    expect(lists[1]!.name).toBe('Bedroom ideas');
  });

  it('renames a list only against the version the shopper last saw', async () => {
    const shopper = await customer('rename');
    const list = await createList(shopper, 'Study corner');

    const renamed = await as(shopper)
      .patch(`/wishlists/${list.id}`)
      .send({ name: 'Study corner, final', version: list.version });
    expect(renamed.status).toBe(200);
    expect(renamed.body.data).toMatchObject({
      name: 'Study corner, final',
      isPublic: false,
      version: list.version + 1,
    });

    const published = await as(shopper)
      .patch(`/wishlists/${list.id}`)
      .send({ isPublic: true, version: list.version + 1 });
    expect(published.status).toBe(200);
    expect(published.body.data).toMatchObject({
      name: 'Study corner, final',
      isPublic: true,
      version: list.version + 2,
    });

    // A second tab still holding the first version loses, and is told which version is current.
    const stale = await as(shopper)
      .patch(`/wishlists/${list.id}`)
      .send({ name: 'Overwritten', version: list.version });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({
      success: false,
      error: {
        code: 'STALE_RESOURCE',
        details: { yourVersion: list.version, currentVersion: list.version + 2 },
      },
    });

    const lists = await listsOf(shopper);
    expect(lists.find((entry) => entry.id === list.id)!.name).toBe('Study corner, final');
  });

  it('lets one of two renames made from the same version through (A-092’s class)', async () => {
    const shopper = await customer('rename-race');
    const list = await createList(shopper, 'Hallway');

    // Both renames read the list, and check its version, before either writes.
    const real = wishlistRepository.findById.bind(wishlistRepository);
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
      setTimeout(resolve, 1_000);
    });
    vi.spyOn(wishlistRepository, 'findById').mockImplementation(async (id) => {
      const row = await real(id);
      if (arrived < 2) {
        arrived += 1;
        if (arrived === 2) release();
        await gate;
      }
      return row;
    });

    let answers: request.Response[];
    try {
      answers = await Promise.all(
        ['Hallway, left', 'Hallway, right'].map((name) =>
          as(shopper).patch(`/wishlists/${list.id}`).send({ name, version: list.version }),
        ),
      );
    } finally {
      vi.restoreAllMocks();
    }

    expect(arrived).toBe(2);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
    const landed = answers.find((answer) => answer.status === 200)!;
    const refused = answers.find((answer) => answer.status === 409)!;
    expect(refused.body.error).toMatchObject({
      code: 'STALE_RESOURCE',
      details: { yourVersion: list.version, currentVersion: list.version + 1 },
    });
    const stored = await prisma.wishlist.findUniqueOrThrow({ where: { id: list.id } });
    expect(stored).toMatchObject({ version: list.version + 1, name: landed.body.data.name });
    expect(['Hallway, left', 'Hallway, right']).toContain(stored.name);
  });

  it('answers one link to two shares of a list made at the same moment (A-096’s class)', async () => {
    const shopper = await customer('share-race');
    const list = await createList(shopper, 'Verandah');

    // Both shares read the list, with no link yet, before either stores one.
    const real = wishlistRepository.findById.bind(wishlistRepository);
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
      setTimeout(resolve, 1_000);
    });
    vi.spyOn(wishlistRepository, 'findById').mockImplementation(async (id) => {
      const row = await real(id);
      if (arrived < 2) {
        arrived += 1;
        if (arrived === 2) release();
        await gate;
      }
      return row;
    });

    let answers: request.Response[];
    try {
      answers = await Promise.all(
        [0, 1].map(() => as(shopper).post(`/wishlists/${list.id}/share`)),
      );
    } finally {
      vi.restoreAllMocks();
    }

    expect(arrived).toBe(2);
    for (const shared of answers) expect(shared.status, JSON.stringify(shared.body)).toBe(200);
    const tokens = answers.map((shared) => shared.body.data.shareToken as string);
    expect(tokens[0]!.length).toBeGreaterThanOrEqual(16);
    expect(tokens[1]).toBe(tokens[0]);
    expect((await prisma.wishlist.findUniqueOrThrow({ where: { id: list.id } })).shareToken).toBe(
      tokens[0],
    );
    expect((await request(app).get(`${API}/wishlists/shared/${tokens[0]}`)).status).toBe(200);
  });

  it('deletes a named list, revoking its share link, and refuses to delete the default', async () => {
    const shopper = await customer('delete');
    const fallback = await defaultListByMove(shopper, table);
    const list = await createList(shopper, 'Gift ideas');

    const shared = await as(shopper).post(`/wishlists/${list.id}/share`);
    const token = shared.body.data.shareToken as string;
    expect((await request(app).get(`${API}/wishlists/shared/${token}`)).status).toBe(200);

    const deleted = await as(shopper).delete(`/wishlists/${list.id}`);
    expect(deleted.status).toBe(200);
    expect(deleted.body).toMatchObject({ success: true, data: { deleted: true } });

    expect((await listsOf(shopper)).map((entry) => entry.id)).toStrictEqual([fallback.id]);
    expect((await request(app).get(`${API}/wishlists/shared/${token}`)).status).toBe(404);

    const row = await prisma.wishlist.findUniqueOrThrow({ where: { id: list.id } });
    expect(row.deletedAt).not.toBeNull();
    expect(row.shareToken).toBeNull();
    expect(row.isPublic).toBe(false);

    expect((await as(shopper).delete(`/wishlists/${list.id}`)).status).toBe(404);

    const refused = await as(shopper).delete(`/wishlists/${fallback.id}`);
    expect(refused.status).toBe(422);
    expect(refused.body.error.code).toBe('WISHLIST_DEFAULT');
    expect((await listsOf(shopper)).map((entry) => entry.id)).toStrictEqual([fallback.id]);
  });

  it('caps the number of lists a customer keeps, counting only lists not deleted', async () => {
    const shopper = await customer('cap');
    await createList(shopper, 'List 0');

    let last: WishlistBody | null = null;
    for (let count = (await listsOf(shopper)).length; count < env.WISHLIST_MAX_LISTS; count += 1) {
      last = await createList(shopper, `List ${count}`);
    }

    const over = await as(shopper).post('/wishlists').send({ name: 'One too many' });
    expect(over.status).toBe(422);
    expect(over.body).toMatchObject({
      success: false,
      error: { code: 'WISHLIST_LIMIT_REACHED', details: { max: env.WISHLIST_MAX_LISTS } },
    });
    expect((await listsOf(shopper)).length).toBe(env.WISHLIST_MAX_LISTS);

    expect((await as(shopper).delete(`/wishlists/${last!.id}`)).status).toBe(200);
    const again = await as(shopper).post('/wishlists').send({ name: 'Room again' });
    expect(again.status).toBe(201);
    expect(again.body.data.name).toBe('Room again');
  });

  it('keeps the list cap when two lists are created at the same moment (A-097)', async () => {
    const shopper = await customer('two-lists');
    for (let count = 0; count < env.WISHLIST_MAX_LISTS - 1; count += 1) {
      await createList(shopper, `List ${count}`);
    }

    // Both creates count the lists before either has made one. A create waiting on the other's
    // lock never arrives here, so the hold also gives up after a moment.
    const real = wishlistRepository.countLists.bind(wishlistRepository);
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
      setTimeout(resolve, 500);
    });
    vi.spyOn(wishlistRepository, 'countLists').mockImplementation(async (...args) => {
      arrived += 1;
      if (arrived === 2) release();
      await gate;
      return real(...args);
    });

    try {
      const answers = await Promise.all(
        ['Left wall', 'Right wall'].map((name) => as(shopper).post('/wishlists').send({ name })),
      );
      expect(answers.map((answer) => answer.status).sort()).toEqual([201, 422]);
      expect(answers.find((answer) => answer.status === 422)!.body.error).toMatchObject({
        code: 'WISHLIST_LIMIT_REACHED',
        details: { limit: env.WISHLIST_MAX_LISTS, field: 'lists' },
      });
    } finally {
      vi.restoreAllMocks();
    }
    expect(
      await prisma.wishlist.count({ where: { customerId: shopper.id, deletedAt: null } }),
    ).toBe(env.WISHLIST_MAX_LISTS);
  });
});

/* ------------------------------------------------------------------ items */

describe('wishlist items', () => {
  it('edits an item’s priority, note and position, then removes it', async () => {
    const shopper = await customer('items');
    const list = await createList(shopper, 'Living room');

    const added = await as(shopper)
      .post(`/wishlists/${list.id}/items`)
      .send({ slug: sofa.slug, variantId: sofa.variantId, priority: 'LOW', note: 'Maybe in grey' });
    expect(added.status).toBe(201);
    const item = (added.body.data as WishlistBody).items[0]!;
    expect(item).toMatchObject({ productId: sofa.id, priority: 'LOW', note: 'Maybe in grey' });

    const edited = await as(shopper)
      .patch(`/wishlists/${list.id}/items/${item.id}`)
      .send({ priority: 'HIGH', note: 'For the reading nook', position: 3 });
    expect(edited.status).toBe(200);
    expect((edited.body.data as WishlistBody).items[0]).toMatchObject({
      id: item.id,
      priority: 'HIGH',
      note: 'For the reading nook',
      position: 3,
    });

    // Clearing the note leaves the other fields alone.
    const cleared = await as(shopper)
      .patch(`/wishlists/${list.id}/items/${item.id}`)
      .send({ note: null });
    expect((cleared.body.data as WishlistBody).items[0]).toMatchObject({
      priority: 'HIGH',
      note: null,
      position: 3,
    });

    const removed = await as(shopper).delete(`/wishlists/${list.id}/items/${item.id}`);
    expect(removed.status).toBe(200);
    expect(removed.body.data).toMatchObject({ id: list.id, itemCount: 0, items: [] });
    expect((await prisma.wishlist.findUniqueOrThrow({ where: { id: list.id } })).itemCount).toBe(0);

    const missing = await as(shopper).delete(`/wishlists/${list.id}/items/${item.id}`);
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('NOT_FOUND');
    expect(
      (await as(shopper).patch(`/wishlists/${list.id}/items/${item.id}`).send({ priority: 'LOW' }))
        .status,
    ).toBe(404);
  });

  it('refuses another item once a list holds the maximum', async () => {
    const shopper = await customer('full');
    const list = await createList(shopper, 'Everything');

    // A list filled to the limit; adding hundreds one by one through the API would only be slower.
    await prisma.wishlistItem.createMany({
      data: Array.from({ length: env.WISHLIST_MAX_ITEMS }, (_, index) => ({
        wishlistId: list.id,
        productId: table.id,
        variantId: table.variantId,
        lineKey: `fill-${TAG}-${index}`,
        addedPricePaise: 100_000,
        position: index,
      })),
    });
    await wishlistRepository.recount(list.id);

    const refused = await as(shopper)
      .post(`/wishlists/${list.id}/items`)
      .send({ productId: sofa.id, variantId: sofa.variantId });
    expect(refused.status).toBe(422);
    expect(refused.body).toMatchObject({
      success: false,
      error: { code: 'WISHLIST_FULL', details: { max: env.WISHLIST_MAX_ITEMS } },
    });

    expect(await prisma.wishlistItem.count({ where: { wishlistId: list.id } })).toBe(
      env.WISHLIST_MAX_ITEMS,
    );
    expect(
      await prisma.wishlistItem.count({ where: { wishlistId: list.id, productId: sofa.id } }),
    ).toBe(0);
  });

  it('keeps the cap when two saves take the last place at the same moment (A-097)', async () => {
    const shopper = await customer('last-place');
    const list = await createList(shopper, 'One place left');
    // Not the chair: the admin stats test below counts who wished for it.
    const pouffe = await product('goli-pouffe');
    await prisma.wishlistItem.createMany({
      data: Array.from({ length: env.WISHLIST_MAX_ITEMS - 1 }, (_, index) => ({
        wishlistId: list.id,
        productId: table.id,
        variantId: table.variantId,
        lineKey: `last-${TAG}-${index}`,
        addedPricePaise: 100_000,
        position: index,
      })),
    });
    await wishlistRepository.recount(list.id);

    // Both saves reach the list's lock before either has written.
    const real = wishlistRepository.lock.bind(wishlistRepository);
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(wishlistRepository, 'lock').mockImplementation(async (id, tx) => {
      if (arrived < 2) {
        arrived += 1;
        if (arrived === 2) release();
        await gate;
      }
      return real(id, tx);
    });

    try {
      const answers = await Promise.all(
        [sofa, pouffe].map((item) =>
          as(shopper)
            .post(`/wishlists/${list.id}/items`)
            .send({ productId: item.id, variantId: item.variantId }),
        ),
      );
      expect(answers.map((answer) => answer.status).sort()).toEqual([201, 422]);
      expect(answers.find((answer) => answer.status === 422)!.body.error).toMatchObject({
        code: 'WISHLIST_FULL',
        details: { limit: env.WISHLIST_MAX_ITEMS, field: 'items' },
      });
    } finally {
      vi.restoreAllMocks();
    }
    expect(await prisma.wishlistItem.count({ where: { wishlistId: list.id } })).toBe(
      env.WISHLIST_MAX_ITEMS,
    );

    // A save of what the full list already holds takes no place.
    const held = await prisma.wishlistItem.findFirstOrThrow({
      where: { wishlistId: list.id, productId: { not: table.id } },
    });
    const again = await as(shopper)
      .post(`/wishlists/${list.id}/items`)
      .send({ productId: held.productId, variantId: held.variantId, note: 'Still keen' });
    expect(again.status, JSON.stringify(again.body)).toBe(201);
  });

  it('finds a saved item by its line key only within its own list', async () => {
    const shopper = await customer('linekey');
    const list = await createList(shopper, 'Keyed');
    const other = await createList(shopper, 'Elsewhere');

    const added = await as(shopper)
      .post(`/wishlists/${list.id}/items`)
      .send({ productId: table.id, variantId: table.variantId });
    const item = (added.body.data as WishlistBody).items[0]!;

    const found = await wishlistRepository.findItemByKey(list.id, item.lineKey);
    expect(found).toMatchObject({ id: item.id, wishlistId: list.id, productId: table.id });
    expect(await wishlistRepository.findItemByKey(other.id, item.lineKey)).toBeNull();
  });

  it('saves ten simultaneous saves of one product once, answering each with 201 (A-096)', async () => {
    const shopper = await customer('hearts');
    const list = await createList(shopper, 'Tapped twice');
    const pouffe = await product('goli-pouffe');

    const answers = await Promise.all(
      Array.from({ length: 10 }, () =>
        as(shopper)
          .post(`/wishlists/${list.id}/items`)
          .send({ productId: pouffe.id, variantId: pouffe.variantId }),
      ),
    );

    expect(
      answers.map((answer) => answer.status),
      JSON.stringify(answers.find((answer) => answer.status !== 201)?.body ?? null),
    ).toEqual(Array.from({ length: 10 }, () => 201));
    const rows = await prisma.wishlistItem.findMany({ where: { wishlistId: list.id } });
    expect(rows.map((row) => row.productId)).toEqual([pouffe.id]);
    expect((await prisma.wishlist.findUniqueOrThrow({ where: { id: list.id } })).itemCount).toBe(1);
  });
});

/* -------------------------------------------------------------- ownership */

describe('wishlist ownership', () => {
  it('answers 404 to every write on somebody else’s list and leaves it untouched', async () => {
    const owner = await customer('owner');
    const stranger = await customer('stranger');
    const list = await createList(owner, 'Mine');
    const added = await as(owner)
      .post(`/wishlists/${list.id}/items`)
      .send({ productId: table.id, variantId: table.variantId, note: 'keep' });
    const item = (added.body.data as WishlistBody).items[0]!;

    const attempts = [
      as(stranger).patch(`/wishlists/${list.id}`).send({ name: 'Taken', version: 1 }),
      as(stranger).delete(`/wishlists/${list.id}`),
      as(stranger).post(`/wishlists/${list.id}/items`).send({ productId: sofa.id }),
      as(stranger).patch(`/wishlists/${list.id}/items/${item.id}`).send({ note: 'mine now' }),
      as(stranger).delete(`/wishlists/${list.id}/items/${item.id}`),
      request(app).delete(`${API}/wishlists/${list.id}`),
    ];

    for (const response of await Promise.all(attempts)) {
      expect(response.status).toBe(404);
      expect(response.body).toMatchObject({ success: false, error: { code: 'NOT_FOUND' } });
    }

    const lists = (await as(owner).get('/wishlists')).body.data as WishlistBody[];
    const mine = lists.find((entry) => entry.id === list.id)!;
    expect(mine.name).toBe('Mine');
    expect(mine.items).toHaveLength(1);
    expect(mine.items[0]).toMatchObject({ id: item.id, note: 'keep' });
  });

  it('ties a guest’s list to its cookie, so another browser cannot touch it', async () => {
    const guest = new Guest();
    const created = await guest.post('/wishlists', { name: 'Guest picks' });
    expect(created.status).toBe(201);
    expect(guest.cookie).not.toBe('');
    const list = created.body.data as WishlistBody;

    const otherBrowser = new Guest();
    const intruder = await otherBrowser.patch(`/wishlists/${list.id}`, {
      name: 'Hijacked',
      version: list.version,
    });
    expect(intruder.status).toBe(404);

    const renamed = await guest.patch(`/wishlists/${list.id}`, {
      name: 'Guest picks, sorted',
      version: list.version,
    });
    expect(renamed.status).toBe(200);
    expect(renamed.body.data.name).toBe('Guest picks, sorted');
  });
});

/* ------------------------------------------------------------ sign-in merge */

describe('guest lists at sign-in', () => {
  it('moves a guest’s saved items into the account’s default list and retires the guest list', async () => {
    const guest = new Guest();
    const created = await guest.post('/wishlists', { name: 'Before signing in' });
    const guestList = created.body.data as WishlistBody;
    const added = await guest.post(`/wishlists/${guestList.id}/items`, {
      productId: table.id,
      variantId: table.variantId,
      priority: 'HIGH',
    });
    expect(added.status).toBe(201);

    const shopper = await customer('merge');
    const merged = await request(app)
      .post(`${API}/cart/merge`)
      .set('Cookie', `${shopper.header}; ${guest.cookie}`)
      .set('X-CSRF-Token', shopper.csrf)
      .send({});

    expect(merged.status).toBe(200);
    expect(merged.body).toMatchObject({ success: true, data: { wishlistItemsMoved: 1 } });

    const target = await defaultListOf(shopper);
    expect(target.items).toHaveLength(1);
    expect(target.items[0]).toMatchObject({ productId: table.id, priority: 'HIGH' });
    expect(target.itemCount).toBe(1);

    const retired = await prisma.wishlist.findUniqueOrThrow({ where: { id: guestList.id } });
    expect(retired.deletedAt).not.toBeNull();
  });
});

/* ------------------------------------------------------------------ admin */

describe('admin wishlist stats', () => {
  it('ranks the most-wished-for products with their names and counts', async () => {
    const shoppers = [await customer('fan1'), await customer('fan2'), await customer('fan3')];
    for (const shopper of shoppers) {
      const list = await createList(shopper, 'Favourites');
      const added = await as(shopper)
        .post(`/wishlists/${list.id}/items`)
        .send({ productId: chair.id, variantId: chair.variantId });
      expect(added.status).toBe(201);
    }

    const stats = await as(orderManager).get('/admin/wishlists/stats');
    expect(stats.status).toBe(200);
    expect(stats.body.success).toBe(true);

    const ranked = stats.body.data.mostWishlisted as {
      productId: string;
      name: string;
      sku: string;
      count: number;
    }[];
    expect(ranked).toContainEqual({
      productId: chair.id,
      name: chair.name,
      sku: chair.sku,
      count: shoppers.length,
    });
    const counts = ranked.map((row) => row.count);
    expect(counts).toStrictEqual([...counts].sort((a, b) => b - a));
    expect(stats.body.data.totals.items).toBeGreaterThanOrEqual(shoppers.length);
  });

  it('is withheld from an admin without customer access', async () => {
    const refused = await as(catalogManager).get('/admin/wishlists/stats');
    expect(refused.status).toBe(403);
    expect(refused.body.success).toBe(false);
  });

  it('counts only what live lists hold: a list merged at sign-in or deleted counts nothing (A-168)', async () => {
    type Stats = {
      mostWishlisted: { productId: string; name: string; sku: string; count: number }[];
      priceDropCandidates: { productId: string; watchers: number }[];
      totals: { lists: number; items: number };
    };
    const stats = async (): Promise<Stats> => {
      const read = await as(orderManager).get('/admin/wishlists/stats');
      expect(read.status).toBe(200);
      return read.body.data as Stats;
    };
    const bench = await product('vani-dining-bench');
    const save = { productId: bench.id, variantId: bench.variantId };
    const before = await stats();

    for (const name of ['bench1', 'bench2', 'bench3', 'bench4']) {
      const shopper = await customer(name);
      const list = await createList(shopper, 'Bench');
      expect((await as(shopper).post(`/wishlists/${list.id}/items`).send(save)).status).toBe(201);
    }
    // A guest saves it and signs in: the item moves into the account's list, the guest's is deleted.
    const guest = new Guest();
    const guestList = (await guest.post('/wishlists', { name: 'As a guest' })).body
      .data as WishlistBody;
    expect((await guest.post(`/wishlists/${guestList.id}/items`, save)).status).toBe(201);
    const signedIn = await customer('bench5');
    const merged = await request(app)
      .post(`${API}/cart/merge`)
      .set('Cookie', `${signedIn.header}; ${guest.cookie}`)
      .set('X-CSRF-Token', signedIn.csrf)
      .send({});
    expect(merged.body.data).toMatchObject({ wishlistItemsMoved: 1 });
    // Another shopper deletes the list that held it.
    const leaver = await customer('bench6');
    const gone = await createList(leaver, 'Gone');
    expect((await as(leaver).post(`/wishlists/${gone.id}/items`).send(save)).status).toBe(201);
    expect((await as(leaver).delete(`/wishlists/${gone.id}`)).status).toBe(200);

    const after = await stats();
    expect(after.mostWishlisted).toContainEqual({
      productId: bench.id,
      name: bench.name,
      sku: bench.sku,
      count: 5,
    });
    expect(after.totals.items - before.totals.items).toBe(5);
    expect(after.totals.lists - before.totals.lists).toBe(5);

    // A price drop is watched by live lists only.
    const stool = await product('taal-bar-stool');
    for (const deletedAt of [null, new Date()]) {
      await prisma.wishlist.create({
        data: {
          sessionId: `a168-${TAG}-${deletedAt ? 'gone' : 'live'}`,
          name: 'Stool',
          itemCount: 1,
          deletedAt,
          items: {
            create: {
              lineKey: `a168-${TAG}-${deletedAt ? 'gone' : 'live'}`,
              productId: stool.id,
              variantId: stool.variantId,
              addedPricePaise: 1_000_000_000,
              lastSeenPricePaise: 1_000_000_000,
            },
          },
        },
      });
    }
    const drops = (await stats()).priceDropCandidates;
    expect(drops.find((row) => row.productId === stool.id)).toMatchObject({ watchers: 1 });
  });
});

/* -------------------------------------------------------- product counter */

describe('the product wishlist counter (A-129)', () => {
  it('counts each item saved on a live list once, whatever the shopper does to it', async () => {
    const shopper = await customer('counter');
    const live = () =>
      prisma.wishlistItem.count({ where: { productId: sofa.id, wishlist: { deletedAt: null } } });
    const counted = async () => {
      await catalogEvents.settled();
      const stat = await prisma.productStat.findUnique({ where: { productId: sofa.id } });
      return stat?.wishlistCount ?? 0;
    };
    const save = (listId: string) =>
      as(shopper)
        .post(`/wishlists/${listId}/items`)
        .send({ productId: sofa.id, variantId: sofa.variantId });
    await catalogEvents.settled();
    const base = await live();

    const first = await createList(shopper, 'Counter one');
    const saved = await save(first.id);
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    expect(await live()).toBe(base + 1);
    expect(await counted()).toBe(base + 1);

    // Saving the same item again changes nothing.
    expect((await save(first.id)).status).toBe(201);
    expect(await live()).toBe(base + 1);
    expect(await counted()).toBe(base + 1);

    const second = await createList(shopper, 'Counter two');
    expect((await save(second.id)).status).toBe(201);
    expect(await live()).toBe(base + 2);
    expect(await counted()).toBe(base + 2);

    // A deleted list no longer counts (A-168, for this counter).
    expect((await as(shopper).delete(`/wishlists/${second.id}`)).status).toBe(200);
    expect(await live()).toBe(base + 1);
    expect(await counted()).toBe(base + 1);

    // Moving the item to the cart takes it off its list, and off the count.
    const itemId = (saved.body.data as WishlistBody).items[0]!.id;
    const moved = await as(shopper)
      .post(`/wishlists/${first.id}/items/${itemId}/move-to-cart`)
      .send({ qty: 1, removeFromList: true });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(await live()).toBe(base);
    expect(await counted()).toBe(base);
  });
});

/* ----------------------------------------------------- A-201: a read stores no list */

describe('a read stores no list (A-201)', () => {
  const EMPTY_DEFAULT: WishlistBody = {
    id: DEFAULT_WISHLIST_ID,
    name: 'My Wishlist',
    isDefault: true,
    isPublic: false,
    shareToken: null,
    itemCount: 0,
    items: [],
    version: 0,
  };

  it('answers a cookieless GET /wishlists with an empty default list and stores nothing', async () => {
    const before = await prisma.wishlist.count();

    for (let call = 0; call < 3; call += 1) {
      const read = await request(app).get(`${API}/wishlists`);
      expect(read.status, JSON.stringify(read.body)).toBe(200);
      expect(read.body.data).toEqual([EMPTY_DEFAULT]);
    }
    expect(await prisma.wishlist.count()).toBe(before);
  });

  it('answers a customer with no list the same, and stores nothing', async () => {
    const shopper = await customer('virtual');

    expect(await listsOf(shopper)).toEqual([EMPTY_DEFAULT]);
    expect(await prisma.wishlist.count({ where: { customerId: shopper.id } })).toBe(0);
  });

  it('creates the default list on the first save to it, and answers it under its own id', async () => {
    const guest = new Guest();
    const [shown] = (await guest.get('/wishlists')).body.data as WishlistBody[];

    const saved = await guest.post(`/wishlists/${shown!.id}/items`, {
      productId: table.id,
      variantId: table.variantId,
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    const list = saved.body.data as WishlistBody;
    expect(list).toMatchObject({ isDefault: true, itemCount: 1 });
    expect(list.id).not.toBe(DEFAULT_WISHLIST_ID);

    // The alias goes on naming it, and the next read lists it under its own id.
    const again = await guest.post(`/wishlists/${DEFAULT_WISHLIST_ID}/items`, {
      productId: sofa.id,
      variantId: sofa.variantId,
    });
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(again.body.data).toMatchObject({ id: list.id, itemCount: 2 });
    const lists = (await guest.get('/wishlists')).body.data as WishlistBody[];
    expect(lists.map((entry) => entry.id)).toEqual([list.id]);
  });

  it('stores no list for a first save or a rename that is refused', async () => {
    const shopper = await customer('refused-first');

    const unknown = await as(shopper)
      .post(`/wishlists/${DEFAULT_WISHLIST_ID}/items`)
      .send({ productId: 'cnothingbythisid000000000' });
    expect(unknown.status, JSON.stringify(unknown.body)).toBe(404);
    const stale = await as(shopper)
      .patch(`/wishlists/${DEFAULT_WISHLIST_ID}`)
      .send({ name: 'Renamed', version: 3 });
    expect(stale.status, JSON.stringify(stale.body)).toBe(409);
    expect(stale.body.error.details).toEqual({ yourVersion: 3, currentVersion: 0 });

    expect(await prisma.wishlist.count({ where: { customerId: shopper.id } })).toBe(0);
  });

  it('creates one default list when first saves arrive at the same moment', async () => {
    const shopper = await customer('first-saves');

    // Every save looks for the shopper's lists before any of them creates one.
    const real = wishlistRepository.findForOwner.bind(wishlistRepository);
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(wishlistRepository, 'findForOwner').mockImplementation(async (owner) => {
      const rows = await real(owner);
      if (arrived < 3) {
        arrived += 1;
        if (arrived === 3) release();
        await gate;
      }
      return rows;
    });

    try {
      const answers = await Promise.all(
        [table, sofa, chair].map((item) =>
          as(shopper)
            .post(`/wishlists/${DEFAULT_WISHLIST_ID}/items`)
            .send({ productId: item.id, variantId: item.variantId }),
        ),
      );
      expect(
        answers.map((answer) => answer.status),
        JSON.stringify(answers.map((answer) => answer.body.error ?? null)),
      ).toEqual([201, 201, 201]);
    } finally {
      vi.restoreAllMocks();
    }

    const rows = await prisma.wishlist.findMany({
      where: { customerId: shopper.id },
      include: { items: true },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.items.map((item) => item.productId).sort()).toEqual(
      [table.id, sofa.id, chair.id].sort(),
    );
  });

  it('writes a guest’s cookie on a read only while the read stands for the session (A-202)', async () => {
    const guestCookie = (response: request.Response) =>
      cookiesOf(response).some((value) => value.startsWith('cw_cart='));
    const guest = new Guest();

    // A first visit has nothing stored that a cookie could outlive: the read starts the session.
    const first = await guest.get('/wishlists');
    expect(first.status).toBe(200);
    expect(guestCookie(first)).toBe(true);

    // A session that keeps no list: the read stores and records nothing, so it renews nothing.
    const again = await guest.get('/wishlists');
    expect(again.body.data).toEqual([EMPTY_DEFAULT]);
    expect(guestCookie(again)).toBe(false);

    // Once the session keeps a list, reading it is the session's activity (its visit recorded).
    const saved = await guest.post(`/wishlists/${DEFAULT_WISHLIST_ID}/items`, {
      productId: table.id,
      variantId: table.variantId,
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    expect(guestCookie(await guest.get('/wishlists'))).toBe(true);
  });
});
