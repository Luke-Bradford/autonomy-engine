import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { CATALOG_VERSION, type NewPipelineVersion, type RunStatus } from '@autonomy-studio/shared';
import { runs } from '../../db/schema.js';
import { createPipelineVersion } from '../pipeline-versions.js';
import { createPipeline } from '../pipelines.js';
import { appendRunEvent, listRunEvents } from '../run-events.js';
import { createRun, getRun } from '../runs.js';
import { drainRuns, pruneRuns } from '../run-retention.js';
import type { Db } from '../types.js';
import { freshDb } from './helpers.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;
const BEFORE = NOW - 90 * DAY;

function doc(pipelineId: string): NewPipelineVersion {
  return {
    pipelineId,
    params: [],
    outputs: [],
    nodes: [{ id: 'n1', type: 'llm_call', config: { prompt: 'p' }, position: { x: 0, y: 0 } }],
    edges: [],
    catalogVersion: CATALOG_VERSION,
  };
}

function setup(ownerId = 'local') {
  const { db } = freshDb();
  const pipeline = createPipeline(db, { ownerId, name: 'P' });
  const version = createPipelineVersion(db, doc(pipeline.id));
  return { db, pipeline, version };
}

/** A run that started `ageDays` before NOW and finished (if terminal) a minute later. */
function runAt(
  db: Db,
  versionId: string,
  ageDays: number,
  status: RunStatus,
  opts: { ownerId?: string; parentRunId?: string } = {},
) {
  const run = createRun(db, {
    ownerId: opts.ownerId ?? 'local',
    pipelineVersionId: versionId,
    triggerId: null,
    parentRunId: opts.parentRunId ?? null,
    params: {},
  });
  const startedAt = NOW - ageDays * DAY;
  const terminal = !['pending', 'queued', 'running', 'waiting'].includes(status);
  db.update(runs)
    .set({ status, startedAt, finishedAt: terminal ? startedAt + 60_000 : null })
    .where(eq(runs.id, run.id))
    .run();
  return run.id;
}

const prune = (db: Db, keepPerPipeline = 0, ownerId?: string) =>
  pruneRuns(db, { before: BEFORE, keepPerPipeline, limit: 1_000, ownerId });

describe('run retention (#1409)', () => {
  it('deletes finished runs older than the window and keeps newer ones', () => {
    const { db, version } = setup();
    const old = runAt(db, version.id, 120, 'success');
    const recent = runAt(db, version.id, 10, 'success');
    expect(prune(db)).toBe(1);
    expect(getRun(db, old)).toBeNull();
    expect(getRun(db, recent)).not.toBeNull();
  });

  it("always keeps the pipeline's newest failed run, however old", () => {
    const { db, version } = setup();
    const olderFailure = runAt(db, version.id, 200, 'failure');
    const lastFailure = runAt(db, version.id, 150, 'failure');
    const oldSuccess = runAt(db, version.id, 100, 'success');
    expect(prune(db)).toBe(2);
    expect(getRun(db, lastFailure)).not.toBeNull();
    expect(getRun(db, olderFailure)).toBeNull();
    expect(getRun(db, oldSuccess)).toBeNull();
  });

  it('keeps the last failure per pipeline, counted across its versions', () => {
    const { db, pipeline, version } = setup();
    const v2 = createPipelineVersion(db, doc(pipeline.id));
    const otherPipeline = createPipeline(db, { ownerId: 'local', name: 'Q' });
    const ov = createPipelineVersion(db, doc(otherPipeline.id));
    const v1Failure = runAt(db, version.id, 300, 'failure');
    const v2Failure = runAt(db, v2.id, 200, 'failure');
    const otherFailure = runAt(db, ov.id, 400, 'failure');
    prune(db);
    expect(getRun(db, v1Failure)).toBeNull();
    expect(getRun(db, v2Failure)).not.toBeNull();
    expect(getRun(db, otherFailure)).not.toBeNull();
  });

  it("keeps each pipeline's newest N runs even when they are past the window", () => {
    const { db, version } = setup();
    const ids = [400, 300, 200, 100].map((age) => runAt(db, version.id, age, 'success'));
    expect(prune(db, 2)).toBe(2);
    expect(ids.map((id) => getRun(db, id) !== null)).toEqual([false, false, true, true]);
  });

  it('never deletes an unfinished run, and an unfinished run counts toward N', () => {
    const { db, version } = setup();
    const oldWaiting = runAt(db, version.id, 500, 'waiting');
    const old = runAt(db, version.id, 400, 'success');
    const kept = runAt(db, version.id, 300, 'success');
    const running = runAt(db, version.id, 1, 'running');
    expect(prune(db, 2)).toBe(1);
    expect(getRun(db, oldWaiting)).not.toBeNull();
    expect(getRun(db, running)).not.toBeNull();
    expect(getRun(db, old)).toBeNull();
    expect(getRun(db, kept)).not.toBeNull();
  });

  it('keeps a finished run while one of its child runs is unfinished', () => {
    const { db, version } = setup();
    const parent = runAt(db, version.id, 200, 'success');
    runAt(db, version.id, 1, 'running', { parentRunId: parent });
    expect(prune(db)).toBe(0);
    expect(getRun(db, parent)).not.toBeNull();
  });

  it('leaves debug runs to their own sweep', () => {
    const { db, pipeline } = setup();
    const debug = createPipelineVersion(db, doc(pipeline.id), { debug: true });
    const debugRun = runAt(db, debug.id, 200, 'success');
    expect(prune(db)).toBe(0);
    expect(getRun(db, debugRun)).not.toBeNull();
  });

  it("takes a run's events with it", () => {
    const { db, version } = setup();
    const old = runAt(db, version.id, 200, 'success');
    appendRunEvent(db, { runId: old, type: 'run.started', payload: { type: 'run.started' } });
    expect(listRunEvents(db, old)).toHaveLength(1);
    prune(db);
    expect(listRunEvents(db, old)).toHaveLength(0);
  });

  it('touches only the given owner when one is named', () => {
    const { db, version } = setup();
    const mine = runAt(db, version.id, 200, 'success');
    const theirs = runAt(db, version.id, 210, 'success', { ownerId: 'other' });
    expect(prune(db, 0, 'local')).toBe(1);
    expect(getRun(db, mine)).toBeNull();
    expect(getRun(db, theirs)).not.toBeNull();
  });

  it('drains in bounded batches to a fixpoint, and maxBatches caps one sweep', () => {
    const { db, version } = setup();
    for (let i = 0; i < 7; i += 1) runAt(db, version.id, 100 + i, 'success');
    expect(drainRuns(db, { before: BEFORE, keepPerPipeline: 0, batch: 2, maxBatches: 2 })).toBe(4);
    expect(drainRuns(db, { before: BEFORE, keepPerPipeline: 0, batch: 2 })).toBe(3);
  });
});
