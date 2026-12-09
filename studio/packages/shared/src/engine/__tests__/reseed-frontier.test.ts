/**
 * RS2 — the rerun-from-failed FRONTIER algorithm (`Engine.reseedFrontier`).
 *
 * Pure over R1's projected `RunState` + the doc's graph: computes the strict
 * successful PREFIX (Open-Q1 settled) — the maximal set of top-level entities
 * that (a) reached terminal `success` in R1 AND (b) every incoming edge that was
 * SATISFIED in R1 comes from an already-included entity. It mirrors the reducer's
 * OWN `edgeState` (so a not-taken branch / dead failure edge does NOT block a
 * downstream join — the correctness property a naive "all predecessors" rule gets
 * wrong), and treats nodes and containers uniformly as endpoints.
 *
 * These tests construct the R1 `RunState` DIRECTLY (the algorithm is a pure
 * function of it) and assert against the REAL engine — no mocks. The end-to-end
 * live producer (append the reseed pair atomically + drive) is exercised in the
 * server-side `run/__tests__/reseed.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import type {
  Container,
  ContainerRunState,
  Edge,
  Node,
  NodeRunState,
  NodeRunStatus,
  RunState,
} from '../types.js';
import { createEngine, type Engine, type EngineDoc } from '../reduce.js';

let seq = 0;
function node(id: string): Node {
  seq += 1;
  return { id, type: 'agent_task', config: {}, position: { x: seq, y: 0 } };
}
function edge(
  from: string,
  to: string,
  on: 'success' | 'failure' | 'completion' | 'skipped',
): Edge {
  return { id: `${from}->${to}:${on}`, from, to, on };
}
function branchEdge(from: string, to: string, branch: string): Edge {
  return { id: `${from}->${to}:branch:${branch}`, from, to, on: 'branch', branch };
}
/** A back-edge (loop): `to` must be an ancestor of `from`. */
function backEdge(from: string, to: string): Edge {
  return { id: `${from}->${to}:back`, from, to, on: 'success', back: true };
}
function engine(nodes: Node[], edges: Edge[] = [], containers: Container[] = []): Engine {
  return createEngine({ nodes, edges, containers } satisfies EngineDoc);
}

/** A terminal node-run state (copied nodes carry no live attempt). */
function ns(status: NodeRunStatus): NodeRunState {
  return { status, attempts: status === 'pending' ? 0 : 1, retries: 0 };
}
function cs(
  status: ContainerRunState['status'],
  outputs: Record<string, unknown> = {},
): ContainerRunState {
  return { status, round: 0, outputs };
}

/** Build an R1 projection directly: node statuses, per-node outputs, container
 * states, and business branches. Everything else is a valid empty projection. */
function state(fields: {
  nodes: Record<string, NodeRunStatus>;
  outputs?: Record<string, Record<string, unknown>>;
  containers?: Record<string, ContainerRunState>;
  branches?: Record<string, string>;
  status?: RunState['status'];
}): RunState {
  const nodes: Record<string, NodeRunState> = {};
  for (const [id, s] of Object.entries(fields.nodes)) nodes[id] = ns(s);
  return {
    runId: 'R1',
    pipelineVersionId: 'pv1',
    startedAt: null,
    lastEventAt: null,
    params: {},
    status: fields.status ?? 'failure',
    waitingReason: null,
    nodes,
    outputs: fields.outputs ?? {},
    containers: fields.containers ?? {},
    bounces: {},
    branches: fields.branches ?? {},
    sessions: {},
    triggerContext: null,
    cancelRequested: null,
    variables: {},
    globals: {},
  };
}

