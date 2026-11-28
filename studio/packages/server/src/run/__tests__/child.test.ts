import { listRunDiagnostics } from '../../repo/run-diagnostics.js';
import sodium from 'libsodium-wrappers';
import { beforeAll, describe, expect, it } from 'vitest';
import type { EngineEvent, NewPipelineVersion, Node } from '@autonomy-studio/shared';
import { CATALOG_VERSION, MAX_CALL_DEPTH } from '@autonomy-studio/shared';
import { archivePipelineRow, createPipeline } from '../../repo/pipelines.js';
import { createPipelineVersion, getPipelineVersion } from '../../repo/pipeline-versions.js';
import { createRun, getRun, listRuns, updateRun } from '../../repo/runs.js';
import { appendWorkspaceEvent } from '../../repo/workspace-events.js';
import { createWorkspaceGit } from '../../repo/workspace-git.js';

import { createConnectorRegistry } from '../../connectors/registry.js';
import { createChildRuns, subscribeChildReturns, type ChildRuns } from '../child.js';
import { createRunDrives } from '../drives.js';
import { createRunEventBus } from '../event-bus.js';
import { createExecutor } from '../executor.js';
import { loadEngineEvents } from '../events.js';
import { startRun, type DocResolver, type Executor, type ExecutorCommand } from '../driver.js';
import { freshDb } from '../../repo/__tests__/helpers.js';
import { makeStubExecutor, type StubExecutorOptions } from './stub-executor.js';
import { refuseToArm } from './stub-alarms.js';
import type { Supervisor } from '../../workers/process-supervisor.js';

type Db = ReturnType<typeof freshDb>['db'];

const noopSupervisor: Supervisor = {
  spawnSupervised: () => {
    throw new Error("no adapter should run: the child pipeline's leaf is stubbed");
  },
  reapAllSupervised: () => Promise.resolve(),
};

/**
 * #796 (P3b) — `call_pipeline` CHILD EXECUTION, end to end.
 *
 * The seam under test is REAL: the real `createExecutor`'s `startChild` branch,
 * the real `createChildRuns` spawn/adopt logic, the real child-return reactor,
 * the real driver and a real DB. Only the LEAF activity dispatch is stubbed —
 * the child pipeline's own nodes resolve through `makeStubExecutor`, exactly as
 * every other driver test resolves a node without standing up a connector.
 */

let KEY: Uint8Array;
beforeAll(async () => {
  await sodium.ready;
  KEY = sodium.randombytes_buf(sodium.crypto_aead_xchacha20poly1305_ietf_KEYBYTES);
});

let seq = 0;
/** A leaf whose OUTPUT CONTRACT is declared on the node (F13a's `config.outputs`
 * override), so the stub can produce a named output the fold accepts. */
function leaf(id: string, outputs: { name: string; type: 'number' | 'string' }[] = []): Node {
  seq += 1;
  return {
    id,
    type: 'http_request',
    config:
      outputs.length > 0
        ? { url: 'https://example.test/x', outputs }
        : { url: 'https://example.test/x' },
    position: { x: seq, y: 0 },
  };
}

function callNode(id: string, pipelineVersionId: string, wait?: boolean): Node {
  seq += 1;
  return {
    id,
    type: 'call_pipeline',
    config: {},
    position: { x: seq, y: 0 },
    call: { pipelineVersionId, params: {}, ...(wait === undefined ? {} : { wait }) },
  };
}

function seedVersion(db: Db, nodes: Node[], ownerId = 'local'): string {
  const pipeline = createPipeline(db, { ownerId, name: `P${(seq += 1)}` });
  const input: NewPipelineVersion = {
    pipelineId: pipeline.id,
    params: [],
    outputs: [],
    nodes,
    edges: [],
    catalogVersion: CATALOG_VERSION,
  };
  return createPipelineVersion(db, input).id;
}

function seedRun(db: Db, pvId: string, ownerId = 'local') {
  return createRun(db, {
    ownerId,
    pipelineVersionId: pvId,
    triggerId: null,
    parentRunId: null,
    params: {},
  });
}

function resolveDocFor(db: Db): DocResolver {
  return (id) => {
    const pv = getPipelineVersion(db, id);
    if (pv === null) throw new Error(`no pv ${id}`);
    return pv;
  };
}

/**
 * A driver boundary whose executor runs the REAL `startChild` branch and stubs
 * only `dispatchNode`. Composed rather than mocked so the code path a real
 * server takes — executor → `childRuns` → driver → executor — is the one under
 * test, closed with the same lazy closure `index.ts` uses.
 */
