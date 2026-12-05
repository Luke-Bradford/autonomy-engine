import type { EngineEvent, FailureKind } from '@autonomy-studio/shared';
import type { Executor, ExecutorCommand } from '../driver.js';

/** How the stub should resolve a dispatched node. */
export interface NodePlan {
  outcome?: 'success' | 'failure';
  outputs?: Record<string, unknown>;
  error?: string;
  /** The `node.failed.kind` for a `failure` outcome (#1 F0). Default `permanent`. */
  kind?: FailureKind;
  /**
   * #1673 — fail BEFORE `node.dispatched`, as the real executor's pre-flight
   * does (a missing connection, a secret that will not resolve): the attempt
   * yields only a permanent `node.failed` with this error.
   */
  preflightError?: string;
  /** Persisted into `node.dispatched.idempotent` (default `true`). */
  idempotent?: boolean;
  /**
   * Simulate a CRASH mid-dispatch: emit only `node.dispatched` and no terminal
   * event, so the run comes to rest with the node still `dispatched` (exactly
   * the state the boot reconciler must recover). Default `false`.
   */
  hang?: boolean;
  /**
   * Stay IN FLIGHT for this long before yielding the terminal event — a node
   * that is genuinely slow rather than merely unfinished, so a `pump` is still
   * live at a known point in the test.
   *
   * Distinct from `hang`, which never completes. This exists because F2c's whole
   * hazard is a SECOND drive arriving while a FIRST is running, and every other
   * plan here resolves synchronously — a test asserting "the alarm waited its
   * turn" against a synchronous stub proves nothing, because the launcher's
   * drive has already finished before the alarm fires.
   */
  delayMs?: number;
  /**
   * #605 — non-terminal activity events (an `activity.captured`, say) the stub
   * yields in the adapter phase, before the terminal, stamped with this
   * dispatch's ids — the slot the real executor's mapped adapter events use.
   */
  activityEvents?: (at: { runId: string; nodeId: string; attemptId: string }) => EngineEvent[];
  /**
   * #4 A4b slice 1 — concurrency probe: called the moment the stub's
   * "adapter phase" begins, i.e. AFTER `node.dispatched` is yielded (and so
   * folded + durable) and before `gate`/`delayMs`/the terminal event. Lets a
   * test observe wall-clock overlap between two in-flight dispatches.
   */
  onStart?: () => void;
  /**
   * #4 A4b slice 1 — concurrency latch: awaited during the "adapter phase"
   * (after `onStart`, before `delayMs`/the terminal event). A test that wants
   * to HOLD node A in flight until node B reaches a known point resolves this
   * from B's `onStart`. MUST be bounded by the test (race against a timeout
   * that records failure) — an unconditional latch under a serial pump would
   * hang the suite instead of failing it.
   */
  gate?: () => Promise<void>;
}

/** How the stub should resolve a `startChild` (a `call_pipeline` child). */
export interface ChildPlan {
  childOutcome?: 'success' | 'failure';
  outputs?: Record<string, unknown>;
  /** Simulate a crash after `startChild` but before the child returned. */
  hang?: boolean;
}

export interface StubExecutorOptions {
  nodes?: Record<string, NodePlan>;
  child?: ChildPlan;
}

export interface RecordingExecutor extends Executor {
  /** Every `dispatchNode` the driver handed us, as `nodeId#attempt`. */
  readonly dispatched: string[];
  /** Every `startChild` we saw, as `callNodeId#attempt`. */
  readonly startedChildren: string[];
}

/**
 * A deterministic STUB executor for driver/reconciler tests. It STREAMS the
 * events the real P3 executor would produce: a `dispatchNode` yields
 * `node.dispatched` then a terminal `node.succeeded`/`node.failed` (or only
 * `node.dispatched` when the plan says `hang`), and a `startChild` yields a
 * `call.returned` (or nothing when the child hangs). Being an async generator,
 * it honours the crash-safety ordering the driver relies on — `node.dispatched`
 * is yielded (and so folded/durable) before any terminal — the same shape the
 * real executor uses. It performs no real work, so the reduce↔persist loop can
 * be exercised end-to-end against a real DB.
 */