describe('RS2 — reseedFrontier: linear + basic prefix', () => {
  it('a→b→c with c failed copies {a,b} and their outputs, re-runs c', () => {
    const eng = engine(
      [node('a'), node('b'), node('c')],
      [edge('a', 'b', 'success'), edge('b', 'c', 'success')],
    );
    const r = eng.reseedFrontier(
      state({
        nodes: { a: 'success', b: 'success', c: 'failure' },
        outputs: { a: { x: 1 }, b: { y: 2 } },
      }),
    );
    expect(r.frontier).toEqual(['a', 'b']);
    expect(r.copiedOutputs).toEqual({ a: { x: 1 }, b: { y: 2 } });
    expect(r.copiedContainers).toEqual({});
  });

  it('a fully-failed root copies NOTHING (empty frontier = full re-run)', () => {
    const eng = engine([node('a'), node('b')], [edge('a', 'b', 'success')]);
    const r = eng.reseedFrontier(state({ nodes: { a: 'failure', b: 'skipped' } }));
    expect(r.frontier).toEqual([]);
    expect(r.copiedOutputs).toEqual({});
  });

  it('a success node with NO recorded outputs copies {} for it', () => {
    const eng = engine([node('a'), node('b')], [edge('a', 'b', 'success')]);
    const r = eng.reseedFrontier(state({ nodes: { a: 'success', b: 'failure' }, outputs: {} }));
    expect(r.frontier).toEqual(['a']);
    expect(r.copiedOutputs).toEqual({ a: {} });
  });

  it('a fully-successful run copies EVERY node (rerun-from-failed of a success run)', () => {
    const eng = engine([node('a'), node('b')], [edge('a', 'b', 'success')]);
    const r = eng.reseedFrontier(
      state({
        nodes: { a: 'success', b: 'success' },
        outputs: { a: {}, b: {} },
        status: 'success',
      }),
    );
    expect(r.frontier).toEqual(['a', 'b']);
  });
});

describe('#1669 — reseedFrontier: copiedInactive', () => {
  it('lists the frontier nodes the doc has inactive, and only those', () => {
    const off: Node = { ...node('b'), state: 'inactive' };
    const offFailed: Node = { ...node('d'), state: 'inactive', onInactiveMarkAs: 'failure' };
    const eng = engine(
      [node('a'), off, node('c'), offFailed],
      [edge('a', 'b', 'success'), edge('b', 'c', 'success'), edge('d', 'c', 'completion')],
    );
    const r = eng.reseedFrontier(
      state({ nodes: { a: 'success', b: 'success', c: 'failure', d: 'failure' } }),
    );
    expect(r.frontier).toEqual(['a', 'b']);
    // `d` is inactive too, but marked Failed: it is not copied, so not listed.
    expect(r.copiedInactive).toEqual(['b']);
  });

  it('is empty when no copied node is inactive', () => {
    const eng = engine([node('a'), node('b')], [edge('a', 'b', 'success')]);
    const r = eng.reseedFrontier(state({ nodes: { a: 'success', b: 'failure' } }));
    expect(r.copiedInactive).toEqual([]);
  });
});