function boundary(
  db: Db,
  nodeOutputs: Record<string, Record<string, unknown>> = {},
  nodePlans: StubExecutorOptions['nodes'] = {},
  /** #796 item 2 — run before `call.detached` is handed to the pump, to open
   * the window where the kicked child finishes first. */
  holdDetach?: () => Promise<void>,
) {
  const resolveDoc = resolveDocFor(db);
  const drives = createRunDrives();
  const bus = createRunEventBus();
  const stub = makeStubExecutor({
    nodes: {
      ...Object.fromEntries(
        Object.entries(nodeOutputs).map(([id, outputs]) => [id, { outcome: 'success', outputs }]),
      ),
      ...nodePlans,
    },
  });
  // Assigned once, below — the lazy closure the executor holds resolves it long
  // after this function returns, exactly as `index.ts`'s wiring does.
  // eslint-disable-next-line prefer-const
  let childRuns: ChildRuns;
  const real = createExecutor({
    db,
    masterKey: KEY,
    resolveDoc,
    adapters: createConnectorRegistry({ supervisor: noopSupervisor }),
    childRuns: {
      ensure: (c, p) => childRuns.ensure(c, p),
      kick: (r) => childRuns.kick(r),
      result: (id) => childRuns.result(id),
    },
  });
  async function* startChildHeld(
    command: ExecutorCommand,
    runId: string,
  ): AsyncGenerator<EngineEvent> {
    for await (const e of real.perform(command, runId)) {
      if (e.type === 'call.detached' && holdDetach !== undefined) await holdDetach();
      yield e;
    }
  }
  const executor: Executor = {
    perform: (command: ExecutorCommand, runId: string) =>
      command.type === 'startChild' ? startChildHeld(command, runId) : stub.perform(command, runId),
  };
  const deps = { db, resolveDoc, executor, alarms: refuseToArm, drives, bus };
  childRuns = createChildRuns(deps);
  const unsubscribe = subscribeChildReturns({ ...deps, bus, childRuns });
  return { ...deps, childRuns, unsubscribe, stub };
}

/** Let the reactor's `queueMicrotask` + the kicked child's drive settle. */
async function settle(drives: ReturnType<typeof createRunDrives>): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    await new Promise((r) => setTimeout(r, 0));
    await drives.whenIdle();
    if (drives.idle()) return;
  }
}

