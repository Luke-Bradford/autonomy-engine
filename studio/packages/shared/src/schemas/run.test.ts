import { describe, expect, it } from 'vitest';
import {
  NewRunEventSchema,
  RUN_SEARCH_MAX_CHARS,
  RunEpochBoundSchema,
  RUN_SORT_KEYS,
  RUN_SORT_NATURAL_DIR,
  RUN_STATUS_SORT_RANK,
  RUN_TRIGGERED_BY_KINDS,
  RUN_TRIGGERED_BY_LABELS,
  RUN_TRIGGERED_BY_SORT_RANK,
  RunSearchSchema,
  RunTriggeredByKindListSchema,
  NewRunSchema,
  RunEventSchema,
  RunLifecyclePatchSchema,
  RunSchema,
  RunStatusSchema,
  RunSummaryPageSchema,
  RunSummarySchema,
  RUN_DESCENDANTS_MAX,
  TERMINAL_RUN_ROW_STATUS,
} from './run.js';
import { computeRunCost } from '../pricing/run-cost.js';

describe('RunStatusSchema', () => {
  it.each([
    'pending',
    'queued',
    'running',
    'success',
    'failure',
    'skipped',
    'waiting',
    'interrupted',
  ])('accepts %s', (status) => {
    expect(RunStatusSchema.parse(status)).toBe(status);
  });

  it('rejects an unknown status', () => {
    expect(() => RunStatusSchema.parse('aborted')).toThrow();
  });
});

const run = {
  id: 'run_1',
  ownerId: null,
  pipelineVersionId: 'pv_1',
  triggerId: null,
  parentRunId: null,
  params: { topic: 'news' },
  status: 'pending',
  leaseUntil: null,
  heartbeatAt: null,
  queuedAt: null,
  triggerContext: null,
  rerunOf: null,
  startedAt: 1700000000000,
  finishedAt: null,
};

describe('RunSchema', () => {
  it('round-trips a valid pending run', () => {
    expect(RunSchema.parse(run)).toEqual(run);
  });

  it('round-trips a rerun-from-failed run (rerunOf set)', () => {
    const rerun = { ...run, rerunOf: 'run_source' };
    expect(RunSchema.parse(rerun)).toEqual(rerun);
  });

  it('rejects an empty-string rerunOf (must be a real source-run id or null)', () => {
    expect(() => RunSchema.parse({ ...run, rerunOf: '' })).toThrow();
  });

  it('round-trips a finished run with a trigger and lease/heartbeat set', () => {
    const finished = {
      ...run,
      triggerId: 'trig_1',
      status: 'success',
      leaseUntil: 1700000005000,
      heartbeatAt: 1700000004000,
      finishedAt: 1700000006000,
    };
    expect(RunSchema.parse(finished)).toEqual(finished);
  });

  it('round-trips a child run (parentRunId set)', () => {
    const child = { ...run, parentRunId: 'run_parent' };
    expect(RunSchema.parse(child)).toEqual(child);
  });

  it('rejects an invalid status', () => {
    expect(() => RunSchema.parse({ ...run, status: 'aborted' })).toThrow();
  });

  it('rejects a non-integer leaseUntil', () => {
    expect(() => RunSchema.parse({ ...run, leaseUntil: 1700000005000.5 })).toThrow();
  });

  it('rejects a non-integer heartbeatAt', () => {
    expect(() => RunSchema.parse({ ...run, heartbeatAt: 1700000004000.5 })).toThrow();
  });
});

describe('RunLifecyclePatchSchema', () => {
  it('accepts a patch with only lifecycle fields', () => {
    const patch = { status: 'running' as const, leaseUntil: 1700000005000 };
    expect(RunLifecyclePatchSchema.parse(patch)).toEqual(patch);
  });

  it('accepts an empty patch', () => {
    expect(RunLifecyclePatchSchema.parse({})).toEqual({});
  });

  it('rejects a patch touching an immutable-binding field (pipelineVersionId)', () => {
    expect(() =>
      RunLifecyclePatchSchema.parse({ status: 'running', pipelineVersionId: 'pv_2' }),
    ).toThrow();
  });

  it('rejects a patch touching params', () => {
    expect(() => RunLifecyclePatchSchema.parse({ params: { changed: true } })).toThrow();
  });

  it('rejects a patch touching startedAt', () => {
    expect(() => RunLifecyclePatchSchema.parse({ startedAt: 0 })).toThrow();
  });

  it('rejects a patch touching triggerId or parentRunId', () => {
    expect(() => RunLifecyclePatchSchema.parse({ triggerId: 'trig_1' })).toThrow();
    expect(() => RunLifecyclePatchSchema.parse({ parentRunId: 'run_1' })).toThrow();
  });

  it('rejects a patch touching rerunOf (RS6 lineage is immutable)', () => {
    expect(() => RunLifecyclePatchSchema.parse({ rerunOf: 'run_source' })).toThrow();
  });

  it('rejects any other unrecognized key', () => {
    expect(() => RunLifecyclePatchSchema.parse({ notAField: true })).toThrow();
  });
});

