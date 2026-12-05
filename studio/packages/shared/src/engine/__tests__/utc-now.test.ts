import { describe, expect, it } from 'vitest';
import type { Edge, EngineCommand, EngineEvent, Node } from '../types.js';
import { EngineEventSchema } from '../types.js';
import { createEngine, type Engine } from '../reduce.js';
import { listFunctions } from '../functions.js';
import { substitute, validateRefs } from '../params.js';

/**
 * #450 E5b — `utcNow()` binds the node's FIRST-dispatch stamp, a driver-stamped
 * `at` on the event that triggered the dispatch (Option G).
 */

const RUN = 'r1';
let seq = 0;
function node(id: string, config: Record<string, unknown> = {}, extra: Partial<Node> = {}): Node {
  seq += 1;
  return { id, type: 'agent_task', config, position: { x: seq, y: 0 }, ...extra };
}
function edge(from: string, to: string): Edge {
  return { id: `${from}->${to}:success`, from, to, on: 'success' };
}
function engine(nodes: Node[], edges: Edge[] = []): Engine {
  return createEngine({ nodes, edges });
}
function started(at?: string): EngineEvent {
  return {
    type: 'run.started',
    runId: RUN,
    pipelineVersionId: 'pv1',
    params: {},
    ...(at !== undefined ? { at } : {}),
  };
}
function succeeded(nodeId: string, n: number, at?: string): EngineEvent {
  return {
    type: 'node.succeeded',
    runId: RUN,
    nodeId,
    attemptId: `${nodeId}#${n}`,
    outputs: {},
    ...(at !== undefined ? { at } : {}),
  };
}
function dispatchedEv(nodeId: string, n: number): EngineEvent {
  return {
    type: 'node.dispatched',
    runId: RUN,
    nodeId,
    attemptId: `${nodeId}#${n}`,
    idempotent: true,
  };
}
function inputOf(cmds: EngineCommand[], nodeId: string): Record<string, unknown> {
  const c = cmds.find((x) => x.type === 'dispatchNode' && x.nodeId === nodeId);
  if (c === undefined || c.type !== 'dispatchNode') throw new Error(`no dispatch for ${nodeId}`);
  return c.preparedInput;
}

const T0 = '2026-03-05T10:00:00.000Z';
const T1 = '2026-03-05T10:05:00.000Z';
const T2 = '2026-03-09T08:00:00.000Z';

describe('E5b — the optional driver-stamped `at`', () => {
  it('parses an event with and without `at`', () => {
    expect(EngineEventSchema.parse(started(T0))).toMatchObject({ at: T0 });
    expect(EngineEventSchema.parse(started())).not.toHaveProperty('at');
  });

  it('folds `at` into lastEventAt; an un-stamped log folds to null', () => {
    const eng = engine([node('a')]);
    expect(eng.reduce(eng.seedState(), started(T0)).state.lastEventAt).toBe(T0);
    expect(eng.reduce(eng.seedState(), started()).state.lastEventAt).toBeNull();
  });

  it('a pre-`at` run.started falls back to its startedAt', () => {
    const eng = engine([node('a')]);
    const ev = { ...started(), startedAt: T1 } as EngineEvent;
    expect(eng.reduce(eng.seedState(), ev).state.lastEventAt).toBe(T1);
  });
});

