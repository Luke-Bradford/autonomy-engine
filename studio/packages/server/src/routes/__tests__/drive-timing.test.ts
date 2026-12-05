import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  buildDedupeKey,
  CATALOG_VERSION,
  PendingExternalWaitListSchema,
  RerunAcceptedSchema,
  type Edge,
  type Node,
} from '@autonomy-studio/shared';
import { createPipeline, createPipelineVersion, getPipelineVersion } from '../../repo/index.js';
import { createRun, getRun } from '../../repo/runs.js';
import { getWakeupByKey } from '../../repo/scheduled-wakeups.js';
import { buildTestApp } from '../../__tests__/build-test-app.js';
import { STUB_SAVE_CATALOG } from '../../__tests__/stub-catalog.js';
import { until } from '../../__tests__/poll-until.js';
import { startRun, type DocResolver, type DriveDeps } from '../../run/driver.js';
import { createRunDrives } from '../../run/drives.js';
import { stubAlarms } from '../../run/__tests__/stub-alarms.js';
import { makeGatedExecutor, makeStubExecutor } from '../../run/__tests__/stub-executor.js';
import { deriveExternalWaitToken } from '../../webhooks/external-wait-token.js';
import { createAlarmClock } from '../../scheduler/alarms.js';
import { createExternalWaitAlarmHandler } from '../../scheduler/external-wait-alarm.js';
import { silentLog } from '../../scheduler/__tests__/testLog.js';

/**
 * #912 — the HTTP routes whose contract is a TIMING claim, tested against a REAL
 * app whose executor is slow (`buildTestApp({ executor })`), not against a
 * swapped seam:
 *
 *  - `POST /api/external-wait/:token` answers only once the resumed run is at rest;
 *  - `POST /api/runs/:id/external-waits/complete` answers 204 the moment the settle
 *    commits, while the resumed drive is still running;
 *  - `POST /api/runs/:id/rerun-from-failed` answers 202 while the rerun still runs.
 *
 * Each holds the downstream node in flight (a gated executor), POSTs, asserts
 * whether the response has been produced, then releases. With the production
 * wiring every one of these settles within microtasks, so flipping an `await
 * drive` to `void drive` (or back) left the route suites green.
 */

const node = (id: string, type: string, x: number): Node => ({
  id,
  type,
  config: type === 'webhook' ? { timeoutSeconds: '${3600}' } : {},
  position: { x, y: 0 },
});
const edge = (from: string, to: string): Edge => ({
  id: `${from}->${to}`,
  from,
  to,
  on: 'success',
});

/** Several macrotask turns: ample for a handler to have replied if it were going to. */
const settleTurns = () => new Promise((r) => setTimeout(r, 25));