describe('RS2 — reseedFrontier: satisfied-edge rule (the branch-join correctness property)', () => {
  it('a skipped SIBLING predecessor (dead failure edge) does NOT block a downstream join', () => {
    // a --success--> b, a --failure--> c; b,c --success--> d; d --success--> e.
    // a succeeds → b runs, c's failure edge is dead → c skipped; d runs via b; e fails.
    // A naive "all predecessors included" rule would exclude d (its pred c is not
    // copied). The satisfied-edge rule copies d — c did not contribute to d.
    const eng = engine(
      [node('a'), node('b'), node('c'), node('d'), node('e')],
      [
        edge('a', 'b', 'success'),
        edge('a', 'c', 'failure'),
        edge('b', 'd', 'success'),
        edge('c', 'd', 'success'),
        edge('d', 'e', 'success'),
      ],
    );
    const r = eng.reseedFrontier(
      state({
        nodes: { a: 'success', b: 'success', c: 'skipped', d: 'success', e: 'failure' },
        outputs: { a: { i: 1 }, b: { j: 2 }, d: { k: 3 } },
      }),
    );
    expect(r.frontier).toEqual(['a', 'b', 'd']);
    expect(r.copiedOutputs).toEqual({ a: { i: 1 }, b: { j: 2 }, d: { k: 3 } });
  });

  it('a not-taken BRANCH edge does not block, and the skipped branch node re-runs', () => {
    // if-node a: a --branch:x--> b (taken), a --branch:y--> c (not taken).
    const eng = engine(
      [node('a'), node('b'), node('c')],
      [branchEdge('a', 'b', 'x'), branchEdge('a', 'c', 'y')],
    );
    const r = eng.reseedFrontier(
      state({
        nodes: { a: 'success', b: 'success', c: 'skipped' },
        branches: { a: 'x' },
        outputs: { a: {}, b: {} },
      }),
    );
    expect(r.frontier).toEqual(['a', 'b']);
  });

  it('a node that ran via a predecessor FAILURE edge re-runs (its failed pred is not copiable)', () => {
    // a --completion--> b: a fails, b runs (completion satisfied), b succeeds.
    // b depends on a's outcome; a re-runs, so b must too — frontier is empty.
    const eng = engine([node('a'), node('b')], [edge('a', 'b', 'completion')]);
    const r = eng.reseedFrontier(
      state({ nodes: { a: 'failure', b: 'success' }, outputs: { b: {} } }),
    );
    expect(r.frontier).toEqual([]);
  });

  it('an INDEPENDENT successful chain is copied even when a disjoint chain failed', () => {
    // a→b succeeded; x→y where x failed, y skipped. Copy {a,b}; re-run x,y.
    const eng = engine(
      [node('a'), node('b'), node('x'), node('y')],
      [edge('a', 'b', 'success'), edge('x', 'y', 'success')],
    );
    const r = eng.reseedFrontier(
      state({
        nodes: { a: 'success', b: 'success', x: 'failure', y: 'skipped' },
        outputs: { a: {}, b: {} },
      }),
    );
    expect(r.frontier).toEqual(['a', 'b']);
  });
});

describe('RS2 — reseedFrontier: containers', () => {
  it('a completed container is copied and its downstream node joins the frontier', () => {
    // loop --success--> after --success--> z; loop,after succeed; z fails.
    const eng = engine(
      [node('inner'), node('after'), node('z')],
      [edge('loop', 'after', 'success'), edge('after', 'z', 'success')],
      [{ id: 'loop', kind: 'foreach', children: ['inner'], items: '[1]' } as Container],
    );
    const r = eng.reseedFrontier(
      state({
        nodes: { inner: 'success', after: 'success', z: 'failure' },
        outputs: { after: { a: 1 } },
        containers: { loop: cs('success', { got: 'it' }) },
      }),
    );
    expect(r.frontier).toEqual(['after']);
    expect(r.copiedContainers).toEqual({ loop: cs('success', { got: 'it' }) });
    expect(r.copiedOutputs).toEqual({ after: { a: 1 } });
  });

  it('a MID-FLIGHT (active) container is not copied and its downstream re-runs', () => {
    const eng = engine(
      [node('inner'), node('after')],
      [edge('loop', 'after', 'success')],
      [{ id: 'loop', kind: 'foreach', children: ['inner'], items: '[1]' } as Container],
    );
    const r = eng.reseedFrontier(
      state({
        nodes: { inner: 'dispatched', after: 'pending' },
        containers: { loop: cs('active') },
        status: 'interrupted',
      }),
    );
    expect(r.frontier).toEqual([]);
    expect(r.copiedContainers).toEqual({});
  });

  it('a FAILED container is not copied and its downstream re-runs', () => {
    const eng = engine(
      [node('after')],
      [edge('loop', 'after', 'success')],
      [{ id: 'loop', kind: 'loop', children: [] } as unknown as Container],
    );
    const r = eng.reseedFrontier(
      state({ nodes: { after: 'skipped' }, containers: { loop: cs('failure') } }),
    );
    expect(r.frontier).toEqual([]);
    expect(r.copiedContainers).toEqual({});
  });
});

