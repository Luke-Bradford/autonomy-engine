import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  CATALOG_VERSION,
  FireResultSchema,
  RunSchema,
  RunSummarySchema,
  type Param,
} from '@autonomy-studio/shared';
import {
  appendRunEvent,
  archivePipelineRow,
  createPipeline,
  createPipelineVersion,
} from '../../repo/index.js';
import { createRun, listRuns, updateRun } from '../../repo/runs.js';
import { listRunEvents } from '../../repo/run-events.js';
import { buildTestApp } from '../../__tests__/build-test-app.js';

/**
 * #1484 OR35 M4 — `POST /api/runs/:id/rerun`, the plain Rerun (the rerun spec's
 * F11): a fresh, full run of the version that ran, with the params it ran with,
 * and optionally some of them changed.
 */
describe('POST /api/runs/:id/rerun', () => {
  let app: FastifyInstance;
  const countParam: Param = { name: 'count', type: 'number', required: true };

  function seed(ownerId: string, params: Param[] = []) {
    const pipeline = createPipeline(app.db, { ownerId, name: `Rerun me ${ownerId}` });
    const version = createPipelineVersion(app.db, {
      pipelineId: pipeline.id,
      params,
      outputs: [],
      nodes: [],
      edges: [],
      catalogVersion: CATALOG_VERSION,
    });
    return { pipelineId: pipeline.id, versionId: version.id };
  }

  /** A source run that has ended with `outcome`, as the engine logs one. */
  function endedRun(
    ownerId: string,
    pipelineVersionId: string,
    params: Record<string, unknown>,
    outcome: 'success' | 'failure' = 'success',
    extra: { triggerContext?: { triggerId: string; scheduledTime: string; body: null } } = {},
  ) {
    const run = createRun(app.db, {
      ownerId,
      pipelineVersionId,
      triggerId: null,
      parentRunId: null,
      params,
      ...(extra.triggerContext !== undefined ? { triggerContext: extra.triggerContext } : {}),
    });
    if (extra.triggerContext !== undefined) {
      appendRunEvent(app.db, {
        runId: run.id,
        type: 'run.triggerContext',
        payload: {
          type: 'run.triggerContext',
          runId: run.id,
          triggerId: extra.triggerContext.triggerId,
          scheduledTime: extra.triggerContext.scheduledTime,
        },
      });
    }
    appendRunEvent(app.db, {
      runId: run.id,
      type: 'run.started',
      payload: { type: 'run.started', runId: run.id, pipelineVersionId, params },
    });
    appendRunEvent(app.db, {
      runId: run.id,
      type: 'run.finished',
      payload: { type: 'run.finished', runId: run.id, outcome },
    });
    updateRun(app.db, run.id, { status: outcome, finishedAt: Date.now() });
    return run;
  }

  function rerun(runId: string, payload?: Record<string, unknown>) {
    return app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/rerun`,
      ...(payload !== undefined ? { payload } : {}),
    });
  }

  beforeAll(async () => {
    app = await buildTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it('starts a fresh run of the version that ran, with its params, recorded as a plain rerun of it', async () => {
    const { versionId } = seed('local', [countParam]);
    const source = endedRun('local', versionId, { count: 3 });

    const res = await rerun(source.id);
    expect(res.statusCode).toBe(202);
    const result = FireResultSchema.parse(res.json());
    expect(result.outcome).toBe('started');
    const runId = result.runId;
    if (runId === undefined) throw new Error('a started rerun names its run');
    expect(runId).not.toBe(source.id);

    await app.runLauncher.whenIdle();
    const row = RunSchema.parse(
      (await app.inject({ method: 'GET', url: `/api/runs/${runId}` })).json(),
    );
    expect(row).toMatchObject({
      status: 'success',
      pipelineVersionId: versionId,
      params: { count: 3 },
      triggerId: null,
      rerunOf: source.id,
      rerunKind: 'full',
    });
    // A plain rerun copies nothing: its log has no reseed and dispatch is not deferred.
    const types = listRunEvents(app.db, runId).map((e) => e.type);
    expect(types).not.toContain('run.reseeded');
    const started = listRunEvents(app.db, runId).find((e) => e.type === 'run.started');
    expect(started?.payload).not.toHaveProperty('rerunOf');
  });

  it('reads "Rerun" in the runs list, while a rerun from failed keeps its own kind', async () => {
    const { versionId } = seed('local');
    const source = endedRun('local', versionId, {}, 'failure');
    const res = await rerun(source.id);
    const { runId } = res.json() as { runId: string };
    const fromFailed = createRun(app.db, {
      ownerId: 'local',
      pipelineVersionId: versionId,
      triggerId: null,
      parentRunId: null,
      params: {},
      rerunOf: source.id,
      rerunKind: 'from_failed',
    });
    await app.runLauncher.whenIdle();

    const list = await app.inject({ method: 'GET', url: `/api/runs?rerunOf=${source.id}` });
    const kinds = new Map(
      (list.json() as { items: unknown[] }).items
        .map((item) => RunSummarySchema.parse(item))
        .map((s) => [s.id, s.triggeredByKind]),
    );
    expect(kinds.get(runId)).toBe('rerun_full');
    expect(kinds.get(fromFailed.id)).toBe('rerun');
  });

  it('puts the params the body names over the ones the source ran with', async () => {
    const { versionId } = seed('local', [
      countParam,
      { name: 'label', type: 'string', required: false },
    ]);
    const source = endedRun('local', versionId, { count: 3, label: 'kept' });

    const res = await rerun(source.id, { params: { count: 7 } });
    expect(res.statusCode).toBe(202);
    await app.runLauncher.whenIdle();
    const row = RunSchema.parse(
      (await app.inject({ method: 'GET', url: `/api/runs/${res.json().runId}` })).json(),
    );
    expect(row.params).toEqual({ count: 7, label: 'kept' });
  });

  it('refuses params the version cannot take with a 400 naming it, and starts nothing', async () => {
    const { versionId } = seed('local', [countParam]);
    const source = endedRun('local', versionId, { count: 3 });

    const wrong = await rerun(source.id, { params: { count: 'three' } });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json().message).toContain('count');
    const notAnObject = await rerun(source.id, { params: 'count=3' });
    expect(notAnObject.statusCode).toBe(400);
    expect(listRuns(app.db, { rerunOf: source.id })).toHaveLength(0);
  });

  it('replays the source’s trigger context into the log, but not onto the row', async () => {
    const { versionId } = seed('local');
    const scheduledTime = '2026-10-01T06:00:00.000Z';
    const source = endedRun('local', versionId, {}, 'success', {
      triggerContext: { triggerId: 'trg_gone', scheduledTime, body: null },
    });

    const res = await rerun(source.id);
    const { runId } = res.json() as { runId: string };
    await app.runLauncher.whenIdle();

    const tctx = listRunEvents(app.db, runId).find((e) => e.type === 'run.triggerContext');
    expect(tctx?.payload).toMatchObject({ triggerId: 'trg_gone', scheduledTime });
    // On the row it would read as one of the trigger's own fires (a tumbling
    // window's link, the trigger's concurrency count); a rerun is neither.
    const row = RunSchema.parse(
      (await app.inject({ method: 'GET', url: `/api/runs/${runId}` })).json(),
    );
    expect(row.triggerContext).toBeNull();
  });

  it('409s a run that has not ended, and an archived pipeline, starting nothing', async () => {
    const { pipelineId, versionId } = seed('local');
    const live = createRun(app.db, {
      ownerId: 'local',
      pipelineVersionId: versionId,
      triggerId: null,
      parentRunId: null,
      params: {},
      status: 'running',
    });
    expect((await rerun(live.id)).statusCode).toBe(409);

    const ended = endedRun('local', versionId, {});
    archivePipelineRow(app.db, pipelineId);
    expect((await rerun(ended.id)).statusCode).toBe(409);
    expect(listRuns(app.db, { rerunOf: live.id })).toHaveLength(0);
    expect(listRuns(app.db, { rerunOf: ended.id })).toHaveLength(0);
  });

  it('404s a missing run and another owner’s run alike', async () => {
    expect((await rerun('run_missing')).statusCode).toBe(404);
    const { versionId } = seed('someone-else');
    const theirs = endedRun('someone-else', versionId, {});
    expect((await rerun(theirs.id)).statusCode).toBe(404);
    expect(listRuns(app.db, { rerunOf: theirs.id })).toHaveLength(0);
  });

  it('a plain rerun still in flight does not block a rerun from failed of the same run', async () => {
    const { versionId } = seed('local');
    const source = endedRun('local', versionId, {}, 'failure');
    createRun(app.db, {
      ownerId: 'local',
      pipelineVersionId: versionId,
      triggerId: null,
      parentRunId: null,
      params: {},
      rerunOf: source.id,
      rerunKind: 'full',
      status: 'running',
    });

    const res = await app.inject({
      method: 'POST',
      url: `/api/runs/${source.id}/rerun-from-failed`,
    });
    expect(res.statusCode).toBe(202);
    await app.runLauncher.whenIdle();
  });
});
