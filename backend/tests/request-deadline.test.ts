import { createServer, request as httpRequest, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import express from 'express';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app';
import { env } from '../src/config/env';
import { MockPaymentDriver, ProviderCallError } from '../src/drivers/payment';
import {
  ProviderError,
  ShiprocketShippingDriver,
  type ShippingHttpClient,
} from '../src/drivers/shipping';
import { createRequestDeadline } from '../src/middleware';
import { uploadMiddleware } from '../src/middleware/upload';
import { redirectService } from '../src/modules/storefront/redirect.service';
import {
  createStorefrontRevalidator,
  SECRET_HEADER,
} from '../src/services/storefrontRevalidation.service';
import {
  attemptSignal,
  ClientClosedError,
  currentDeadline,
  DeadlineExceededError,
  openDeadline,
  withDeadline,
  type Deadline,
} from '../src/utils/deadline';

/**
 * A-132 (S7) - every request runs under a deadline, and every outbound call takes it.
 *
 * The deadline lives in the request's async context: an outbound call deep in a driver reads it
 * with `currentDeadline()`. Its signal aborts at REQUEST_DEADLINE_MS, or as soon as the client goes
 * away before the answer; once answered, the request's deadline no longer bounds the work it left
 * running. Each outbound call cuts its own timeout to what the deadline leaves.
 */

const SECRET = 'x'.repeat(40);

/** Listens on a random loopback port; `stop` closes every socket. */
async function listen(handler: RequestListener): Promise<{
  url: string;
  stop: () => Promise<void>;
}> {
  const server: Server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    stop: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('every request runs under a deadline (A-132)', () => {
  it('gives an API request REQUEST_DEADLINE_MS, and releases it once answered', async () => {
    const app = createApp();
    let seen: { at: number; remaining: number } | null = null;
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => (openGate = resolve));
    let afterAnswer: Deadline | null | undefined;
    let continued!: () => void;
    const continuation = new Promise<void>((resolve) => (continued = resolve));

    vi.spyOn(redirectService, 'resolvePath').mockImplementation(async () => {
      const deadline = currentDeadline();
      seen = deadline ? { at: deadline.at, remaining: deadline.remainingMs() } : null;
      // Work the request leaves running: it resumes in the request's context after the answer.
      void gate.then(() => {
        afterAnswer = currentDeadline();
        continued();
      });
      return { type: 'NOT_FOUND' } as never;
    });

    const started = Date.now();
    const response = await request(app).get('/api/v1/catalog/resolve?path=/deadline-probe');
    expect(response.status, JSON.stringify(response.body)).toBe(200);

    expect(seen).not.toBeNull();
    expect(seen!.at).toBeGreaterThanOrEqual(started + env.REQUEST_DEADLINE_MS);
    expect(seen!.at).toBeLessThanOrEqual(Date.now() + env.REQUEST_DEADLINE_MS);
    expect(seen!.remaining).toBeGreaterThan(env.REQUEST_DEADLINE_MS - 5_000);

    openGate();
    await continuation;
    // G1: the continuation ran, and the answered request's deadline no longer bounds it.
    expect(afterAnswer).toBeNull();
  });

  it('aborts the signal at the deadline, and leaves the answer to the handler', async () => {
    const probe = express();
    probe.use(createRequestDeadline(150));
    probe.get('/wait', async (_req, res) => {
      const deadline = currentDeadline()!;
      await new Promise((resolve) =>
        deadline.signal.addEventListener('abort', resolve, { once: true }),
      );
      res.json({ reason: (deadline.signal.reason as Error).name });
    });

    const started = Date.now();
    const response = await request(probe).get('/wait');

    expect(response.status).toBe(200);
    expect(response.body.reason).toBe('TimeoutError');
    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('aborts the signal as soon as the client goes away before the answer', async () => {
    const probe = express();
    probe.use(createRequestDeadline(10_000));
    let reasonOf!: (reason: unknown) => void;
    const reason = new Promise<unknown>((resolve) => (reasonOf = resolve));
    let entered!: () => void;
    const inHandler = new Promise<void>((resolve) => (entered = resolve));
    probe.get('/hang', () => {
      const deadline = currentDeadline()!;
      deadline.signal.addEventListener('abort', () => reasonOf(deadline.signal.reason), {
        once: true,
      });
      entered();
    });
    const server = await listen(probe);

    try {
      const client = httpRequest(`${server.url}/hang`);
      client.on('error', () => undefined);
      client.end();
      await inHandler;

      const started = Date.now();
      client.destroy();

      expect(await reason).toBeInstanceOf(ClientClosedError);
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      await server.stop();
    }
  });

  it('keeps the deadline across a multipart upload', async () => {
    const probe = express();
    probe.use(createRequestDeadline(10_000));
    probe.post('/upload', uploadMiddleware.array('files'), (_req, res) => {
      res.json({ remaining: currentDeadline()?.remainingMs() ?? null });
    });

    const response = await request(probe)
      .post('/upload')
      .attach('files', Buffer.from('a,b\n1,2\n'), 'probe.csv');

    expect(response.status).toBe(200);
    expect(response.body.remaining).toBeGreaterThan(5_000);
  });

  it('cuts an outbound attempt to what the deadline leaves, and leaves it alone outside one', async () => {
    expect(currentDeadline()).toBeNull();
    expect(attemptSignal(10_000).timeoutMs).toBe(10_000);

    const started = Date.now();
    const reason = await withDeadline(200, async () => {
      const bounds = attemptSignal(10_000);
      expect(bounds.timeoutMs).toBeGreaterThan(0);
      expect(bounds.timeoutMs).toBeLessThanOrEqual(200);
      return new Promise<unknown>((resolve) =>
        bounds.signal.addEventListener('abort', () => resolve(bounds.signal.reason), {
          once: true,
        }),
      );
    });

    expect((reason as Error).name).toBe('TimeoutError');
    expect(Date.now() - started).toBeLessThan(1_500);
  });
});

describe('outbound calls take the deadline (A-132)', () => {
  let slow: { url: string; stop: () => Promise<void> };
  const received: string[][] = [];
  let delayMs = 2_000;

  beforeAll(async () => {
    slow = await listen((req, res) => {
      let raw = '';
      req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
      req.on('end', () => {
        if (req.headers[SECRET_HEADER] === SECRET) {
          received.push((JSON.parse(raw) as { tags: string[] }).tags);
        }
        setTimeout(() => {
          if (!res.destroyed) res.end('{}');
        }, delayMs);
      });
    });
  });

  afterAll(async () => {
    await slow.stop();
  });

  it('ends a storefront revalidation awaited inside a request at its deadline', async () => {
    delayMs = 2_000;
    const revalidator = createStorefrontRevalidator({
      url: `${slow.url}/_cw/revalidate`,
      secret: SECRET,
      delayMs: 1_000,
      timeoutMs: 3_000,
    });

    revalidator.request(['catalog']);
    const started = Date.now();
    await withDeadline(200, () => revalidator.flush());

    expect(Date.now() - started).toBeLessThan(1_500);
  });

  it('never cuts the batched revalidation short for the request that scheduled it', async () => {
    received.length = 0;
    delayMs = 150;
    const revalidator = createStorefrontRevalidator({
      url: `${slow.url}/_cw/revalidate`,
      secret: SECRET,
      delayMs: 100,
      timeoutMs: 3_000,
    });

    // The request asking for it has a 50 ms deadline that passes long before the batch is sent.
    const handle = openDeadline(50);
    handle.run(() => revalidator.request(['nav']));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(handle.deadline.signal.reason).toBeInstanceOf(DeadlineExceededError);
    await revalidator.flush();

    expect(received).toEqual([['nav']]);
  });

  it('ends a Shiprocket call at the deadline, and sends nothing more', async () => {
    const sent: string[] = [];
    const client: ShippingHttpClient = {
      request: (init) => {
        sent.push(init.url);
        if (init.url.endsWith('/auth/login')) {
          return Promise.resolve({ status: 200, body: { token: 'probe-token' } });
        }
        // Courier never answers: only its own timeout or the signal ends the wait.
        return new Promise((_resolve, reject) => {
          const timer = setTimeout(
            () => reject(Object.assign(new Error('timed out'), { name: 'AbortError' })),
            init.timeoutMs,
          );
          init.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(init.signal!.reason);
            },
            { once: true },
          );
        });
      },
    };
    const driver = new ShiprocketShippingDriver(client, {
      email: 'probe@example.com',
      password: 'probe-password',
      webhookToken: 'probe-token',
      baseUrl: 'http://shiprocket.invalid/v1/external',
    });

    const started = Date.now();
    const failure = await withDeadline(300, () => driver.trackByAwb('AWB0000001')).catch(
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(ProviderError);
    expect((failure as ProviderError).kind).toBe('TIMEOUT');
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(sent.filter((url) => url.includes('/courier/track/awb/'))).toHaveLength(1);
  });

  it('holds the mock payment provider to the same: nothing after the deadline, never past its budget', async () => {
    const mock = new MockPaymentDriver({ budgetMs: 5_000 });
    const order = await mock.createOrder({ amountPaise: 10_000, receipt: 'CW/DEADLINE/1' });

    // Out of time before the call: nothing reaches the provider, so it may be asked again.
    const late = await withDeadline(10, async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return mock.fetchOrder(order.providerOrderId).catch((error: unknown) => error);
    });
    expect(late).toBeInstanceOf(ProviderCallError);
    expect((late as ProviderCallError).outcome).toBe('RETRYABLE');

    // A provider that never answers: a read ends at the deadline, a write at the budget.
    mock.setScenario('unresponsive');
    let started = Date.now();
    const read = await withDeadline(200, () =>
      mock.fetchOrder(order.providerOrderId).catch((error: unknown) => error),
    );
    expect((read as ProviderCallError).outcome).toBe('RETRYABLE');
    expect(Date.now() - started).toBeLessThan(1_500);

    mock.setBudgetMs(150);
    started = Date.now();
    const write = await mock
      .createRefund('pay_DeadlineProbe01', { amountPaise: 1_000 })
      .catch((error: unknown) => error);
    expect((write as ProviderCallError).outcome).toBe('UNKNOWN');
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
    expect(Date.now() - started).toBeLessThan(1_500);
  });
});