describe('RS2 — reseedFrontier: bare back-edge loops are conservatively excluded', () => {
  it('a completed bare loop re-runs (its members are NOT copied), but an UPSTREAM node is copied', () => {
    // pre → a → b → c, back-edge c→a (a bare loop), c → d. All of pre,a,b,c
    // succeeded; d failed. The loop members a,b,c must be EXCLUDED (a copied loop
    // member can freeze a back-edge ref at an obsolete iteration + a copied run
    // takes no bounce to reset it), but `pre` (upstream, not a loop member) copies.
    const eng = engine(
      [node('pre'), node('a'), node('b'), node('c'), node('d')],
      [
        edge('pre', 'a', 'success'),
        edge('a', 'b', 'success'),
        edge('b', 'c', 'success'),
        backEdge('c', 'a'),
        edge('c', 'd', 'success'),
      ],
    );
    const r = eng.reseedFrontier(
      state({
        nodes: { pre: 'success', a: 'success', b: 'success', c: 'success', d: 'failure' },
        outputs: { pre: { p: 1 }, a: {}, b: {}, c: {} },
      }),
    );
    expect(r.frontier).toEqual(['pre']);
    expect(r.copiedOutputs).toEqual({ pre: { p: 1 } });
  });
});

describe('RS2 — reseedFrontier: determinism', () => {
  it('the frontier is SORTED and reproducible', () => {
    const eng = engine(
      [node('b'), node('a'), node('c')],
      [edge('a', 'c', 'success'), edge('b', 'c', 'success')],
    );
    const s = state({
      nodes: { a: 'success', b: 'success', c: 'failure' },
      outputs: { a: {}, b: {} },
    });
    const r1 = eng.reseedFrontier(s);
    const r2 = eng.reseedFrontier(s);
    expect(r1.frontier).toEqual(['a', 'b']);
    expect(r1).toEqual(r2);
  });
});