describe('#796 — a call node runs a REAL child', () => {
  it('spawns the child, announces it, and folds its outputs when it finishes', async () => {
    const { db } = freshDb();
    const childPv = seedVersion(db, [leaf('work', [{ name: 'answer', type: 'number' }])]);
    const parentPv = seedVersion(db, [callNode('caller', childPv)]);
    const run = seedRun(db, parentPv);
    const b = boundary(db, { work: { answer: 42 } });

    // The parent's own drive returns with the call node WAITING — the child is
    // in flight, not awaited. That is the whole design (see `child.ts`).
    // Through the drive LOCK, as the launcher does — otherwise the reactor's
    // own `driveRun` can interleave with the parent's first pump.
    const state = await b.drives.serialize(run.id, () => startRun(b, run));
    expect(state.nodes.caller!.status).toBe('waiting');

    // The announcement precedes the result, always: the child row exists before
    // `call.started` is appended, and the result cannot be folded before it.
    const early = types(db, run.id);
    expect(early.slice(0, 2)).toEqual(['run.started', 'call.started']);

    await settle(b.drives);

    // The child ran as a real run, linked to its parent.
    const children = listRuns(db, { parentRunId: run.id });
    expect(children).toHaveLength(1);
    const child = children[0]!;
    expect(child.status).toBe('success');
    expect(child.ownerId).toBe('local');
    expect(child.triggerId).toBeNull();

    // Its id IS the reducer's deterministic childRunId — that identity is what
    // makes the spawn idempotent, and the reducer re-derives it to accept the
    // result.
    const announced = loadEngineEvents(db, run.id).find((e) => e.type === 'call.started');
    expect(announced).toMatchObject({ callNodeId: 'caller', childRunId: child.id });

    // …and the parent finished, folding the child's outputs under the call node.
    expect(types(db, run.id)).toEqual([
      'run.started',
      'call.started',
      'call.returned',
      'run.finished',
    ]);
    const returned = loadEngineEvents(db, run.id).find((e) => e.type === 'call.returned');
    expect(returned).toMatchObject({
      childOutcome: 'success',
      outputs: { outputs: {}, nodes: { work: { answer: 42 } } },
    });
    expect(getRun(db, run.id)!.status).toBe('success');
    b.unsubscribe();
  });

  it('#1567 records the params passed and the version the child pins, on call.started', async () => {
    const { db } = freshDb();
    const childPipeline = createPipeline(db, { ownerId: 'local', name: `P${(seq += 1)}` });
    const childPv = createPipelineVersion(db, {
      pipelineId: childPipeline.id,
      params: [{ name: 'region', type: 'string', required: false }],
      outputs: [],
      nodes: [leaf('work')],
      edges: [],
      catalogVersion: CATALOG_VERSION,
    }).id;
    const caller: Node = {
      ...callNode('caller', childPv),
      call: { pipelineVersionId: childPv, params: { region: "eu-${concat('we', 'st')}" } },
    };
    const run = seedRun(db, seedVersion(db, [caller]));
    const b = boundary(db, { work: {} });
    await b.drives.serialize(run.id, () => startRun(b, run));
    await settle(b.drives);
    const announced = loadEngineEvents(db, run.id).find((e) => e.type === 'call.started');
    expect(announced).toMatchObject({ childPipelineVersionId: childPv });
    const params = announced?.type === 'call.started' ? announced.params : undefined;
    expect(JSON.parse(params?.text ?? '{}')).toEqual({ region: 'eu-west' });
    b.unsubscribe();
  });

  it('a FAILING child fails the parent and still hands back what it produced', async () => {
    const { db } = freshDb();
    const childPv = seedVersion(db, [leaf('work')]);
    const parentPv = seedVersion(db, [callNode('caller', childPv)]);
    const run = seedRun(db, parentPv);
    // An EXPLICIT failure plan. An unplanned node would also end the child
    // `failure`, but for an unrelated reason — the stub defaults to SUCCESS with
    // `{}` outputs, which the fold then rejects against `http_request`'s declared
    // `status`/`body`/`headers` contract. Saying "the stub fails it" would have
    // been a comment describing a mechanism that is not the one running.
    const b = boundary(db, {}, { work: { outcome: 'failure', error: 'boom' } });

    await startRun(b, run);
    await settle(b.drives);

    const returned = loadEngineEvents(db, run.id).find((e) => e.type === 'call.returned');
    expect(returned).toMatchObject({ childOutcome: 'failure' });
    expect(getRun(db, run.id)!.status).toBe('failure');
    b.unsubscribe();
  });

  it('RESUMES an adopted child whose log is already seeded (crash mid-child)', async () => {
    // The path a fresh spawn never exercises, and the one that deadlocked before
    // it had a test: `kick` on a child that has a log but no terminal event.
    // `startRun` refuses a non-empty log, so this must go through `driveRun` —
    // which takes the child's OWN drive lock, and `drives.serialize` is a
    // non-reentrant `pLimit(1)`, so kicking from inside the lock hangs forever.
    const { db } = freshDb();
    const childPv = seedVersion(db, [leaf('work', [{ name: 'answer', type: 'number' }])]);
    const parentPv = seedVersion(db, [callNode('caller', childPv)]);
    const run = seedRun(db, parentPv);

    // Crash the child mid-dispatch: the stub emits `node.dispatched` and no
    // terminal, so the child comes to rest `running` with a seeded log.
    const crashing = boundary(db, {}, { work: { hang: true } });
    await crashing.drives.serialize(run.id, () => startRun(crashing, run));
    await settle(crashing.drives);
    const child = listRuns(db, { parentRunId: run.id })[0]!;
    expect(loadEngineEvents(db, child.id).length).toBeGreaterThan(0);
    expect(child.status).toBe('running');
    crashing.unsubscribe();

    // Restart: a boundary that CAN complete the leaf re-kicks the same child.
    const b = boundary(db, { work: { answer: 7 } });
    await Promise.race([
      (async () => {
        b.childRuns.kick(child);
        await settle(b.drives);
      })(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('kick deadlocked')), 4000)),
    ]);

    // The property under test is that the kick SETTLES rather than hanging (the
    // race above is the assertion) and spawns no twin. It deliberately does NOT
    // assert the child completed: recovering a node crashed mid-dispatch is the
    // BOOT RECONCILER's job, not a plain re-drive's, and `driveRun` correctly
    // leaves an in-flight `dispatched` node alone.
    expect(listRuns(db, { parentRunId: run.id })).toHaveLength(1);
    b.unsubscribe();
  });

  it('ADOPTS an existing child on a re-emitted startChild — never a second run', async () => {
    // The crash-replay path: boot reconcile re-emits `startChild` for a
    // `waiting` call node. The deterministic id must find the child that
    // already exists rather than spawn a twin.
    const { db } = freshDb();
    const childPv = seedVersion(db, [leaf('work', [{ name: 'answer', type: 'number' }])]);
    const parentPv = seedVersion(db, [callNode('caller', childPv)]);
    const run = seedRun(db, parentPv);
    const b = boundary(db, { work: { answer: 1 } });

    await startRun(b, run);
    await settle(b.drives);
    const first = listRuns(db, { parentRunId: run.id });
    expect(first).toHaveLength(1);

    // Re-issue the SAME command the reducer would re-emit after a restart.
    const command = {
      type: 'startChild' as const,
      wait: true,
      callNodeId: 'caller',
      attemptId: 'caller#0',
      childRunId: first[0]!.id,
      pipelineVersionId: childPv,
      params: {},
    };
    const again = b.childRuns.ensure(command, run.id);
    expect(again.ok).toBe(true);
    if (!again.ok) throw new Error('unreachable');
    expect(again.run.id).toBe(first[0]!.id);
    expect(again.terminal).toBe(true); // already finished → resolve, don't re-kick
    expect(again.announced).toBe(true); // already announced → don't double-announce
    expect(listRuns(db, { parentRunId: run.id })).toHaveLength(1);
    b.unsubscribe();
  });
});

