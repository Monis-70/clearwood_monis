import request from 'supertest';
import { describe, expect, it } from 'vitest';

import { createApp } from '../src/app';

const app = createApp();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

describe('error envelope (R3 / R4)', () => {
  it('returns the 404 envelope for an unknown route', async () => {
    const response = await request(app).get('/api/v1/this-route-does-not-exist');

    expect(response.status).toBe(404);
    expect(response.body).toStrictEqual({
      success: false,
      error: {
        code: 'NOT_FOUND',
        message: expect.stringContaining('/api/v1/this-route-does-not-exist'),
        details: null,
        traceId: expect.stringMatching(UUID),
      },
    });
  });

  it('returns 422 with per-issue details for an invalid query (R2)', async () => {
    const response = await request(app)
      .get('/api/v1/settings/public')
      .query({ group: 'NOT a valid group' });

    expect(response.status).toBe(422);
    expect(response.body.success).toBe(false);
    expect(response.body.error.code).toBe('VALIDATION_ERROR');
    expect(Array.isArray(response.body.error.details)).toBe(true);
    expect(response.body.error.details[0]).toMatchObject({ location: 'query', path: 'group' });
  });

  it('says the limit a too-long or too-short value broke, so a client never hard-codes it (S5)', async () => {
    const long = await request(app).get(`/api/v1/track/shipments/${'A'.repeat(61)}`);
    expect(long.status).toBe(422);
    expect(long.body.error.details[0]).toMatchObject({
      location: 'params',
      path: 'awb',
      code: 'too_big',
      type: 'string',
      maximum: 60,
      inclusive: true,
    });

    const short = await request(app).get('/api/v1/track/shipments/AB');
    expect(short.status).toBe(422);
    expect(short.body.error.details[0]).toMatchObject({
      path: 'awb',
      code: 'too_small',
      type: 'string',
      minimum: 3,
      inclusive: true,
    });
  });

  it('returns 400 for a malformed JSON body', async () => {
    const response = await request(app)
      .post('/api/v1/settings/public')
      .set('Content-Type', 'application/json')
      .send('{"broken":');

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('INVALID_JSON');
  });

  /** BC-47 sibling: a malformed `%` escape in a path is the caller's input, as R2 says: 422. */
  it('answers a path segment that is not valid percent-encoding with 422, never a 500', async () => {
    for (const path of [
      '/api/v1/track/shipments/%E0%A4%A',
      '/api/v1/catalog/products/%E0%A4%A/price',
      '/api/v1/shipping/serviceability/%ZZ',
    ]) {
      const response = await request(app).get(path);

      expect(response.status, path).toBe(422);
      expect(response.body.error, path).toMatchObject({
        code: 'VALIDATION_ERROR',
        details: [expect.objectContaining({ location: 'params', code: 'invalid_encoding' })],
      });
    }
  });

  /**
   * A-024 — every other way body-parser refuses a body is the client's doing too, yet each one
   * used to fall through to 500 INTERNAL_SERVER_ERROR, logged as a server fault.
   */
  describe("a body the parsers refuse is the client's error, never a 500", () => {
    it('answers a body that claims gzip but is not with 400 MALFORMED_BODY', async () => {
      const response = await request(app)
        .post('/api/v1/settings/public')
        .set('Content-Type', 'application/json')
        .set('Content-Encoding', 'gzip')
        .send('{"quantity":1}');

      expect(response.status).toBe(400);
      expect(response.body.error).toMatchObject({ code: 'MALFORMED_BODY', details: null });
    });

    it('answers a content encoding the parsers do not speak with 415', async () => {
      const response = await request(app)
        .post('/api/v1/settings/public')
        .set('Content-Type', 'application/json')
        .set('Content-Encoding', 'br')
        .send('{"quantity":1}');

      expect(response.status).toBe(415);
      expect(response.body.error).toMatchObject({
        code: 'UNSUPPORTED_CONTENT_ENCODING',
        details: { encoding: 'br' },
      });
    });

    it('answers a JSON body in a charset other than UTF with 415', async () => {
      const response = await request(app)
        .post('/api/v1/settings/public')
        .set('Content-Type', 'application/json; charset=latin1')
        .send('{"quantity":1}');

      expect(response.status).toBe(415);
      expect(response.body.error).toMatchObject({
        code: 'UNSUPPORTED_CHARSET',
        details: { charset: 'latin1' },
      });
    });

    it('answers a form with more fields than the parser takes with 413', async () => {
      const fields = Array.from({ length: 1_001 }, (_, index) => `f${index}=1`).join('&');

      const response = await request(app).post('/api/v1/settings/public').type('form').send(fields);

      expect(response.status).toBe(413);
      expect(response.body.error.code).toBe('PAYLOAD_TOO_LARGE');
    });
  });

  it('puts a traceId on every error response', async () => {
    const responses = await Promise.all([
      request(app).get('/nope'),
      request(app).get('/api/v1/nope'),
      request(app).get('/api/v1/settings/public').query({ group: '!!!' }),
    ]);

    for (const response of responses) {
      expect(response.body.success).toBe(false);
      expect(response.body.error.traceId).toMatch(UUID);
      expect(response.body.error).toHaveProperty('details');
      expect(response.headers['x-request-id']).toBe(response.body.error.traceId);
    }
  });

  it('reuses a caller-supplied x-request-id as the traceId', async () => {
    const supplied = 'trace-from-the-storefront-1234';
    const response = await request(app).get('/nope').set('x-request-id', supplied);

    expect(response.body.error.traceId).toBe(supplied);
    expect(response.headers['x-request-id']).toBe(supplied);
  });

  it('never leaks a stack trace', async () => {
    const response = await request(app).get('/api/v1/nope');
    expect(JSON.stringify(response.body)).not.toContain('at ');
  });
});