describe('route timing against a slow executor (#912)', () => {
  let app: FastifyInstance;
  let executor: ReturnType<typeof makeGatedExecutor>;

  beforeEach(async () => {
    executor = makeGatedExecutor();
    app = await buildTestApp({ executor });
  });
  afterEach(async () => {
    // A held dispatch keeps its drive — and so `close()` — open.
    executor.release();
    await app.close();
  });

  const resolveDoc = (): DocResolver => (id) => {
    const pv = getPipelineVersion(app.db, id);
    if (pv === null) throw new Error(`no pv ${id}`);
    return pv;
  };

  /** Park a run on `w` (a webhook), with `after` queued behind it on the executor. */
  async function parkBeforeWork() {
    const pipeline = createPipeline(app.db, { ownerId: 'local', name: 'P' });
    const pvId = createPipelineVersion(
      app.db,
      {
        pipelineId: pipeline.id,
        params: [],
        outputs: [],
        nodes: [node('w', 'webhook', 0), node('after', 'test_activity', 1)],
        edges: [edge('w', 'after')],
        catalogVersion: CATALOG_VERSION,
      },
      { catalog: STUB_SAVE_CATALOG },
    ).id;
    const run = createRun(app.db, {
      ownerId: 'local',
      pipelineVersionId: pvId,
      triggerId: null,
      parentRunId: null,
      params: {},
    });
    const deps: DriveDeps = {
      db: app.db,
      resolveDoc: resolveDoc(),
      // The PARKING drive uses its own executor: it never reaches `after`.
      executor: makeStubExecutor(),
      alarms: {
        arm: (i) => clock.arm(i),
        find: (i) => getWakeupByKey(app.db, i.kind, buildDedupeKey(i)),
      },
      drives: createRunDrives(),
      now: () => Date.now(),
      signExternalWaitToken: (a) => deriveExternalWaitToken(app.masterKey, a),
    };
    const clock = createAlarmClock({
      db: app.db,
      handlers: [createExternalWaitAlarmHandler(deps)],
      now: () => Date.now(),
      log: silentLog(),
    });
    const state = await startRun(deps, run);
    expect(state.nodes.w!.status).toBe('external_wait_pending');
    const res = await app.inject({ method: 'GET', url: `/api/runs/${run.id}/external-waits` });
    const wait = PendingExternalWaitListSchema.parse(res.json())[0]!;
    return { runId: run.id, wait };
  }

  /** Track whether a request has been answered, without awaiting it. */
  function track<T>(p: Promise<T>) {
    const state = { answered: false };
    const done = p.then((v) => {
      state.answered = true;
      return v;
    });
    return { state, done };
  }

  it('the anonymous seam answers only once the resumed run has settled', async () => {
    const { runId, wait } = await parkBeforeWork();
    const { state, done } = track(app.inject({ method: 'POST', url: wait.callbackPath }));

    await executor.whenHeld(); // the resumed run is mid-flight on `after`
    await settleTurns();
    expect(state.answered, 'replied before the resumed run came to rest').toBe(false);

    executor.release();
    expect((await done).statusCode).toBe(204);
    expect(getRun(app.db, runId)!.status).toBe('success');
  });

  it('the owner route answers 204 while the resumed run is still in flight', async () => {
    const { runId, wait } = await parkBeforeWork();
    const res = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/external-waits/complete`,
      payload: { nodeId: wait.nodeId, attemptId: wait.attemptId, payload: {} },
    });
    expect(res.statusCode).toBe(204);

    // Answered, and the run is demonstrably still running behind it.
    await executor.whenHeld();
    expect(getRun(app.db, runId)!.status).toBe('running');

    executor.release();
    await until(() => getRun(app.db, runId)!.status === 'success', 'the resumed run finishes');
  });

  it('rerun-from-failed answers 202 while the rerun is still in flight', async () => {
    const pipeline = createPipeline(app.db, { ownerId: 'local', name: 'P' });
    const pvId = createPipelineVersion(
      app.db,
      {
        pipelineId: pipeline.id,
        params: [],
        outputs: [],
        nodes: [node('a', 'test_activity', 0), node('b', 'test_activity', 1)],
        edges: [edge('a', 'b')],
        catalogVersion: CATALOG_VERSION,
      },
      { catalog: STUB_SAVE_CATALOG },
    ).id;
    const source = createRun(app.db, {
      ownerId: 'local',
      pipelineVersionId: pvId,
      triggerId: null,
      parentRunId: null,
      params: {},
    });
    // A genuinely FAILED source: `b` fails under its own (instant) executor.
    await startRun(
      {
        db: app.db,
        resolveDoc: resolveDoc(),
        executor: makeStubExecutor({ nodes: { b: { outcome: 'failure' } } }),
        alarms: stubAlarms(),
      },
      source,
    );
    expect(getRun(app.db, source.id)!.status).toBe('failure');

    const res = await app.inject({
      method: 'POST',
      url: `/api/runs/${source.id}/rerun-from-failed`,
    });
    expect(res.statusCode).toBe(202);
    const { runId } = RerunAcceptedSchema.parse(res.json());

    await executor.whenHeld(); // `b` is running again, behind the 202
    expect(getRun(app.db, runId)!.status).toBe('running');

    executor.release();
    await until(() => getRun(app.db, runId)!.status === 'success', 'the resumed run finishes');
  });
});