describe('RS4 — reseedFrontier: a copied call node links the child run that produced it', () => {
  function callNode(id: string): Node {
    seq += 1;
    return {
      id,
      type: 'call_pipeline',
      config: {},
      call: { pipelineVersionId: 'childPv', params: {} },
      position: { x: seq, y: 0 },
    };
  }

  /** The child id R1's reducer really minted for `id`, read off its own
   * `startChild` command — never re-implemented here, so the test cannot agree
   * with a wrong hash. */
  function mintedChildRunId(eng: Engine, id: string): { childRunId: string; attemptId: string } {
    const r = eng.reduce(eng.seedState(), {
      type: 'run.started',
      runId: 'R1',
      pipelineVersionId: 'pv1',
      params: {},
    });
    const cmd = r.commands.find((c) => c.type === 'startChild' && c.callNodeId === id);
    if (cmd === undefined || cmd.type !== 'startChild') throw new Error(`no startChild for ${id}`);
    return { childRunId: cmd.childRunId, attemptId: cmd.attemptId };
  }

  it('an EXECUTED call node on the frontier links the child its current attempt spawned', () => {
    const eng = engine([callNode('call'), node('b')], [edge('call', 'b', 'success')]);
    const { childRunId, attemptId } = mintedChildRunId(eng, 'call');
    const s = state({ nodes: { call: 'success', b: 'failure' }, outputs: { call: { r: 1 } } });
    s.nodes.call = { status: 'success', attempts: 1, retries: 0, currentAttemptId: attemptId };
    const r = eng.reseedFrontier(s);
    expect(r.frontier).toEqual(['call']);
    expect(r.childLinks).toEqual([{ callNodeId: 'call', sourceChildRunId: childRunId }]);
  });

  it("a RETRIED call node links its LATEST attempt's child, and a live attempt outranks a carried link", () => {
    const eng = engine([callNode('call'), node('b')], [edge('call', 'b', 'success')]);
    const { childRunId: first } = mintedChildRunId(eng, 'call');
    const link = (currentAttemptId: string): string | undefined => {
      const s = state({ nodes: { call: 'success', b: 'failure' } });
      s.nodes.call = {
        status: 'success',
        attempts: 2,
        retries: 1,
        currentAttemptId,
        sourceChildRunId: 'child_carried',
      };
      return eng.reseedFrontier(s).childLinks[0]?.sourceChildRunId;
    };
    expect(link('call#0')).toBe(first);
    expect(link('call#1')).not.toBe(first);
    expect(link('call#1')).not.toBe('child_carried');
  });

  it('a DETACHED (wait: false) call node links the child its real call.detached named', () => {
    const detached: Node = {
      ...callNode('call'),
      call: { pipelineVersionId: 'childPv', params: {}, wait: false },
    };
    const eng = engine([detached, node('b')], [edge('call', 'b', 'success')]);
    // Fold R1 for real, so the state is what the reducer makes of a detach.
    let s = eng.seedState();
    const started = eng.reduce(s, {
      type: 'run.started',
      runId: 'R1',
      pipelineVersionId: 'pv1',
      params: {},
    });
    s = started.state;
    const cmd = started.commands.find((c) => c.type === 'startChild');
    if (cmd === undefined || cmd.type !== 'startChild') throw new Error('no startChild');
    expect(cmd.wait).toBe(false);
    s = eng.reduce(s, {
      type: 'call.detached',
      runId: 'R1',
      callNodeId: 'call',
      attemptId: cmd.attemptId,
      childRunId: cmd.childRunId,
    }).state;
    expect(s.nodes.call!.status).toBe('success');
    s = { ...s, nodes: { ...s.nodes, b: { status: 'failure', attempts: 1, retries: 0 } } };
    const r = eng.reseedFrontier(s);
    expect(r.frontier).toEqual(['call']);
    expect(r.childLinks).toEqual([{ callNodeId: 'call', sourceChildRunId: cmd.childRunId }]);
  });

  it('a call node INSIDE a copied container gets no link — the container is copied as one unit', () => {
    const eng = engine(
      [callNode('inner'), node('z')],
      [edge('loop', 'z', 'success')],
      [{ id: 'loop', kind: 'foreach', children: ['inner'], items: '[1]' } as Container],
    );
    const s = state({
      nodes: { inner: 'success', z: 'failure' },
      containers: { loop: cs('success') },
    });
    s.nodes.inner = { status: 'success', attempts: 1, retries: 0, currentAttemptId: 'inner#0' };
    const r = eng.reseedFrontier(s);
    expect(r.copiedContainers).toEqual({ loop: cs('success') });
    expect(r.childLinks).toEqual([]);
  });

  it('a call node that was itself COPIED (a rerun of a rerun) carries its link forward', () => {
    const eng = engine([callNode('call'), node('b')], [edge('call', 'b', 'success')]);
    const s = state({ nodes: { call: 'success', b: 'failure' } });
    // What `run.reseeded` folds for a copied call node: no live attempt, the
    // original child recorded instead.
    s.nodes.call = { status: 'success', attempts: 0, retries: 0, sourceChildRunId: 'child_orig' };
    const r = eng.reseedFrontier(s);
    expect(r.childLinks).toEqual([{ callNodeId: 'call', sourceChildRunId: 'child_orig' }]);
  });

  it('a call node OFF the frontier gets no link — it re-runs and spawns a fresh child', () => {
    const eng = engine([node('a'), callNode('call')], [edge('a', 'call', 'success')]);
    const s = state({ nodes: { a: 'success', call: 'failure' } });
    s.nodes.call = { status: 'failure', attempts: 1, retries: 0, currentAttemptId: 'call#0' };
    const r = eng.reseedFrontier(s);
    expect(r.frontier).toEqual(['a']);
    expect(r.childLinks).toEqual([]);
  });

  it('non-call frontier nodes, and a call node with no attempt and no link, get none', () => {
    const eng = engine([node('a'), callNode('call'), node('c')], [edge('a', 'c', 'success')]);
    const r = eng.reseedFrontier(state({ nodes: { a: 'success', call: 'success', c: 'failure' } }));
    expect(r.frontier).toEqual(['a', 'call']);
    expect(r.childLinks).toEqual([]);
  });
});

