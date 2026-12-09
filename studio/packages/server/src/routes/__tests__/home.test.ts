import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  CATALOG_VERSION,
  HOME_LIST_SIZE,
  HomeSummarySchema,
  type HomeSummary,
  type RunStatus,
} from '@autonomy-studio/shared';
import { runs } from '../../db/schema.js';
import {
  archivePipelineRow,
  createConnection,
  createPipeline,
  createPipelineVersion,
  newId,
} from '../../repo/index.js';
import { pendingTicks } from '../../scheduler/__tests__/pending-ticks.js';
import { buildTestApp } from '../../__tests__/build-test-app.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** #1399 OR8 — `GET /api/home`: the Home page's tiles, lists and checklist. */
describe('GET /api/home (#1399 OR8)', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const version = (pipelineId: string, debug = false) =>
    createPipelineVersion(
      app.db,
      {
        pipelineId,
        params: [],
        outputs: [],
        nodes: [],
        edges: [],
        catalogVersion: CATALOG_VERSION,
      } as never,
      { debug },
    );

  /** A run row with a chosen start — the launcher stamps `Date.now()`. */
  function run(
    pipelineVersionId: string,
    status: RunStatus,
    startedAt: number,
    ownerId = 'local',
  ): string {
    const id = newId('run');
    app.db
      .insert(runs)
      .values({
        id,
        ownerId,
        pipelineVersionId,
        triggerId: null,
        parentRunId: null,
        params: {},
        status,
        leaseUntil: null,
        heartbeatAt: null,
        queuedAt: null,
        triggerContext: null,
        rerunOf: null,
        startedAt,
        finishedAt: null,
      } as never)
      .run();
    return id;
  }

  async function home(): Promise<HomeSummary> {
    const res = await app.inject({ method: 'GET', url: '/api/home' });
    expect(res.statusCode, res.body).toBe(200);
    // The wire shape is the shared schema's, exactly.
    return HomeSummarySchema.parse(res.json());
  }

  async function trigger(pipelineVersionId: string, over: Record<string, unknown> = {}) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/triggers',
      payload: {
        name: 'T',
        pipelineVersionId,
        params: {},
        mode: 'schedule',
        schedule: '17 2 * * *',
        webhook: null,
        concurrency: { policy: 'skip_if_running' },
        runWindows: null,
        enabled: true,
        ...over,
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    return (res.json() as { id: string }).id;
  }

  it('an empty workspace: zero counts, empty lists, nothing set up', async () => {
    const h = await home();
    expect(h.runs).toMatchObject({ since: '24h', total: 0, byStatus: [] });
    expect(h.runs.windowStart).toBe(h.generatedAt - DAY);
    expect(h.attention).toEqual({ total: 0, items: [] });
    expect(h.nextFires).toEqual([]);
    expect(h.recentPipelines).toEqual([]);
    expect(h.setup).toEqual({ connection: false, pipeline: false, run: false, trigger: false });
  });

  it('counts the last 24h of runs by status, Debug runs too, and leaves older ones out', async () => {
    const p = createPipeline(app.db, { ownerId: 'local', name: 'P' });
    const v = version(p.id);
    const debug = version(p.id, true);
    const now = Date.now();
    run(v.id, 'success', now - HOUR);
    run(v.id, 'success', now - 2 * HOUR);
    run(v.id, 'failure', now - 3 * HOUR);
    run(debug.id, 'running', now - 1000);
    // Outside the window.
    run(v.id, 'failure', now - DAY - HOUR);

    const h = await home();
    expect(h.runs.total).toBe(4);
    // `RunStatusSchema` order, zero statuses left out.
    expect(h.runs.byStatus).toEqual([
      { status: 'running', count: 1 },
      { status: 'success', count: 2 },
      { status: 'failure', count: 1 },
    ]);
  });

  it('needs attention: a pipeline whose newest saved run failed, until a newer run clears it', async () => {
    const broken = createPipeline(app.db, { ownerId: 'local', name: 'Broken' });
    const fixed = createPipeline(app.db, { ownerId: 'local', name: 'Fixed' });
    const debugOnly = createPipeline(app.db, { ownerId: 'local', name: 'Debug only' });
    const vb = version(broken.id);
    const vf = version(fixed.id);
    const vd = version(debugOnly.id);
    const dd = version(debugOnly.id, true);
    const now = Date.now();
    run(vb.id, 'success', now - 5 * DAY);
    // Older than the runs window: attention has no window.
    const failing = run(vb.id, 'interrupted', now - 3 * DAY);
    run(vf.id, 'failure', now - 2 * HOUR);
    run(vf.id, 'success', now - HOUR);
    // A Debug run's failure is the editor's draft, not the pipeline's.
    run(vd.id, 'success', now - 2 * HOUR);
    run(dd.id, 'failure', now - HOUR);

    const h = await home();
    expect(h.attention).toEqual({
      total: 1,
      items: [
        {
          pipelineId: broken.id,
          pipelineName: 'Broken',
          runId: failing,
          status: 'interrupted',
          startedAt: now - 3 * DAY,
        },
      ],
    });
  });

  it('caps the attention list but counts every failing pipeline, newest failure first', async () => {
    const now = Date.now();
    const ids: string[] = [];
    for (let i = 0; i < HOME_LIST_SIZE + 2; i++) {
      const p = createPipeline(app.db, { ownerId: 'local', name: `P${String(i)}` });
      ids.push(p.id);
      run(version(p.id).id, 'failure', now - (i + 1) * HOUR);
    }
    const h = await home();
    expect(h.attention.total).toBe(HOME_LIST_SIZE + 2);
    expect(h.attention.items.map((i) => i.pipelineId)).toEqual(ids.slice(0, HOME_LIST_SIZE));
  });

  it('lists the soonest armed fires with their pipeline, soonest first', async () => {
    // Pin the clock: the default Nightly (`17 2 * * *`) and Hourly (`17 * * * *`)
    // both next fire at 02:17 whenever the wall clock is between 01:17 and 02:17,
    // so on a real clock the order tied for an hour a day. At 10:00 the hourly's
    // next fire (10:17) is strictly before the nightly's (02:17 tomorrow).
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-06-01T10:00:00Z'));
    try {
      const p = createPipeline(app.db, { ownerId: 'local', name: 'Nightly report' });
      const v = version(p.id);
      const hourly = await trigger(v.id, { name: 'Hourly', schedule: '17 * * * *' });
      const nightly = await trigger(v.id, { name: 'Nightly' });
      await trigger(v.id, { name: 'Off', enabled: false });
      await trigger(v.id, { name: 'By hand', mode: 'manual', schedule: null });

      const h = await home();
      expect(h.nextFires.map((f) => f.triggerName)).toEqual(['Hourly', 'Nightly']);
      expect(h.nextFires[0]).toEqual({
        triggerId: hourly,
        triggerName: 'Hourly',
        at: pendingTicks(app.db, hourly)[0]!.dueAt,
        pipelineId: p.id,
        pipelineName: 'Nightly report',
      });
      expect(h.nextFires[1]!.triggerId).toBe(nightly);
      // Every trigger counts toward the checklist, manual ones included.
      expect(h.setup.trigger).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('lists recently edited live pipelines, newest change first, capped', async () => {
    // Distinct stamps: rows written in one millisecond would tie.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const t0 = Date.now();
      const created: { id: string }[] = [];
      for (let i = 0; i < HOME_LIST_SIZE + 1; i++) {
        vi.setSystemTime(t0 + i * 1000);
        created.push(createPipeline(app.db, { ownerId: 'local', name: `P${String(i)}` }));
      }
      vi.setSystemTime(t0 + 20_000);
      const archived = createPipeline(app.db, { ownerId: 'local', name: 'Archived' });
      archivePipelineRow(app.db, archived.id);
      // Saving a version of the OLDEST pipeline makes it the most recently edited.
      vi.setSystemTime(t0 + 30_000);
      const v = version(created[0]!.id);

      const h = await home();
      expect(h.recentPipelines).toHaveLength(HOME_LIST_SIZE);
      expect(h.recentPipelines[0]).toEqual({
        id: created[0]!.id,
        name: 'P0',
        modifiedAt: v.createdAt,
      });
      expect(h.recentPipelines.slice(1).map((p) => p.name)).toEqual(['P5', 'P4', 'P3', 'P2']);
      expect(h.recentPipelines.map((p) => p.id)).not.toContain(archived.id);
    } finally {
      vi.useRealTimers();
    }
  });

  it('marks each checklist step done from real data', async () => {
    const now = Date.now();
    createConnection(app.db, {
      ownerId: 'local',
      name: 'Warehouse',
      kind: 'fs',
      config: { roots: ['/data'] },
      secretRef: null,
    });
    let h = await home();
    expect(h.setup).toEqual({ connection: true, pipeline: false, run: false, trigger: false });

    const p = createPipeline(app.db, { ownerId: 'local', name: 'P' });
    const v = version(p.id);
    h = await home();
    expect(h.setup).toMatchObject({ pipeline: true, run: false });

    // A run of any age counts: the step is "you have run something".
    run(v.id, 'success', now - 30 * DAY);
    h = await home();
    expect(h.setup).toMatchObject({ run: true, trigger: false });
  });

  it('is owner-scoped: another owner’s pipelines, runs, triggers and connections never show', async () => {
    const theirs = createPipeline(app.db, { ownerId: 'other', name: 'Theirs' });
    const tv = version(theirs.id);
    run(tv.id, 'failure', Date.now() - HOUR, 'other');
    const mine = createPipeline(app.db, { ownerId: 'local', name: 'Mine' });
    const mv = version(mine.id);
    // A run on my version that another owner's row claims is not mine.
    run(mv.id, 'failure', Date.now() - HOUR, 'other');
    createConnection(app.db, {
      ownerId: 'other',
      name: 'Warehouse',
      kind: 'fs',
      config: { roots: ['/data'] },
      secretRef: null,
    });

    const h = await home();
    expect(h.runs.total).toBe(0);
    expect(h.attention.total).toBe(0);
    expect(h.recentPipelines.map((p) => p.id)).toEqual([mine.id]);
    expect(h.setup).toEqual({ connection: false, pipeline: true, run: false, trigger: false });
  });
});