describe('#1600 C12b — a child hands its parent a Pipeline return value', () => {
  /** A version with edges and variables, which `seedVersion` does not take. */
  function seedDoc(db: Db, nodes: Node[], edges: NewPipelineVersion['edges']): string {
    const pipeline = createPipeline(db, { ownerId: 'local', name: `P${(seq += 1)}` });
    return createPipelineVersion(db, {
      pipelineId: pipeline.id,
      params: [],
      outputs: [],
      variables: [{ name: 'got', type: 'number', default: 0 }],
      nodes,
      edges,
      catalogVersion: CATALOG_VERSION,
    }).id;
  }
  const returner = (): Node => ({
    id: 'ret',
    type: 'set_variable',
    config: {
      operation: 'return',
      returnValues: [
        { key: 'total', type: 'number', content: '${nodes.work.output.answer}' },
        { key: 'label', type: 'string', content: 'done' },
      ],
    },
    position: { x: (seq += 1), y: 0 },
  });
  const reader = (ref: string): Node => ({
    id: 'use',
    type: 'set_variable',
    config: { variable: 'got', value: `\${${ref}}` },
    position: { x: (seq += 1), y: 0 },
  });
  const childDoc = (db: Db) =>
    seedDoc(
      db,
      [leaf('work', [{ name: 'answer', type: 'number' }]), returner()],
      [{ id: 'w-r', from: 'work', to: 'ret', on: 'success' }],
    );

  it('the parent reads output.pipelineReturnValue.<key> from the call node', async () => {
    const { db } = freshDb();
    const childPv = childDoc(db);
    const parentPv = seedDoc(
      db,
      [callNode('caller', childPv), reader('nodes.caller.output.pipelineReturnValue.total')],
      [{ id: 'c-u', from: 'caller', to: 'use', on: 'success' }],
    );
    const run = seedRun(db, parentPv);
    const b = boundary(db, { work: { answer: 42 } });
    await b.drives.serialize(run.id, () => startRun(b, run));
    await settle(b.drives);

    const returned = loadEngineEvents(db, run.id).find((e) => e.type === 'call.returned');
    expect(returned).toMatchObject({
      childOutcome: 'success',
      outputs: {
        outputs: {},
        nodes: expect.objectContaining({ work: { answer: 42 } }),
        pipelineReturnValue: { total: 42, label: 'done' },
      },
    });
    expect(loadEngineEvents(db, run.id)).toContainEqual(
      expect.objectContaining({ type: 'variable.set', name: 'got', value: 42 }),
    );
    expect(getRun(db, run.id)!.status).toBe('success');
    b.unsubscribe();
  });

  it('a key the child does not return fails the parent, as in ADF', async () => {
    const { db } = freshDb();
    const childPv = childDoc(db);
    const parentPv = seedDoc(
      db,
      [callNode('caller', childPv), reader('nodes.caller.output.pipelineReturnValue.nope')],
      [{ id: 'c-u', from: 'caller', to: 'use', on: 'success' }],
    );
    const run = seedRun(db, parentPv);
    const b = boundary(db, { work: { answer: 42 } });
    await b.drives.serialize(run.id, () => startRun(b, run));
    await settle(b.drives);

    expect(loadEngineEvents(db, run.id).some((e) => e.type === 'variable.set')).toBe(false);
    expect(getRun(db, run.id)!.status).toBe('failure');
    b.unsubscribe();
  });
});