describe('#1484 OR35 M4 — reseedFrontier from a chosen activity', () => {
  const ok = { status: 'success' as const };

  it('a→b→c, all succeeded, from b copies {a} and re-runs b and c', () => {
    const eng = engine(
      [node('a'), node('b'), node('c')],
      [edge('a', 'b', 'success'), edge('b', 'c', 'success')],
    );
    const r = eng.reseedFrontier(
      state({ nodes: { a: 'success', b: 'success', c: 'success' }, ...ok }),
      { from: 'b' },
    );
    expect(r.frontier).toEqual(['a']);
  });

  it('keeps a successful side branch that is not downstream of the chosen activity', () => {
    // a → b, a → c → d: rerunning b leaves c and d alone.
    const eng = engine(
      [node('a'), node('b'), node('c'), node('d')],
      [edge('a', 'b', 'success'), edge('a', 'c', 'success'), edge('c', 'd', 'success')],
    );
    const r = eng.reseedFrontier(
      state({ nodes: { a: 'success', b: 'success', c: 'success', d: 'success' }, ...ok }),
      { from: 'b' },
    );
    expect(r.frontier).toEqual(['a', 'c', 'd']);
  });

  it('re-runs a join downstream of the chosen activity even when its other input is copied', () => {
    const eng = engine(
      [node('a'), node('b'), node('j')],
      [edge('a', 'j', 'success'), edge('b', 'j', 'success')],
    );
    const r = eng.reseedFrontier(
      state({ nodes: { a: 'success', b: 'success', j: 'success' }, ...ok }),
      { from: 'b' },
    );
    expect(r.frontier).toEqual(['a']);
  });

  it('re-runs a node downstream by an edge that was not taken in the source run', () => {
    // b's failure path h was skipped in R1, but the rerun of b may take it.
    const eng = engine(
      [node('a'), node('b'), node('h'), node('k')],
      [edge('a', 'b', 'success'), edge('b', 'h', 'failure'), edge('a', 'k', 'success')],
    );
    const r = eng.reseedFrontier(
      state({ nodes: { a: 'success', b: 'success', h: 'skipped', k: 'success' }, ...ok }),
      { from: 'b' },
    );
    expect(r.frontier).toEqual(['a', 'k']);
  });

  it('an activity inside a container re-runs the whole container and its downstream', () => {
    const eng = engine(
      [node('a'), node('inner'), node('after')],
      [edge('a', 'loop', 'success'), edge('loop', 'after', 'success')],
      [{ id: 'loop', kind: 'foreach', children: ['inner'], items: '[1]' } as Container],
    );
    const r = eng.reseedFrontier(
      state({
        nodes: { a: 'success', inner: 'success', after: 'success' },
        containers: { loop: cs('success') },
        ...ok,
      }),
      { from: 'inner' },
    );
    expect(r.frontier).toEqual(['a']);
    expect(r.copiedContainers).toEqual({});
  });

  it('a chosen container re-runs itself and its downstream', () => {
    const eng = engine(
      [node('a'), node('inner'), node('after')],
      [edge('a', 'loop', 'success'), edge('loop', 'after', 'success')],
      [{ id: 'loop', kind: 'foreach', children: ['inner'], items: '[1]' } as Container],
    );
    const r = eng.reseedFrontier(
      state({
        nodes: { a: 'success', inner: 'success', after: 'success' },
        containers: { loop: cs('success') },
        ...ok,
      }),
      { from: 'loop' },
    );
    expect(r.frontier).toEqual(['a']);
    expect(r.copiedContainers).toEqual({});
  });
});
