import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  CATALOG_VERSION,
  PipelineVersionHistoryPageSchema,
  PipelineVersionSchema,
} from '@autonomy-studio/shared';
import { createPipeline, createPipelineVersion } from '../../repo/index.js';
import { buildTestApp } from '../../__tests__/build-test-app.js';

/**
 * #1410 OR19 — `GET /api/pipelines/:id/versions` answers a bounded page of
 * summaries (no doc), oldest first, keyed by version number. A whole doc comes
 * from `GET .../versions/:v`, or `.../versions/latest` for the head.
 */
describe('GET /api/pipelines/:id/versions — paged summaries (#1410 OR19)', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const doc = (pipelineId: string, nodeCount: number) => ({
    pipelineId,
    params: [{ name: 'topic', type: 'string' as const, required: true }],
    outputs: [],
    nodes: Array.from({ length: nodeCount }, (_, i) => ({
      id: `n${String(i)}`,
      type: 'fail',
      config: { message: 'x' },
      position: { x: 0, y: 0 },
    })),
    edges: [],
    catalogVersion: CATALOG_VERSION,
  });
  const get = (url: string) => app.inject({ method: 'GET', url });

  it('answers summaries with counts, never a doc', async () => {
    const p = createPipeline(app.db, { ownerId: 'local', name: 'P' });
    const v1 = createPipelineVersion(app.db, doc(p.id, 2));

    const res = await get(`/api/pipelines/${p.id}/versions`);
    expect(res.statusCode).toBe(200);
    const raw = res.json() as { items: Record<string, unknown>[] };
    expect(raw.items[0]).not.toHaveProperty('nodes');
    expect(raw.items[0]).not.toHaveProperty('edges');
    expect(PipelineVersionHistoryPageSchema.parse(res.json())).toEqual({
      items: [
        {
          id: v1.id,
          resourceId: v1.resourceId,
          pipelineId: p.id,
          version: 1,
          params: v1.params,
          createdAt: v1.createdAt,
          authorId: null,
          changeNote: null,
          nodeCount: 2,
          edgeCount: 0,
          containerCount: 0,
          outputCount: 0,
        },
      ],
      nextCursor: null,
    });
  });

  it('walks every version across pages, oldest first, and honours ?after', async () => {
    const p = createPipeline(app.db, { ownerId: 'local', name: 'P' });
    for (let i = 0; i < 5; i++) createPipelineVersion(app.db, doc(p.id, 1));

    const seen: number[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query: string = cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`;
      const res = await get(`/api/pipelines/${p.id}/versions?limit=2${query}`);
      expect(res.statusCode).toBe(200);
      const page = PipelineVersionHistoryPageSchema.parse(res.json());
      expect(page.items.length).toBeLessThanOrEqual(2);
      seen.push(...page.items.map((v) => v.version));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor !== null);
    expect(seen).toEqual([1, 2, 3, 4, 5]);
    expect(pages).toBe(3);

    const after = await get(`/api/pipelines/${p.id}/versions?after=3`);
    expect(
      PipelineVersionHistoryPageSchema.parse(after.json()).items.map((v) => v.version),
    ).toEqual([4, 5]);
  });

  it('refuses a malformed cursor and an over-limit page with a 400', async () => {
    const p = createPipeline(app.db, { ownerId: 'local', name: 'P' });
    expect((await get(`/api/pipelines/${p.id}/versions?cursor=nope`)).statusCode).toBe(400);
    expect((await get(`/api/pipelines/${p.id}/versions?limit=101`)).statusCode).toBe(400);
  });

  it('serves the head doc at /versions/latest, and 404 when there is none', async () => {
    const p = createPipeline(app.db, { ownerId: 'local', name: 'P' });
    expect((await get(`/api/pipelines/${p.id}/versions/latest`)).statusCode).toBe(404);
    createPipelineVersion(app.db, doc(p.id, 1));
    const v2 = createPipelineVersion(app.db, doc(p.id, 3));

    const res = await get(`/api/pipelines/${p.id}/versions/latest`);
    expect(res.statusCode).toBe(200);
    const head = PipelineVersionSchema.parse(res.json());
    expect(head.id).toBe(v2.id);
    expect(head.nodes).toHaveLength(3);
  });

  it("does not list another owner's versions", async () => {
    const p = createPipeline(app.db, { ownerId: 'someone-else', name: 'P' });
    createPipelineVersion(app.db, doc(p.id, 1));
    expect((await get(`/api/pipelines/${p.id}/versions`)).statusCode).toBe(404);
    expect((await get(`/api/pipelines/${p.id}/versions/latest`)).statusCode).toBe(404);
  });
});