describe('#796 item 2 — wait: false detaches the parent from its child', () => {
  it('the parent SUCCEEDS once the child is started; the failing child runs on and returns nothing', async () => {
    const { db } = freshDb();
    const childPv = seedVersion(db, [leaf('work')]);
    const parentPv = seedVersion(db, [callNode('caller', childPv, false)]);
    const run = seedRun(db, parentPv);
    const b = boundary(db, {}, { work: { outcome: 'failure', error: 'boom' } });

    await b.drives.serialize(run.id, () => startRun(b, run));
    await settle(b.drives);

    expect(types(db, run.id)).toEqual([
      'run.started',
      'call.started',
      'call.detached',
      'run.finished',
    ]);
    expect(getRun(db, run.id)!.status).toBe('success');
    const children = listRuns(db, { parentRunId: run.id });
    expect(children).toHaveLength(1);
    expect(children[0]!.status).toBe('failure'); // it really ran, to its own end
    b.unsubscribe();
  });

  it('a child that finishes BEFORE the detach lands does not resolve the node with its result', async () => {
    const { db } = freshDb();
    const childPv = seedVersion(db, [leaf('work')]);
    const parentPv = seedVersion(db, [callNode('caller', childPv, false)]);
    const run = seedRun(db, parentPv);
    const childTerminal = async (): Promise<void> => {
      for (let i = 0; i < 400; i += 1) {
        const [c] = listRuns(db, { parentRunId: run.id });
        if (c !== undefined && (c.status === 'failure' || c.status === 'success')) break;
        await new Promise((r) => setTimeout(r, 5));
      }
      // …and let the reactor's microtask + its out-of-band append run.
      for (let i = 0; i < 10; i += 1) await new Promise((r) => setTimeout(r, 0));
    };
    const b = boundary(db, {}, { work: { outcome: 'failure', error: 'boom' } }, childTerminal);

    await b.drives.serialize(run.id, () => startRun(b, run));
    await settle(b.drives);

    expect(listRuns(db, { parentRunId: run.id })[0]!.status).toBe('failure');
    expect(types(db, run.id)).not.toContain('call.returned');
    expect(getRun(db, run.id)!.status).toBe('success');
    b.unsubscribe();
  });
});