describe('NewRunSchema', () => {
  it('defaults status to pending when omitted', () => {
    const { id, status, leaseUntil, heartbeatAt, startedAt, finishedAt, ...insert } = run;
    void id;
    void status;
    void leaseUntil;
    void heartbeatAt;
    void startedAt;
    void finishedAt;
    const parsed = NewRunSchema.parse(insert);
    expect(parsed.status).toBe('pending');
    expect(parsed).not.toHaveProperty('id');
    expect(parsed).not.toHaveProperty('startedAt');
  });

  it('accepts an explicit non-default status', () => {
    const { id, leaseUntil, heartbeatAt, startedAt, finishedAt, ...insert } = run;
    void id;
    void leaseUntil;
    void heartbeatAt;
    void startedAt;
    void finishedAt;
    const parsed = NewRunSchema.parse({ ...insert, status: 'waiting' });
    expect(parsed.status).toBe('waiting');
  });

  it('defaults rerunOf to null when omitted (an original, non-rerun run)', () => {
    const { id, status, leaseUntil, heartbeatAt, rerunOf, startedAt, finishedAt, ...insert } = run;
    void id;
    void status;
    void leaseUntil;
    void heartbeatAt;
    void rerunOf;
    void startedAt;
    void finishedAt;
    const parsed = NewRunSchema.parse(insert);
    expect(parsed.rerunOf).toBeNull();
  });

  it('accepts an explicit rerunOf (the rerun-from-failed producer sets it)', () => {
    const { id, leaseUntil, heartbeatAt, startedAt, finishedAt, ...insert } = run;
    void id;
    void leaseUntil;
    void heartbeatAt;
    void startedAt;
    void finishedAt;
    const parsed = NewRunSchema.parse({ ...insert, rerunOf: 'run_source' });
    expect(parsed.rerunOf).toBe('run_source');
  });
});

const runEvent = {
  id: 'evt_1',
  runId: 'run_1',
  seq: 0,
  type: 'run.started',
  payload: { note: 'kickoff' },
  ts: 1700000000000,
};

describe('RunEventSchema', () => {
  it('round-trips a valid event', () => {
    expect(RunEventSchema.parse(runEvent)).toEqual(runEvent);
  });

  it('accepts an arbitrary payload shape', () => {
    const withArrayPayload = { ...runEvent, payload: [1, 2, 3] };
    expect(RunEventSchema.parse(withArrayPayload)).toEqual(withArrayPayload);
  });

  it('rejects a negative seq', () => {
    expect(() => RunEventSchema.parse({ ...runEvent, seq: -1 })).toThrow();
  });

  it('rejects an empty type', () => {
    expect(() => RunEventSchema.parse({ ...runEvent, type: '' })).toThrow();
  });
});

describe('NewRunEventSchema', () => {
  it('accepts a payload without id/seq/ts (server assigns them)', () => {
    const { id, seq, ts, ...insert } = runEvent;
    void id;
    void seq;
    void ts;
    const parsed = NewRunEventSchema.parse(insert);
    expect(parsed).not.toHaveProperty('seq');
    expect(parsed).not.toHaveProperty('ts');
  });
});

/**
 * #930 — the ROW-status terminal set.
 *
 * A PARTITION test rather than a membership one: the bug this guards is a status
 * that nobody classified, and asserting "success is terminal" would not catch it.
 * `queued` and `skipped` are the two `RunStatus` carries that the engine's
 * `RunLifecycleStatus` does not, and they fall on OPPOSITE sides — which is
 * exactly why casting a row status into `TERMINAL_RUN_STATUS` cannot answer this.
 */
describe('TERMINAL_RUN_ROW_STATUS (#930)', () => {
  it('partitions every RunStatus, so a new one cannot go unclassified', () => {
    const terminal = RunStatusSchema.options.filter((s) => TERMINAL_RUN_ROW_STATUS.has(s));
    const advancing = RunStatusSchema.options.filter((s) => !TERMINAL_RUN_ROW_STATUS.has(s));
    expect([...terminal].sort()).toEqual([
      'cancelled',
      'failure',
      'interrupted',
      'skipped',
      'success',
    ]);
    expect([...advancing].sort()).toEqual(['pending', 'queued', 'running', 'waiting']);
    expect(terminal.length + advancing.length).toBe(RunStatusSchema.options.length);
  });

  it('puts the two statuses the lifecycle enum lacks on OPPOSITE sides', () => {
    /* `skipped` has stopped advancing — it never ran and never will. `queued` has
       not started. A cast into the lifecycle set would silently call both
       terminal, since neither is one of its three non-terminal names. */
    expect(TERMINAL_RUN_ROW_STATUS.has('skipped')).toBe(true);
    expect(TERMINAL_RUN_ROW_STATUS.has('queued')).toBe(false);
  });
});

