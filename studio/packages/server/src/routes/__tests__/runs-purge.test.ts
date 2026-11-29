import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { CATALOG_VERSION, type RunStatus } from '@autonomy-studio/shared';
import { createPipeline, createPipelineVersion, createRun, getRun } from '../../repo/index.js';
import { runs } from '../../db/schema.js';
import { buildTestAppWithContext } from '../../__tests__/build-test-app.js';

const DAY = 24 * 60 * 60 * 1000;

describe('POST /api/runs/purge (#1409)', () => {
  let app: FastifyInstance;

  afterEach(async () => {
    await app.close();
  });

  async function setup(opts: { runRetentionMs?: number } = {}) {
    ({ app } = await buildTestAppWithContext({
      runRetentionMs: 90 * DAY,
      runRetentionKeepPerPipeline: 0,
      ...opts,
    }));
    const pipeline = createPipeline(app.db, { ownerId: 'local', name: 'P' });
    const version = createPipelineVersion(app.db, {
      pipelineId: pipeline.id,
      params: [],
      outputs: [],
      nodes: [{ id: 'n1', type: 'llm_call', config: { prompt: 'p' }, position: { x: 0, y: 0 } }],
      edges: [],
      catalogVersion: CATALOG_VERSION,
    });
    const runAt = (ageDays: number, ownerId = 'local', status: RunStatus = 'success') => {
      const run = createRun(app.db, {
        ownerId,
        pipelineVersionId: version.id,
        triggerId: null,
        parentRunId: null,
        params: {},
      });
      const startedAt = Date.now() - ageDays * DAY;
      app.db
        .update(runs)
        .set({ status, startedAt, finishedAt: startedAt + 1_000 })
        .where(eq(runs.id, run.id))
        .run();
      return run.id;
    };
    return { runAt };
  }

  const purge = (payload?: unknown) =>
    app.inject({ method: 'POST', url: '/api/runs/purge', payload: payload ?? {} });

  it("deletes the caller's runs past the configured window, and no one else's", async () => {
    const { runAt } = await setup();
    const old = runAt(120);
    const recent = runAt(10);
    const theirs = runAt(200, 'someone-else');
    const res = await purge();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ deleted: 1 });
    expect(getRun(app.db, old)).toBeNull();
    expect(getRun(app.db, recent)).not.toBeNull();
    expect(getRun(app.db, theirs)).not.toBeNull();
  });

  it('keeps the last failure', async () => {
    const { runAt } = await setup();
    const failure = runAt(300, 'local', 'failure');
    expect((await purge()).json()).toEqual({ deleted: 0 });
    expect(getRun(app.db, failure)).not.toBeNull();
  });

  it('olderThanDays overrides the window', async () => {
    const { runAt } = await setup();
    const old = runAt(120);
    const recent = runAt(10);
    expect((await purge({ olderThanDays: 5 })).json()).toEqual({ deleted: 2 });
    expect(getRun(app.db, old)).toBeNull();
    expect(getRun(app.db, recent)).toBeNull();
  });

  it('refuses a bad olderThanDays with a 400 and deletes nothing', async () => {
    const { runAt } = await setup();
    const old = runAt(120);
    for (const olderThanDays of [0, -1, 1.5, 'x']) {
      expect((await purge({ olderThanDays })).statusCode).toBe(400);
    }
    expect(getRun(app.db, old)).not.toBeNull();
  });

  it('with retention off (the default), needs olderThanDays', async () => {
    const { runAt } = await setup({ runRetentionMs: 0 });
    const old = runAt(120);
    expect((await purge()).statusCode).toBe(400);
    expect(getRun(app.db, old)).not.toBeNull();
    expect((await purge({ olderThanDays: 30 })).json()).toEqual({ deleted: 1 });
  });
});