describe('#796 — the spawn seam REFUSES rather than throwing', () => {
  let probe = 0;
  function ensureAgainst(db: Db, pvId: string, parentRunId: string) {
    const b = boundary(db);
    probe += 1;
    const out = b.childRuns.ensure(
      {
        type: 'startChild',
        wait: true,
        callNodeId: 'caller',
        attemptId: 'caller#0',
        // A DISTINCT id per probe: `ensure` adopts an existing child before it
        // re-checks anything, so a shared id would make the second probe a
        // no-op adoption and silently pass whatever it meant to refuse.
        childRunId: `child_probe${probe}`,
        pipelineVersionId: pvId,
        params: {},
      },
      parentRunId,
    );
    b.unsubscribe();
    return out;
  }

  it('refuses a child pipeline owned by ANOTHER owner', () => {
    // `validateCallGraph` resolves callees through an owner-scoped resolver and
    // SKIPS one it cannot see, so a cross-owner target passes save-time checks.
    const { db } = freshDb();
    const foreignPv = seedVersion(db, [leaf('work')], 'someone-else');
    const parentPv = seedVersion(db, [callNode('caller', foreignPv)]);
    const run = seedRun(db, parentPv);
    const out = ensureAgainst(db, foreignPv, run.id);
    expect(out.ok).toBe(false);
    expect(listRuns(db, { parentRunId: run.id })).toHaveLength(0);
    // The reason is the operator-facing text that lands in the parent's DURABLE
    // log, so it must not be an existence oracle for another owner's version: a
    // foreign version reads exactly as a missing one. The precise cause is the
    // server log's.
    const missing = ensureAgainst(db, 'pv_gone', run.id);
    const reasonOf = (r: typeof out) => (r.ok ? undefined : r.reason);
    expect(reasonOf(out)).toBe(reasonOf(missing)?.replace('pv_gone', foreignPv));
    expect(reasonOf(out)).toMatch(/was not found/);
    expect(reasonOf(out)).not.toMatch(/owner/);
  });

  it('refuses an ARCHIVED child pipeline (the dispatch guard `fire()` applies)', () => {
    const { db } = freshDb();
    const childPv = seedVersion(db, [leaf('work')]);
    const parentPv = seedVersion(db, [callNode('caller', childPv)]);
    const run = seedRun(db, parentPv);
    archivePipelineRow(db, getPipelineVersion(db, childPv)!.pipelineId);
    const out = ensureAgainst(db, childPv, run.id);
    expect(out.ok).toBe(false);
    expect(out.ok === false && out.reason).toMatch(/archived/);
  });

  it('refuses an UNRESOLVABLE child version (A9/#516) instead of throwing', () => {
    const { db } = freshDb();
    const parentPv = seedVersion(db, [leaf('a')]);
    const run = seedRun(db, parentPv);
    const out = ensureAgainst(db, 'pv_gone', run.id);
    expect(out.ok).toBe(false);
    expect(out.ok === false && out.reason).toBe("child pipeline version 'pv_gone' was not found");
  });

  it('refuses rather than THROWING when a call inside the seam throws (A9/#516)', () => {
    // The contract is that a child which cannot be spawned fails that ONE call
    // node. A throw escaping `ensure` reaches the pump's stream-error path, which
    // terminalizes the WHOLE PARENT RUN as `interrupted` — and repeats on every
    // boot, because the reconciler re-emits `startChild` for a `waiting` call
    // node. Guarding only the calls that obviously throw made the contract true
    // just for the failures already thought of, so this pins totality itself:
    // an unparseable stored `params` blob makes `createRun`'s `NewRunSchema.parse`
    // throw a `ZodError`, which is NOT one of the hand-guarded calls.
    const { db } = freshDb();
    const childPv = seedVersion(db, [leaf('work')]);
    const parentPv = seedVersion(db, [callNode('caller', childPv)]);
    const run = seedRun(db, parentPv);
    const b = boundary(db);
    let out: ReturnType<ChildRuns['ensure']> | undefined;
    expect(() => {
      out = b.childRuns.ensure(
        {
          type: 'startChild',
          wait: true,
          callNodeId: 'caller',
          attemptId: 'caller#0',
          childRunId: 'child_throws',
          pipelineVersionId: childPv,
          // `NewRunSchema` requires a record; a non-object reaches `createRun`
          // past `assertJsonReplaySafe` (which objects to cycles/functions, not
          // to a bare string) and throws there.
          params: 'not-a-record' as unknown as Record<string, unknown>,
        },
        run.id,
      );
    }).not.toThrow();
    expect(out?.ok).toBe(false);
    // A thrown error's message is arbitrary internal text (here a ZodError dump);
    // it goes to the server log, never into the durable event.
    expect(out?.ok === false && out.reason).toBe(
      'the child run could not be created — the server log has the cause',
    );
    expect(listRuns(db, { parentRunId: run.id })).toHaveLength(0);
    b.unsubscribe();
  });

  it('names a non-replay-safe param by PATH, never by value', () => {
    // The one refusal whose durable text comes from a thrown message — allowed
    // because `jsonReplaySafetyErrors` is path-only by contract.
    const { db } = freshDb();
    const childPv = seedVersion(db, [leaf('work')]);
    const parentPv = seedVersion(db, [callNode('caller', childPv)]);
    const run = seedRun(db, parentPv);
    const b = boundary(db);
    const out = b.childRuns.ensure(
      {
        type: 'startChild',
        wait: true,
        callNodeId: 'caller',
        attemptId: 'caller#0',
        childRunId: 'child_unsafe',
        pipelineVersionId: childPv,
        params: { ratio: -Infinity },
      },
      run.id,
    );
    expect(out.ok === false && out.reason).toBe(
      'call_pipeline params.ratio: non-finite number refused (cannot be durably replayed)',
    );
    expect(listRuns(db, { parentRunId: run.id })).toHaveLength(0);
    b.unsubscribe();
  });

  it('carries the refusal REASON onto the parent’s call.returned, end to end', async () => {
    // Before this the reason reached only the server log, so the run page could
    // say a call node failed but never why. Through the REAL executor branch.
    const { db } = freshDb();
    const childPv = seedVersion(db, [leaf('work')]);
    const parentPv = seedVersion(db, [callNode('caller', childPv)]);
    const run = seedRun(db, parentPv);
    archivePipelineRow(db, getPipelineVersion(db, childPv)!.pipelineId);
    const b = boundary(db);
    const state = await b.drives.serialize(run.id, () => startRun(b, run));
    expect(state.nodes.caller!.status).toBe('failure');
    const returned = loadEngineEvents(db, run.id).find((e) => e.type === 'call.returned');
    expect(returned).toMatchObject({
      childOutcome: 'failure',
      reason: 'child pipeline is archived',
    });
    b.unsubscribe();
  });

  it('refuses past MAX_CALL_DEPTH hops, counted over the parentRunId chain', () => {
    // The save-time DFS follows LITERAL targets only, so a `${}` target arrives
    // here having been bounded by nothing yet — the check below is the whole of
    // its bound (#1011). Build a chain of ancestor rows by hand and check the
    // boundary exactly: MAX_CALL_DEPTH hops are legal, one more is not.
    const { db } = freshDb();
    const childPv = seedVersion(db, [leaf('work')]);
    const parentPv = seedVersion(db, [callNode('caller', childPv)]);
    let ancestorId: string | null = null;
    const chain: string[] = [];
    for (let i = 0; i <= MAX_CALL_DEPTH; i += 1) {
      const r: { id: string } = createRun(db, {
        ownerId: 'local',
        pipelineVersionId: parentPv,
        triggerId: null,
        parentRunId: ancestorId,
        params: {},
      });
      chain.push(r.id);
      ancestorId = r.id;
    }
    // chain[MAX_CALL_DEPTH - 1] is at MAX_CALL_DEPTH - 1 hops: its child is the
    // MAX_CALL_DEPTH-th hop and is allowed.
    expect(ensureAgainst(db, childPv, chain[MAX_CALL_DEPTH - 1]!).ok).toBe(true);
    // chain[MAX_CALL_DEPTH] is at MAX_CALL_DEPTH hops: its child would be one too many.
    const tooDeep = ensureAgainst(db, childPv, chain[MAX_CALL_DEPTH]!);
    expect(tooDeep.ok).toBe(false);
    expect(tooDeep.ok === false && tooDeep.reason).toMatch(/depth/);
  });
});