describe('#1484 — the runs list filter wire schemas', () => {
  it('a kind list is canonical: deduplicated and in vocabulary order', () => {
    expect(RunTriggeredByKindListSchema.parse('webhook,schedule,webhook')).toEqual([
      'schedule',
      'webhook',
    ]);
    expect(RunTriggeredByKindListSchema.parse('call')).toEqual(['call']);
  });

  it.each(['', 'schedule,', ',schedule', 'schedule,,webhook', 'Schedule', 'nope'])(
    'a kind list refuses %j whole rather than dropping the bad member',
    (raw) => {
      expect(RunTriggeredByKindListSchema.safeParse(raw).success).toBe(false);
    },
  );

  it('search is trimmed, and an all-space or over-long value refuses', () => {
    expect(RunSearchSchema.parse('  orders  ')).toBe('orders');
    expect(RunSearchSchema.safeParse('   ').success).toBe(false);
    expect(RunSearchSchema.safeParse('x'.repeat(RUN_SEARCH_MAX_CHARS + 1)).success).toBe(false);
  });

  it.each(['', '-1', '1.5', '1e3', ' 12', '1234567890123456'])(
    'an epoch bound refuses %j',
    (raw) => {
      expect(RunEpochBoundSchema.safeParse(raw).success).toBe(false);
    },
  );

  it('an epoch bound reads digits as a number', () => {
    expect(RunEpochBoundSchema.parse('1759363200000')).toBe(1759363200000);
  });
});

describe('#1484 — the runs grid sort ranks', () => {
  it('ranks Triggered by A–Z by the label the grid draws, not the slug', () => {
    const byRank = [...RUN_TRIGGERED_BY_KINDS].sort(
      (a, b) => RUN_TRIGGERED_BY_SORT_RANK[a] - RUN_TRIGGERED_BY_SORT_RANK[b],
    );
    expect(byRank.map((k) => RUN_TRIGGERED_BY_LABELS[k])).toEqual([
      'Debug',
      'Editor run',
      'Event',
      'Execute pipeline',
      'Fire now',
      'Rerun',
      'Rerun from activity',
      'Rerun from failed',
      'Schedule',
      'Storage event',
      'Tumbling window',
      'Webhook',
    ]);
  });

  it('gives every status its own rank, failures first and successes last', () => {
    const ranks = Object.values(RUN_STATUS_SORT_RANK);
    expect(new Set(ranks).size).toBe(RunStatusSchema.options.length);
    expect(RUN_STATUS_SORT_RANK.failure).toBe(Math.min(...ranks));
    expect(RUN_STATUS_SORT_RANK.success).toBeGreaterThan(RUN_STATUS_SORT_RANK.running);
  });

  it('opens time columns newest/largest first and the rest A–Z', () => {
    expect(RUN_SORT_KEYS.map((k) => RUN_SORT_NATURAL_DIR[k])).toEqual([
      'desc',
      'desc',
      'asc',
      'asc',
      'asc',
    ]);
  });
});

describe('RunSummary.childRunCount and the runs page (#1484)', () => {
  const summary = {
    ...run,
    pipelineId: 'p_1',
    pipelineName: 'Nightly',
    pipelineVersion: 1,
    debug: false,
    triggerName: null,
    triggeredByKind: 'manual',
    parentPipelineName: null,
    annotations: [],
    cost: computeRunCost([]),
    activities: null,
    rowsWritten: null,
    childRunCount: 2,
  };

  it('requires the child count: an absent one is a broken read, never a zero', () => {
    expect(RunSummarySchema.parse(summary).childRunCount).toBe(2);
    const without: Record<string, unknown> = { ...summary };
    delete without.childRunCount;
    expect(() => RunSummarySchema.parse(without)).toThrow();
    expect(() => RunSummarySchema.parse({ ...summary, childRunCount: -1 })).toThrow();
  });

  it('carries descendants only when they were sent, and never more than the cap', () => {
    const page = { items: [summary], nextCursor: null };
    expect(RunSummaryPageSchema.parse(page)).not.toHaveProperty('descendants');
    expect(
      RunSummaryPageSchema.parse({ ...page, descendants: [summary] }).descendants,
    ).toHaveLength(1);
    const over = Array.from({ length: RUN_DESCENDANTS_MAX + 1 }, () => summary);
    expect(() => RunSummaryPageSchema.parse({ ...page, descendants: over })).toThrow();
  });
});
