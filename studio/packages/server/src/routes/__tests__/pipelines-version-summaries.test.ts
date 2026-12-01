import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { CATALOG_VERSION, PipelineVersionSummariesResponseSchema } from '@autonomy-studio/shared';
import { createPipeline, createPipelineVersion } from '../../repo/index.js';
import { buildTestApp } from '../../__tests__/build-test-app.js';

/**
 * #1410 OR19 — `GET /api/pipelines/version-summaries`: every saved version of
 * every live pipeline in ONE read, without the docs, in place of the web's
 * per-pipeline N+1 (`listAllPipelineVersions`). And `GET .../versions/:v`, the
 * one place a picker fetches a whole doc.
 */
describe('GET /api/pipelines/version-summaries (#1410 OR19)', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const doc = (pipelineId: string, param = 'topic') => ({
    pipelineId,
    params: [{ name: param, type: 'string' as const, required: true }],
    outputs: [],
    nodes: [],
    edges: [],
    catalogVersion: CATALOG_VERSION,
  });
  const summaries = async () => {
    const res = await app.inject({ method: 'GET', url: '/api/pipelines/version-summaries' });
    expect(res.statusCode).toBe(200);
    return PipelineVersionSummariesResponseSchema.parse(res.json()).items;
  };
  /** Runs `make` with the clock fixed at `ms`, so a row's createdAt is set, not timed. */
  const madeAt = <T>(ms: number, make: () => T): T => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(ms);
      return make();
    } finally {
      vi.useRealTimers();
    }
  };

  it('lists every saved version of every pipeline, in list order then by number, without docs', async () => {
    // The list orders pipelines by createdAt, then by their random id. Made
    // back to back, A and B can share a millisecond and the id decides, so
    // stamp B a millisecond after A (#1879).
    const t0 = Date.now();
    const a = madeAt(t0, () => createPipeline(app.db, { ownerId: 'local', name: 'A' }));
    const b = madeAt(t0 + 1, () => createPipeline(app.db, { ownerId: 'local', name: 'B' }));
    const a1 = createPipelineVersion(app.db, doc(a.id, 'x'));
    const b1 = createPipelineVersion(app.db, doc(b.id));
    const a2 = createPipelineVersion(app.db, doc(a.id, 'y'));

    const res = await app.inject({ method: 'GET', url: '/api/pipelines/version-summaries' });
    const raw = (res.json() as { items: { version: Record<string, unknown> }[] }).items;
    for (const item of raw) {
      expect(item.version).not.toHaveProperty('nodes');
      expect(item.version).not.toHaveProperty('edges');
    }
    expect(await summaries()).toEqual([
      {
        pipeline: { id: a.id, name: 'A' },
        version: {
          id: a1.id,
          pipelineId: a.id,
          version: 1,
          params: a1.params,
          createdAt: a1.createdAt,
        },
      },
      {
        pipeline: { id: a.id, name: 'A' },
        version: {
          id: a2.id,
          pipelineId: a.id,
          version: 2,
          params: a2.params,
          createdAt: a2.createdAt,
        },
      },
      {
        pipeline: { id: b.id, name: 'B' },
        version: {
          id: b1.id,
          pipelineId: b.id,
          version: 1,
          params: b1.params,
          createdAt: b1.createdAt,
        },
      },
    ]);
  });

  it('leaves out Debug versions, archived pipelines and pipelines with no saved version', async () => {
    const live = createPipeline(app.db, { ownerId: 'local', name: 'Live' });
    const gone = createPipeline(app.db, { ownerId: 'local', name: 'Gone' });
    createPipeline(app.db, { ownerId: 'local', name: 'Empty' });
    const saved = createPipelineVersion(app.db, doc(live.id));
    createPipelineVersion(app.db, doc(live.id), { debug: true });
    createPipelineVersion(app.db, doc(gone.id));
    expect(
      (await app.inject({ method: 'POST', url: `/api/pipelines/${gone.id}/archive` })).statusCode,
    ).toBe(200);
    expect((await summaries()).map((s) => s.version.id)).toEqual([saved.id]);
  });

  it("is owner-scoped: another owner's versions never show", async () => {
    const mine = createPipeline(app.db, { ownerId: 'local', name: 'Mine' });
    const theirs = createPipeline(app.db, { ownerId: 'other', name: 'Theirs' });
    const v = createPipelineVersion(app.db, doc(mine.id));
    createPipelineVersion(app.db, doc(theirs.id));
    expect((await summaries()).map((s) => s.version.id)).toEqual([v.id]);
  });
});

describe('GET /api/pipelines/:id/versions/:v (#1410 OR19)', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const doc = (pipelineId: string) => ({
    pipelineId,
    params: [],
    outputs: [],
    nodes: [],
    edges: [],
    catalogVersion: CATALOG_VERSION,
  });

  it('answers the one saved version with its doc; a Debug number or a non-number is 404', async () => {
    const p = createPipeline(app.db, { ownerId: 'local', name: 'P' });
    createPipelineVersion(app.db, doc(p.id));
    const v2 = createPipelineVersion(app.db, doc(p.id));
    // Debug versions number 1, 2, 3 in their own sequence; v3 is not saved.
    for (let i = 0; i < 3; i++) createPipelineVersion(app.db, doc(p.id), { debug: true });

    const res = await app.inject({ method: 'GET', url: `/api/pipelines/${p.id}/versions/2` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: v2.id, version: 2, nodes: [], edges: [] });
    for (const v of ['3', 'x', '1.5']) {
      const miss = await app.inject({ method: 'GET', url: `/api/pipelines/${p.id}/versions/${v}` });
      expect(miss.statusCode).toBe(404);
    }
  });

  it("another owner's pipeline is 404", async () => {
    const theirs = createPipeline(app.db, { ownerId: 'other', name: 'Theirs' });
    createPipelineVersion(app.db, doc(theirs.id));
    const res = await app.inject({ method: 'GET', url: `/api/pipelines/${theirs.id}/versions/1` });
    expect(res.statusCode).toBe(404);
  });
});
