import { randomUUID } from 'node:crypto';

import type { IdempotencyKey } from '@prisma/client';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { purgeExpiredIdempotencyKeys } from '../src/middleware/idempotency';
import { addressService } from '../src/modules/address/address.service';
import { idempotencyKeyRepository } from '../src/repositories/idempotencyKey.repository';
import { AppError } from '../src/utils/AppError';

/**
 * The Idempotency-Key ledger (`middleware/idempotency.ts`, PROJECT_CONTEXT §14), driven through a
 * customer write that carries it: `POST /me/addresses`, scope `address-create`.
 *
 * Concurrency is staged rather than raced: the first submit is parked inside the handler at a
 * gate, so its twin arrives at a known moment and every outcome below is deterministic. One
 * shopper and one key per test, so A-067 (keys are not scoped per principal) is never involved.
 */

const app = createApp();
const API = '/api/v1';
const SCOPE = 'address-create';
const WAIT = { timeout: 10_000, interval: 25 };

const ADDRESS = {
  fullName: 'Ledger Tester',
  phone: '919810000021',
  line1: '7 Ledger Lane',
  city: 'Mumbai',
  state: 'Maharashtra',
  stateCode: 'MH',
  pincode: '400001',
};

interface Shopper {
  id: string;
  authorization: string;
}

async function newShopper(): Promise<Shopper> {
  const response = await request(app)
    .post(`${API}/auth/register`)
    .send({
      name: 'Ledger Shopper',
      email: `ledger.${randomUUID()}@example.com`,
      password: 'Ledger-Teak-2026',
    });
  expect(response.status, JSON.stringify(response.body)).toBe(201);

  return {
    id: response.body.data.customer.id as string,
    authorization: `Bearer ${response.body.data.tokens.accessToken as string}`,
  };
}

const newKey = (): string => `address-${randomUUID()}`;

function saveAddress(shopper: Shopper, key: string, body: object = ADDRESS): request.Test {
  return request(app)
    .post(`${API}/me/addresses`)
    .set('Authorization', shopper.authorization)
    .set('Idempotency-Key', key)
    .send(body);
}

async function addressIds(shopper: Shopper): Promise<string[]> {
  const response = await request(app)
    .get(`${API}/me/addresses`)
    .set('Authorization', shopper.authorization);
  expect(response.status).toBe(200);
  return (response.body.data as { id: string }[]).map((address) => address.id);
}

const ledgerRow = (key: string): Promise<IdempotencyKey | null> =>
  prisma.idempotencyKey.findUnique({ where: { scope_key: { scope: SCOPE, key } } });

/** The outcome is written once the response is on the wire; wait for it instead of racing it. */
function settled(key: string): Promise<IdempotencyKey> {
  return vi.waitFor(async () => {
    const row = await ledgerRow(key);
    expect(row?.status).toBe('COMPLETED');
    return row!;
  }, WAIT);
}

function released(key: string): Promise<void> {
  return vi.waitFor(async () => {
    expect(await ledgerRow(key)).toBeNull();
  }, WAIT);
}

const gates: (() => void)[] = [];