describe('#1483 — a call follows its child pipeline, or stays pinned', () => {
  type Binding = 'pin' | 'latest' | 'live';
  const OWNER = 'local';

  /** One child pipeline with `n` saved versions; each version's leaf answers its number. */
  function childVersions(db: Db, n: number) {
    const pipeline = createPipeline(db, { ownerId: OWNER, name: `Child${(seq += 1)}` });
    const ids: string[] = [];
    for (let i = 0; i < n; i += 1) {
      ids.push(
        createPipelineVersion(db, {
          pipelineId: pipeline.id,
          params: [],
          outputs: [{ name: 'total_rows', type: 'number', value: '${nodes.work.output.answer}' }],
          nodes: [leaf('work', [{ name: 'answer', type: 'number' }])],
          edges: [],
          catalogVersion: CATALOG_VERSION,
        }).id,
      );
    }
    return { pipeline, ids };
  }

  function boundCall(id: string, anchor: string, binding: Binding): Node {
    const n = callNode(id, anchor);
    return { ...n, call: { ...n.call!, ...(binding === 'pin' ? {} : { binding }) } };
  }

  async function runParent(db: Db, parentPv: string) {
    const run = seedRun(db, parentPv);
    const b = boundary(db, { work: { answer: 86 } });
    await b.drives.serialize(run.id, () => startRun(b, run));
    await settle(b.drives);
    b.unsubscribe();
    const child = listRuns(db, { parentRunId: run.id })[0];
    const started = loadEngineEvents(db, run.id).find((e) => e.type === 'call.started');
    return { run, child, started };
  }

  function connectAndPublish(db: Db, pipelineResourceId: string, to: string, connect: boolean) {
    if (connect) {
      createWorkspaceGit(db, {
        ownerId: OWNER,
        repoUrl: '/repos/r',
        collabBranch: 'main',
        workingBranch: 'studio/work',
        observedCollabHead: null,
        lastFetchAt: null,
        lastFetchError: null,
      });
    }
    appendWorkspaceEvent(db, OWNER, {
      type: 'pipeline.published',
      pipeline: pipelineResourceId,
      from: null,
      to,
      commit: 'c',
      blob: 'b',
      by: 'user_1',
    });
  }

  it('Follow latest: after a new child version is saved, the next run uses it', async () => {
    const { db } = freshDb();
    const { pipeline, ids } = childVersions(db, 1);
    const parentPv = seedVersion(db, [boundCall('caller', ids[0]!, 'latest')]);

    const first = await runParent(db, parentPv);
    expect(first.child!.pipelineVersionId).toBe(ids[0]);

    // Someone edits and saves the child: v2.
    const v2 = createPipelineVersion(db, {
      pipelineId: pipeline.id,
      params: [],
      outputs: [],
      nodes: [leaf('work', [{ name: 'answer', type: 'number' }])],
      edges: [],
      catalogVersion: CATALOG_VERSION,
    }).id;
    const next = await runParent(db, parentPv);
    expect(next.child!.pipelineVersionId).toBe(v2);
    // The run records the version it resolved to, not the anchor.
    expect(next.started).toMatchObject({ childPipelineVersionId: v2 });
    expect(getRun(db, next.run.id)!.status).toBe('success');
  });

  it('Pin: a new child version does not move the call', async () => {
    const { db } = freshDb();
    const { ids } = childVersions(db, 2);
    const parentPv = seedVersion(db, [boundCall('caller', ids[0]!, 'pin')]);
    const { child, started } = await runParent(db, parentPv);
    expect(child!.pipelineVersionId).toBe(ids[0]);
    expect(started).toMatchObject({ childPipelineVersionId: ids[0] });
  });

  it('Follow live: publishing v3 moves the call to v3', async () => {
    const { db } = freshDb();
    const { pipeline, ids } = childVersions(db, 3);
    const parentPv = seedVersion(db, [boundCall('caller', ids[0]!, 'live')]);

    connectAndPublish(db, pipeline.resourceId, ids[1]!, true);
    expect((await runParent(db, parentPv)).child!.pipelineVersionId).toBe(ids[1]);

    connectAndPublish(db, pipeline.resourceId, ids[2]!, false);
    expect((await runParent(db, parentPv)).child!.pipelineVersionId).toBe(ids[2]);
  });

  it('Follow live with nothing published fails the call node and says why', async () => {
    const { db } = freshDb();
    const { ids } = childVersions(db, 1);
    createWorkspaceGit(db, {
      ownerId: OWNER,
      repoUrl: '/repos/r',
      collabBranch: 'main',
      workingBranch: 'studio/work',
      observedCollabHead: null,
      lastFetchAt: null,
      lastFetchError: null,
    });
    const parentPv = seedVersion(db, [boundCall('caller', ids[0]!, 'live')]);
    const { run, child } = await runParent(db, parentPv);
    expect(child).toBeUndefined();
    const returned = loadEngineEvents(db, run.id).find((e) => e.type === 'call.returned');
    expect(returned).toMatchObject({ childOutcome: 'failure' });
    expect(returned?.type === 'call.returned' && returned.reason).toMatch(/no published version/);
    expect(getRun(db, run.id)!.status).toBe('failure');
  });

  it('a child output total_rows is readable as ${nodes.call.output.outputs.total_rows}', async () => {
    const { db } = freshDb();
    const { ids } = childVersions(db, 1);
    const parentPipeline = createPipeline(db, { ownerId: OWNER, name: `Parent${(seq += 1)}` });
    const parentPv = createPipelineVersion(db, {
      pipelineId: parentPipeline.id,
      params: [],
      outputs: [],
      variables: [{ name: 'got', type: 'number', default: 0 }],
      nodes: [
        boundCall('call', ids[0]!, 'pin'),
        {
          id: 'use',
          type: 'set_variable',
          config: { variable: 'got', value: '${nodes.call.output.outputs.total_rows}' },
          position: { x: (seq += 1), y: 0 },
        },
      ],
      edges: [{ id: 'c-u', from: 'call', to: 'use', on: 'success' }],
      catalogVersion: CATALOG_VERSION,
    }).id;
    const { run, child } = await runParent(db, parentPv);
    // The child recorded its named output on run.finished…
    expect(loadEngineEvents(db, child!.id).find((e) => e.type === 'run.finished')).toMatchObject({
      outputs: { total_rows: 86 },
    });
    // …and the parent read it by name.
    expect(loadEngineEvents(db, run.id)).toContainEqual(
      expect.objectContaining({ type: 'variable.set', name: 'got', value: 86 }),
    );
    expect(getRun(db, run.id)!.status).toBe('success');
  });
});