export function makeStubExecutor(opts: StubExecutorOptions = {}): RecordingExecutor {
  const dispatched: string[] = [];
  const startedChildren: string[] = [];

  return {
    dispatched,
    startedChildren,
    async *perform(command: ExecutorCommand, runId: string): AsyncGenerator<EngineEvent> {
      if (command.type === 'dispatchNode') {
        dispatched.push(command.attemptId);
        const plan = opts.nodes?.[command.nodeId] ?? {};
        if (plan.preflightError !== undefined) {
          yield {
            type: 'node.failed',
            runId,
            nodeId: command.nodeId,
            attemptId: command.attemptId,
            error: plan.preflightError,
            kind: 'permanent',
          };
          return;
        }
        yield {
          type: 'node.dispatched',
          runId,
          nodeId: command.nodeId,
          attemptId: command.attemptId,
          idempotent: plan.idempotent ?? true,
          // #1600 C0d — recorded as the real executor records them.
          ...(command.resolvedUserProperties !== undefined
            ? { userProperties: command.resolvedUserProperties }
            : {}),
        };
        if (plan.hang === true) return;
        // AFTER `node.dispatched` is yielded (and so folded + durable), never
        // before: that ordering is the executor's crash-safety contract, and a
        // delay in front of it would make this stub violate the very rule the
        // reconciler's `ready`-vs-`dispatched` recovery depends on. `onStart`/
        // `gate` (A4b concurrency probes) sit in the same "adapter phase" slot.
        plan.onStart?.();
        if (plan.gate !== undefined) await plan.gate();
        if (plan.delayMs !== undefined) {
          await new Promise((resolve) => setTimeout(resolve, plan.delayMs));
        }
        yield* plan.activityEvents?.({
          runId,
          nodeId: command.nodeId,
          attemptId: command.attemptId,
        }) ?? [];
        yield (plan.outcome ?? 'success') === 'success'
          ? {
              type: 'node.succeeded',
              runId,
              nodeId: command.nodeId,
              attemptId: command.attemptId,
              outputs: plan.outputs ?? {},
            }
          : {
              type: 'node.failed',
              runId,
              nodeId: command.nodeId,
              attemptId: command.attemptId,
              error: plan.error ?? 'boom',
              // #1 F0: `permanent` mirrors the parse default, so driver/reconcile
              // cases assert the same behaviour they did pre-F0.
              kind: plan.kind ?? 'permanent',
            };
        return;
      }

      // startChild
      startedChildren.push(command.attemptId);
      if (opts.child?.hang === true) return;
      yield {
        type: 'call.returned',
        runId,
        callNodeId: command.callNodeId,
        attemptId: command.attemptId,
        childRunId: command.childRunId,
        childOutcome: opts.child?.childOutcome ?? 'success',
        outputs: opts.child?.outputs ?? {},
      };
    },
  };
}

/** A {@link makeStubExecutor} whose dispatches are HELD until the test lets them go. */
export interface GatedExecutor extends RecordingExecutor {
  /** How many dispatches have reached the gate (in flight, `node.dispatched` already yielded). */
  readonly held: () => number;
  /** Resolves once at least `n` dispatches are held at the gate. */
  whenHeld(n?: number): Promise<void>;
  /** Lets every held dispatch — and any later one — finish. Idempotent. */
  release(): void;
}

/**
 * #912 — a stub executor that holds EVERY node dispatch in flight until
 * `release()`, for tests of a route's TIMING (answers before / after the
 * downstream drive). Pass it as `buildTestApp({ executor })`: the production
 * wiring settles a one-node run within microtasks, so an HTTP route that awaits
 * the drive and one that discards it are indistinguishable against it.
 *
 * Each dispatch yields `node.dispatched` (folded + durable) and then waits, so the
 * run is genuinely mid-flight, not unstarted. A test MUST `release()` in a
 * `finally`/`afterEach`: a held dispatch keeps its drive (and `app.close()`) open.
 */
export function makeGatedExecutor(opts: StubExecutorOptions = {}): GatedExecutor {
  let held = 0;
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  const waiters: Array<{ n: number; resolve: () => void }> = [];
  const base = makeStubExecutor(opts);

  return {
    get dispatched() {
      return base.dispatched;
    },
    get startedChildren() {
      return base.startedChildren;
    },
    held: () => held,
    whenHeld: (n = 1) =>
      held >= n ? Promise.resolve() : new Promise<void>((resolve) => waiters.push({ n, resolve })),
    release: open,
    async *perform(command: ExecutorCommand, runId: string): AsyncGenerator<EngineEvent> {
      if (command.type !== 'dispatchNode') {
        yield* base.perform(command, runId);
        return;
      }
      // A per-dispatch stub carrying the caller's plan for this node plus the latch.
      const plan = opts.nodes?.[command.nodeId] ?? {};
      const stub = makeStubExecutor({
        ...opts,
        nodes: {
          ...opts.nodes,
          [command.nodeId]: {
            ...plan,
            onStart: () => {
              plan.onStart?.();
              held += 1;
              for (const w of waiters.filter((x) => held >= x.n)) w.resolve();
            },
            gate: async () => {
              await plan.gate?.();
              await opened;
            },
          },
        },
      });
      base.dispatched.push(command.attemptId);
      yield* stub.perform(command, runId);
    },
  };
}
