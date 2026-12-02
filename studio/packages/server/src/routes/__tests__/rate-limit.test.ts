import { describe, expect, it } from 'vitest';
import { STORE_PROBE_RATE_LIMIT } from '../../limits.js';
import { buildTestAppWithContext } from '../../__tests__/build-test-app.js';
import { createRateLimiter } from '../rate-limit.js';

/**
 * #1410 OR19 — the routes that reach out to a store with a credential (a
 * connection test, a dataset preview, a copy preview, a table list, a schema
 * read) are rate-limited per owner, so one tab or script cannot hammer a remote
 * database through the server.
 */
describe('createRateLimiter', () => {
  it('allows max calls per window, then refuses until the window rolls over', () => {
    let now = 1_000;
    const limiter = createRateLimiter({ max: 2, windowMs: 10_000 }, () => now);
    expect(limiter.take('a')).toEqual({ allowed: true });
    expect(limiter.take('a')).toEqual({ allowed: true });
    expect(limiter.take('a')).toEqual({ allowed: false, retryAfterMs: 10_000 });
    now += 4_000;
    expect(limiter.take('a')).toEqual({ allowed: false, retryAfterMs: 6_000 });
    now += 6_000;
    expect(limiter.take('a')).toEqual({ allowed: true });
  });

  it('counts each key on its own', () => {
    const limiter = createRateLimiter({ max: 1, windowMs: 10_000 }, () => 0);
    expect(limiter.take('owner-a').allowed).toBe(true);
    expect(limiter.take('owner-a').allowed).toBe(false);
    expect(limiter.take('owner-b').allowed).toBe(true);
  });
});

describe('the saved-connection probe route is rate-limited', () => {
  it('answers 429 busy with Retry-After once the owner passes the limit', async () => {
    const { app } = await buildTestAppWithContext();
    try {
      const probe = () =>
        app.inject({ method: 'POST', url: '/api/connections/conn_none/test', payload: {} });
      // An unknown id is a 404, but each call still spends budget first.
      for (let i = 0; i < STORE_PROBE_RATE_LIMIT.max; i += 1) {
        expect((await probe()).statusCode).toBe(404);
      }
      const refused = await probe();
      expect(refused.statusCode).toBe(429);
      expect(refused.json()).toMatchObject({ error: 'busy' });
      expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    } finally {
      await app.close();
    }
  });
});

describe('store probe routes are rate-limited', () => {
  it('answers 429 busy with Retry-After once the owner passes the limit', async () => {
    const { app, tmpDir } = await buildTestAppWithContext();
    try {
      const probe = () =>
        app.inject({
          method: 'POST',
          url: '/api/connections/test',
          payload: { kind: 'fs', config: { roots: [tmpDir] } },
        });
      for (let i = 0; i < STORE_PROBE_RATE_LIMIT.max; i += 1) {
        expect((await probe()).statusCode).toBe(200);
      }
      const refused = await probe();
      expect(refused.statusCode).toBe(429);
      expect(refused.json()).toMatchObject({ error: 'busy' });
      const retryAfter = Number(refused.headers['retry-after']);
      expect(retryAfter).toBeGreaterThan(0);
      expect(retryAfter).toBeLessThanOrEqual(STORE_PROBE_RATE_LIMIT.windowMs / 1000);

      // The same budget covers the dataset reads that reach a store: a preview
      // is refused before its body is even read.
      const preview = await app.inject({
        method: 'POST',
        url: '/api/datasets/preview',
        payload: {},
      });
      expect(preview.statusCode).toBe(429);
    } finally {
      await app.close();
    }
  });
});