describe('E5b — utcNow() in a connector-dispatched config', () => {
  it('is in the function catalog', () => {
    expect(listFunctions()).toContain('utcNow');
  });

  it('binds the triggering event stamp for a root node', () => {
    const eng = engine([node('a', { when: '${utcNow()}' })]);
    const r = eng.reduce(eng.seedState(), started(T0));
    expect(inputOf(r.commands, 'a')).toEqual({ when: T0 });
  });

  it('binds the predecessor success stamp for a downstream node', () => {
    const eng = engine([node('a'), node('b', { when: '${utcNow()}' })], [edge('a', 'b')]);
    let s = eng.reduce(eng.seedState(), started(T0)).state;
    s = eng.reduce(s, dispatchedEv('a', 0)).state;
    const r = eng.reduce(s, succeeded('a', 0, T1));
    expect(inputOf(r.commands, 'b')).toEqual({ when: T1 });
  });

  it('replay yields the identical value', () => {
    const eng = engine([node('a'), node('b', { when: '${utcNow()}' })], [edge('a', 'b')]);
    const log: EngineEvent[] = [started(T0), dispatchedEv('a', 0), succeeded('a', 0, T1)];
    const live = log.reduce<ReturnType<Engine['reduce']>>((acc, ev) => eng.reduce(acc.state, ev), {
      state: eng.seedState(),
      commands: [],
      diagnostics: [],
    });
    const replayed = eng.projectRunState(log);
    expect(replayed).toEqual(live.state);
    expect(replayed.nodes['b']?.dispatchStamp).toBe(T1);
  });

  it('fails the dispatch on a log that carries no stamp', () => {
    const eng = engine([node('a', { when: '${utcNow()}' })]);
    const r = eng.reduce(eng.seedState(), started());
    expect(r.commands.some((c) => c.type === 'dispatchNode')).toBe(false);
    expect(r.commands).toContainEqual(expect.objectContaining({ type: 'finishRun' }));
  });
});

describe('E5b — a retry reuses the first attempt stamp', () => {
  it('keeps the first dispatch stamp across node.retryDue', () => {
    const eng = engine([node('a', { when: '${utcNow()}' }, { policy: { retry: 1 } })]);
    let s = eng.reduce(eng.seedState(), started(T0)).state;
    s = eng.reduce(s, dispatchedEv('a', 0)).state;
    s = eng.reduce(s, {
      type: 'node.failed',
      runId: RUN,
      nodeId: 'a',
      attemptId: 'a#0',
      error: 'boom',
      kind: 'transient',
      at: T1,
    }).state;
    const r = eng.reduce(s, {
      type: 'node.retryDue',
      runId: RUN,
      nodeId: 'a',
      previousAttemptId: 'a#0',
      at: T2,
    });
    const cmd = r.commands.find((c) => c.type === 'dispatchNode');
    expect(cmd).toMatchObject({ attemptId: 'a#1', preparedInput: { when: T0 } });
  });
});

describe('E5b — still refused outside a connector dispatch', () => {
  it('substitute() with no bound stamp throws (control / trigger contexts)', () => {
    const ctx = {
      params: {},
      nodeOutputs: {},
      nodeStatuses: {},
      run: {},
      trigger: {},
      variables: {},
      globals: {},
    };
    expect(() => substitute('${utcNow()}', ctx)).toThrow(/utcNow/);
    expect(substitute('${utcNow()}', { ...ctx, utcNow: T0 })).toBe(T0);
  });

  it('an if condition using utcNow fails the run instead of branching', () => {
    const cond = node('c', { condition: "${equals(utcNow(), 'x')}" }, { type: 'if' });
    const eng = engine([cond]);
    const r = eng.reduce(eng.seedState(), started(T0));
    expect(r.commands).toContainEqual(expect.objectContaining({ type: 'finishRun' }));
    expect(r.commands.some((c) => c.type === 'evaluateControl')).toBe(false);
  });
});

describe('E5b — save-time refusal', () => {
  const doc = (nodes: Node[]) => ({ params: [], nodes, edges: [], containers: [], variables: [] });

  it('accepts utcNow() in a connector activity config', () => {
    expect(validateRefs(doc([node('a', { task: '${utcNow()}' })]))).toEqual([]);
  });

  it('refuses utcNow() in a control (if) condition', () => {
    const errs = validateRefs(
      doc([node('c', { condition: "${equals(utcNow(), 'x')}" }, { type: 'if' })]),
    );
    expect(errs.join('\n')).toMatch(/utcNow\(\) is only available in an activity/);
  });
});