/** Parks the next address save inside the handler until `release()`; its key stays IN_PROGRESS. */
function holdNextSave(outcome: 'succeed' | 'fail') {
  const original = addressService.create.bind(addressService);
  let arrive!: () => void;
  let release!: () => void;
  const inFlight = new Promise<void>((resolve) => (arrive = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  gates.push(release);

  const handler = vi
    .spyOn(addressService, 'create')
    .mockImplementationOnce(async (customerId, input) => {
      arrive();
      await gate;
      if (outcome === 'fail') {
        throw new AppError(503, 'SERVICE_UNAVAILABLE', 'The address book is unavailable');
      }
      return original(customerId, input);
    });

  return { handler, inFlight, release };
}

afterEach(() => {
  // A failed assertion must never leave a submit parked at its gate.
  gates.splice(0).forEach((release) => release());
  vi.restoreAllMocks();
});

describe('Idempotency-Key on POST /me/addresses', () => {
  it('refuses a key shorter than 8 or longer than 200 characters before doing any work', async () => {
    const shopper = await newShopper();

    for (const key of ['k'.repeat(7), 'k'.repeat(201)]) {
      const response = await saveAddress(shopper, key);

      expect(response.status).toBe(422);
      expect(response.body).toMatchObject({
        success: false,
        error: { code: 'VALIDATION_ERROR', details: { header: 'idempotency-key' } },
      });
      expect(await ledgerRow(key)).toBeNull();
    }
    expect(await addressIds(shopper)).toEqual([]);

    // Eight characters is long enough, and that key is recorded like any other.
    const shortest = randomUUID().slice(0, 8);
    const saved = await saveAddress(shopper, shortest);
    expect(saved.status).toBe(201);
    expect((await settled(shortest)).responseStatus).toBe(201);
  });

  it('lets go of the key when the request fails, so the corrected retry runs', async () => {
    const shopper = await newShopper();
    const key = newKey();

    const rejected = await saveAddress(shopper, key, { ...ADDRESS, pincode: '4000' });
    expect(rejected.status).toBe(422);
    expect(rejected.body.error.code).toBe('VALIDATION_ERROR');
    await released(key);

    const corrected = await saveAddress(shopper, key);
    expect(corrected.status).toBe(201);
    expect(corrected.headers['idempotent-replay']).toBeUndefined();
    expect(await addressIds(shopper)).toEqual([corrected.body.data.id]);

    // A success is kept: the same key with another payload is now a different request.
    await settled(key);
    const reused = await saveAddress(shopper, key, { ...ADDRESS, line1: '8 Ledger Lane' });
    expect(reused.status).toBe(409);
    expect(reused.body.error).toMatchObject({
      code: 'IDEMPOTENCY_KEY_REUSED',
      details: { key, scope: SCOPE },
    });
    expect(await addressIds(shopper)).toEqual([corrected.body.data.id]);
  });

  it('runs the request again once the stored outcome has expired', async () => {
    const shopper = await newShopper();
    const key = newKey();

    const first = await saveAddress(shopper, key);
    expect(first.status).toBe(201);
    const stored = await settled(key);

    // IDEMPOTENCY_TTL_HOURS later, as far as the ledger can tell.
    await prisma.idempotencyKey.update({
      where: { id: stored.id },
      data: { expiresAt: new Date(Date.now() - 1_000) },
    });

    const again = await saveAddress(shopper, key);
    expect(again.status).toBe(201);
    expect(again.headers['idempotent-replay']).toBeUndefined();
    expect(again.body.data.id).not.toBe(first.body.data.id);

    const renewed = await settled(key);
    expect(renewed.id).not.toBe(stored.id);
    expect(renewed.expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(await addressIds(shopper)).toHaveLength(2);
  });

  it('answers IDEMPOTENCY_IN_PROGRESS to a twin while the first submit runs, then replays it', async () => {
    const shopper = await newShopper();
    const key = newKey();
    const first = holdNextSave('succeed');

    const firstResponse = saveAddress(shopper, key).then((response) => response);
    await first.inFlight;

    // The twin waits for an outcome (two seconds by default) that cannot arrive yet.
    const twin = await saveAddress(shopper, key);
    expect(twin.status).toBe(409);
    expect(twin.body).toMatchObject({
      success: false,
      error: { code: 'IDEMPOTENCY_IN_PROGRESS', details: { key, scope: SCOPE } },
    });
    expect(first.handler).toHaveBeenCalledTimes(1);

    first.release();
    const done = await firstResponse;
    expect(done.status).toBe(201);
    await settled(key);

    const retry = await saveAddress(shopper, key);
    expect(retry.status).toBe(201);
    expect(retry.headers['idempotent-replay']).toBe('true');
    expect(retry.body.data.id).toBe(done.body.data.id);
    expect(first.handler).toHaveBeenCalledTimes(1);
    expect(await addressIds(shopper)).toEqual([done.body.data.id]);
  });

  it('tells a twin that lost the insert to a submit which then failed to start over (A-003)', async () => {
    const shopper = await newShopper();
    const key = newKey();
    const first = holdNextSave('fail');

    const firstResponse = saveAddress(shopper, key).then((response) => response);
    await first.inFlight;

    type Insert = typeof idempotencyKeyRepository.create;
    const insert: Insert = idempotencyKeyRepository.create.bind(idempotencyKeyRepository);

    // The twin read "no such key" a moment before the first submit inserted it...
    vi.spyOn(idempotencyKeyRepository, 'find').mockResolvedValueOnce(null);
    // ...and by the time its own insert has lost, the first submit has failed and let the key go.
    vi.spyOn(idempotencyKeyRepository, 'create').mockImplementationOnce((async (
      data: Parameters<Insert>[0],
    ) => {
      try {
        return await insert(data);
      } finally {
        first.release();
        await firstResponse;
        await released(key);
      }
    }) as unknown as Insert);

    const twin = await saveAddress(shopper, key);
    expect(twin.status).toBe(409);
    expect(twin.body.error).toMatchObject({
      code: 'IDEMPOTENCY_IN_PROGRESS',
      details: { key, scope: SCOPE },
    });

    const failed = await firstResponse;
    expect(failed.status).toBe(503);
    expect(first.handler).toHaveBeenCalledTimes(1);
    expect(await addressIds(shopper)).toEqual([]);

    // Nothing was stored, so the retry runs rather than replaying a failure.
    const retry = await saveAddress(shopper, key);
    expect(retry.status).toBe(201);
    expect(retry.headers['idempotent-replay']).toBeUndefined();
    expect(await addressIds(shopper)).toEqual([retry.body.data.id]);
  });

  it('answers IDEMPOTENCY_IN_PROGRESS when a twin that lost the insert cannot re-read the ledger', async () => {
    const shopper = await newShopper();
    const key = newKey();
    const first = holdNextSave('succeed');

    const firstResponse = saveAddress(shopper, key).then((response) => response);
    await first.inFlight;

    vi.spyOn(idempotencyKeyRepository, 'find')
      // the twin's read beat the first submit's insert...
      .mockResolvedValueOnce(null)
      // ...and after its own insert lost, the ledger did not answer.
      .mockRejectedValueOnce(new Error('ledger connection reset'));

    const twin = await saveAddress(shopper, key);
    expect(twin.status).toBe(409);
    expect(twin.body.error).toMatchObject({
      code: 'IDEMPOTENCY_IN_PROGRESS',
      details: { key, scope: SCOPE },
    });
    expect(first.handler).toHaveBeenCalledTimes(1);

    first.release();
    const done = await firstResponse;
    expect(done.status).toBe(201);
    await settled(key);

    const retry = await saveAddress(shopper, key);
    expect(retry.headers['idempotent-replay']).toBe('true');
    expect(retry.body.data.id).toBe(done.body.data.id);
    expect(await addressIds(shopper)).toEqual([done.body.data.id]);
  });

  it('still saves when the ledger cannot be reached, with nothing recorded to replay', async () => {
    const shopper = await newShopper();
    const key = newKey();
    vi.spyOn(idempotencyKeyRepository, 'find').mockRejectedValueOnce(
      new Error('ledger unreachable'),
    );

    const response = await saveAddress(shopper, key);

    expect(response.status).toBe(201);
    expect(response.body.data).toMatchObject({ line1: ADDRESS.line1, pincode: ADDRESS.pincode });
    expect(await addressIds(shopper)).toEqual([response.body.data.id]);
    expect(await ledgerRow(key)).toBeNull();
  });
});

describe('purgeExpiredIdempotencyKeys', () => {
  // No route or job calls the purge yet (A-114); this pins what it removes once one does.
  it('removes expired ledger rows and keeps live ones', async () => {
    const shopper = await newShopper();
    const [stale, live] = [newKey(), newKey()];

    expect((await saveAddress(shopper, stale)).status).toBe(201);
    expect((await saveAddress(shopper, live, { ...ADDRESS, label: 'Studio' })).status).toBe(201);
    const staleRow = await settled(stale);
    await settled(live);

    await prisma.idempotencyKey.update({
      where: { id: staleRow.id },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });
    const expired = await prisma.idempotencyKey.count({ where: { expiresAt: { lt: new Date() } } });
    expect(expired).toBeGreaterThanOrEqual(1);

    expect(await purgeExpiredIdempotencyKeys()).toBe(expired);
    expect(await ledgerRow(stale)).toBeNull();
    expect((await ledgerRow(live))?.status).toBe('COMPLETED');
  });
});
