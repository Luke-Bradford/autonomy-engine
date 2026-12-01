import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { CATALOG_VERSION, type NewTrigger } from '@autonomy-studio/shared';
import { createPipeline, createPipelineVersion, createTrigger } from '../../repo/index.js';
import { buildTestApp } from '../../__tests__/build-test-app.js';

/**
 * #1410 OR19 — `GET /api/triggers` is keyset-paginated like every other
 * owner-scoped list (`{ items, nextCursor }`), so one request no longer returns
 * every trigger the owner has.
 */
describe('GET /api/triggers pagination', () => {
  let app: FastifyInstance;
  const mine: string[] = [];

  function input(name: string, ownerId: string, pipelineVersionId: string): NewTrigger {
    return {
      ownerId,
      name,
      pipelineVersionId,
      params: {},
      mode: 'schedule',
      schedule: '0 2 * * *',
      webhook: null,
      concurrency: { policy: 'skip_if_running' },
      runWindows: null,
      enabled: false,
    };
  }

  beforeAll(async () => {
    app = await buildTestApp();
    const pipeline = createPipeline(app.db, { ownerId: 'local', name: 'For paging' });
    const version = createPipelineVersion(app.db, {
      pipelineId: pipeline.id,
      params: [],
      outputs: [],
      nodes: [],
      edges: [],
      catalogVersion: CATALOG_VERSION,
    });
    // Distinct `created_at` per row, so the order under test is not a tie on
    // the clock.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      for (let i = 0; i < 5; i++) {
        vi.setSystemTime(1_800_000_000_000 + i * 1000);
        mine.push(createTrigger(app.db, input(`t${String(i)}`, 'local', version.id)).id);
        createTrigger(app.db, input(`other${String(i)}`, 'someone-else', version.id));
      }
    } finally {
      vi.useRealTimers();
    }
  });

  afterAll(async () => {
    await app.close();
  });

  it('walks every one of the caller’s triggers, oldest first, a page at a time', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query: string = cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`;
      const res = await app.inject({ method: 'GET', url: `/api/triggers?limit=2${query}` });
      expect(res.statusCode).toBe(200);
      const body = res.json<{
        items: { id: string; ownerId: string }[];
        nextCursor: string | null;
      }>();
      expect(body.items.length).toBeLessThanOrEqual(2);
      for (const t of body.items) expect(t.ownerId).toBe('local');
      seen.push(...body.items.map((t) => t.id));
      cursor = body.nextCursor;
      pages += 1;
    } while (cursor !== null);
    expect(pages).toBe(3);
    expect(seen).toEqual(mine);
  });

  it('answers one bounded page by default', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/triggers' });
    const body = res.json<{ items: { id: string }[]; nextCursor: string | null }>();
    expect(body.items.map((t) => t.id)).toEqual(mine);
    expect(body.nextCursor).toBeNull();
  });

  it('refuses a malformed cursor with 400', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/triggers?cursor=not-a-cursor' });
    expect(res.statusCode).toBe(400);
  });
});