function types(db: Db, runId: string): string[] {
  return loadEngineEvents(db, runId).map((e) => e.type);
}

describe('#1041 — a kick queued behind the orphan sweep does not resurrect the child', () => {
  /**
   * The sweep terminalizes an empty-log orphan by ROW PATCH — `terminalizeInterrupted`'s
   * no-events branch appends nothing — so `terminalFactFromLog` still answers `null`
   * for it. `kick`'s locked decision was log-only, so a kick already queued on the
   * child's `pLimit(1)` when the sweep took the lock would fall into the empty-log
   * branch and `startRun` the swept child back to `running`, carrying the sweep's
   * `finishedAt` with it (`syncRunLifecycle` only ever carries an existing one
   * forward). The row check closes it, with the SAME predicate `ensure` already
   * applies before it ever issues a kick.
   */
  it('returns settled for a row-terminal child, appending nothing', async () => {
    const { db } = freshDb();
    const childPv = seedVersion(db, [leaf('work')]);
    const child = createRun(db, {
      ownerId: 'local',
      pipelineVersionId: childPv,
      triggerId: null,
      parentRunId: seedRun(db, seedVersion(db, [leaf('a')])).id,
      params: {},
    });
    const b = boundary(db);
    updateRun(db, child.id, { status: 'interrupted', finishedAt: 1_700_000_000_000 });

    b.childRuns.kick(child);
    await settle(b.drives);

    expect(loadEngineEvents(db, child.id)).toEqual([]);
    const row = getRun(db, child.id)!;
    expect(row.status).toBe('interrupted');
    expect(row.finishedAt).toBe(1_700_000_000_000);
    b.unsubscribe();
  });
});

describe('#1367 — a child refused at start says why', () => {
  it('records a `start` diagnostic when a kicked child cannot resolve its params', async () => {
    const { db } = freshDb();
    const child = createRun(db, {
      ownerId: 'local',
      pipelineVersionId: seedVersion(db, [leaf('work')]),
      triggerId: null,
      parentRunId: seedRun(db, seedVersion(db, [leaf('a')])).id,
      params: { nope: 1 },
    });
    const b = boundary(db);

    b.childRuns.kick(child);
    await settle(b.drives);

    expect(getRun(db, child.id)!.status).toBe('interrupted');
    expect(listRunDiagnostics(db, child.id).map((d) => [d.phase, d.message])).toEqual([
      ['start', "The run did not start: override for undeclared param 'nope'"],
    ]);
    b.unsubscribe();
  });
});
