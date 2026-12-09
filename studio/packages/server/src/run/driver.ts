import {
  AGENT_CLI_CONNECTION_KIND,
  captureEvaluation,
  createEngine,
  DEFAULT_WORKSPACE_SETTINGS,
  resolveRunParams,
  DEFAULT_RETRY_INTERVAL_SECONDS,
  resolveDocNode,
  EngineEventSchema,
  FAILURE_CODES,
  MAX_WAIT_SECONDS,
  ParamResolveError,
  type ArmWakeupInput,
  type CancelSource,
  type Engine,
  type EngineCommand,
  type EngineEvent,
  type PipelineVersion,
  type Run,
  TERMINAL_RUN_STATUS,
  type RunLifecycleStatus,
  type RunState,
  type ScheduledWakeup,
  type TriggerContext,
} from '@autonomy-studio/shared';
import pLimit from 'p-limit';
import { getRun, updateRun } from '../repo/runs.js';
import { getWorkspaceSettings } from '../repo/workspace-settings.js';
import { isDeterministicRowCorruption } from '../repo/row-corruption.js';
import { getConnection } from '../repo/connections.js';
import { recordConnectionQuotaExhaustion } from '../repo/connection-quota.js';
import { getPipelineVersion } from '../repo/pipeline-versions.js';
import {
  getExternalWaitByAttempt,
  recordExternalWait,
  stampExternalWaitExpiry,
} from '../repo/external-waits.js';
import { hashExternalWaitToken } from '../webhooks/external-wait-token.js';
import type { Db } from '../repo/types.js';
import type { RunDrives } from './drives.js';
import { childNeverStarted, runCancelledFailure, type RunCancels } from './cancel.js';
import type { RunEventBus } from './event-bus.js';
import {
  appendAndFold,
  appendEngineEvent,
  stampEvent,
  hasRunStartedFact,
  loadEngineEvents,
  terminalFactFromLog,
} from './events.js';
import { maxRunEventSeq } from '../repo/run-events.js';
import { recordRunDiagnostics } from '../repo/run-diagnostics.js';
import { GlobalStartError, resolveRunGlobals } from './globals.js';

/**
 * P2d — the run DRIVER: the one impure boundary that turns the pure reducer's
 * COMMANDS into durable side effects and folds the resulting EVENTS back. The
 * engine (`@autonomy-studio/shared`) has no I/O; the driver owns the DB writes
 * and the executor hand-off, so the reducer stays replayable.
 *
 * The loop (per the P2 spec's "commands out, state changes only on events"):
 *   1. the reducer emits commands (`dispatchNode` / `startChild` / `finishRun`);
 *   2. the driver PERFORMS each command, producing durable event(s);
 *   3. each event is APPENDED to `run_events` and then FOLDED — only the fold
 *      changes state — yielding the next batch of commands;
 *   4. repeat until the queue drains or the run reaches a terminal fact.
 * A crash between "command emitted" and "event appended" simply re-emits the
 * command on the next replay (boot reconcile), so no work is lost or doubled.
 *
 * The EXECUTOR (which actually runs an activity via its connector) is injected:
 * P2 tests pass a synchronous STUB; P3 supplies the real `p-limit` worker pool.
 * The driver owns nothing connector-specific — it only sequences reduce↔persist.
 */

/**
 * Resolve a run's immutable pipeline version (its graph + declared params).
 *
 * CONTRACT (#508/#515): a resolver MUST throw {@link DocUnresolvableError} — and
 * only that — when the version cannot be resolved: the row is GONE, or it is
 * present but UNPARSEABLE (both permanent for an immutable row). Any OTHER throw
 * is treated by callers as a TRANSIENT fault (a DB blip). The boot reconciler
 * keys off this distinction: a `DocUnresolvableError` means the run can never be
 * driven again (versions are immutable — a missing one never returns), so it is
 * terminalized `interrupted`; a transient throw leaves the run `running` for the
 * next boot. Collapsing the two would either strand a healthy run behind a blip
 * or leak a permanently-dead run's slot forever — fail-open in one direction or
 * the other. See `reconcile.ts`.
 *
 * PERMANENT is TWO classes, both terminal for an IMMUTABLE version (#508 + #515):
 *  - the version row is GONE (`getPipelineVersion === null`) — never returns; and
 *  - the row is PRESENT but no longer PARSES (a `ZodError` or a JSON `SyntaxError`
 *    from `getPipelineVersion`, e.g. after a schema tightening across a deploy).
 *    The row can never change (DB `RAISE(ABORT)`) and the schema is fixed for the
 *    process, so decoding is deterministic — it never repairs on a later boot.
 * `makeDocResolver` throws {@link DocUnresolvableError} for BOTH (the parse case
 * as its {@link DocUnparseableError} subtype). A DB *read* fault throws a
 * better-sqlite3 error (neither a `ZodError` nor a `SyntaxError`), so it is NOT
 * reclassified and stays transient.
 */
export type DocResolver = (pipelineVersionId: string) => PipelineVersion;

/**
 * A run's pipeline version cannot be resolved: the row is GONE. Distinct from a
 * transient resolver failure (a DB error), and deliberately so — pipeline
 * versions are immutable (DB `RAISE(ABORT)` triggers), so "not found" is
 * PERMANENT: it never becomes resolvable on a later boot. Callers that must
 * distinguish "can never recover" from "try again next boot" branch on this type
 * (`reconcile.ts` terminalizes on it, files any other throw as transient).
 *
 * Sets `name` for the same reason `ReconcileInvariantError`/`StaleWakeupError`
 * do: a typed sentinel exists to be recognisable, and an unnamed subclass prints
 * as a bare `Error`. Still an `Error` subclass, so existing `instanceof Error` /
 * `.message` catches (`executor.ts`, `retry-alarm.ts`) are unaffected.
 */
export class DocUnresolvableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DocUnresolvableError';
  }
}

/**
 * A run's pipeline version is PRESENT but no longer PARSES (#515) — a `ZodError`
 * (well-formed JSON that fails the schema, e.g. after a tightening across a
 * deploy) or a `SyntaxError` (a stored json column is not valid JSON) from
 * `getPipelineVersion`. A
 * SUBTYPE of {@link DocUnresolvableError} on purpose: it is the same PERMANENT
 * verdict (an immutable row + a fixed schema never re-parses), so every consumer
 * that already branches on `instanceof DocUnresolvableError` (`reconcile.ts`
 * terminalizes, `retry-alarm.ts` suppresses) treats it identically with ZERO
 * change. The distinct type + `cause` carry the parse failure for diagnosis; the
 * `run.interrupted` reason stays the shared `doc_unresolvable:<pvId>` because the
 * operator remedy is the same for both (re-author the version).
 */
export class DocUnparseableError extends DocUnresolvableError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = 'DocUnparseableError';
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

/**
 * The ONE production {@link DocResolver}: reads the immutable version row and
 * throws {@link DocUnresolvableError} for BOTH permanent classes — the resolver
 * is the only thing that knows "gone" or "unparseable", so the classification
 * lives HERE rather than being re-derived by every consumer (#508, #515). A
 * factory (not an inline closure in `index.ts`) so the throw contract is
 * unit-testable without booting the app — the contract, not just the reconciler
 * that reads it, is what closes the re-`failed`-forever leak, so it is pinned
 * directly.
 *
 * The `getPipelineVersion` call is wrapped so an UNPARSEABLE present row —
 * permanent, see {@link DocUnparseableError} — is reclassified to that permanent
 * subtype. Which throws mean exactly that is {@link isDeterministicRowCorruption}'s
 * answer, not this module's (#1051): a `ZodError` or a `SyntaxError`, the two
 * shapes that come only from decoding the stored row. Any OTHER throw is a DB
 * *read* fault (a better-sqlite3 error is neither) — genuinely transient — and
 * propagates unchanged, so a passing blip is never mistaken for a dead version.
 * The reclassification lives here, not inside
 * `getPipelineVersion`, so its other callers (routes, `listPipelineVersions`)
 * still see the raw error their contexts want.
 */
export function makeDocResolver(db: Db): DocResolver {
  return (pipelineVersionId) => {
    let pv: PipelineVersion | null;
    try {
      pv = getPipelineVersion(db, pipelineVersionId);
    } catch (err) {
      if (isDeterministicRowCorruption(err)) {
        throw new DocUnparseableError(
          `pipeline version '${pipelineVersionId}' is present but does not parse`,
          { cause: err },
        );
      }
      throw err;
    }
    if (pv === null) {
      throw new DocUnresolvableError(`pipeline version '${pipelineVersionId}' not found`);
    }
    return pv;
  };
}

/** The commands an executor performs — `finishRun` is handled by the driver. */
export type ExecutorCommand = Extract<EngineCommand, { type: 'dispatchNode' | 'startChild' }>;

/**
 * Performs a single reducer command, YIELDING the durable events it produces,
 * IN ORDER, as an async stream. For a `dispatchNode` the executor yields
 * `node.dispatched{idempotent}` then a terminal `node.succeeded`/`node.failed`,
 * with any inert telemetry the activity emits (`node.output`, `activity.*`)
 * yielded between them AS THE ACTIVITY RUNS (#1135) — the terminal only once
 * the activity has finished; for a `startChild` it yields a `call.returned`. The driver appends+folds each
 * event AS IT ARRIVES — the executor never touches the DB or state itself.
 *
 * CRASH-SAFETY CONTRACT (load-bearing for the boot reconciler) — and why the
 * return type is a STREAM, not a batch: `node.dispatched{idempotent}` MUST
 * become durable BEFORE the activity's side effect begins. The reconciler
 * recovers a `dispatched` node by its PERSISTED idempotent flag (re-run if
 * idempotent, else freeze the run), but a node left `ready` — the reducer
 * decided a dispatch whose `node.dispatched` never persisted — is re-dispatched
 * blindly, on the premise the side effect never started. That premise holds
 * ONLY if `node.dispatched` is durable first.
 *
 * The `AsyncIterable` return STRUCTURALLY enforces this: the driver's
 * `for await` pulls `node.dispatched`, appends+folds it (durable), and only
 * THEN requests the next event — at which point an async-generator executor
 * resumes past its `yield node.dispatched` and runs the side effect. A crash
 * after a billed LLM call / spawned subprocess but before the terminal event
 * therefore always leaves the node `dispatched` (caught by the idempotent
 * gate), never `ready`. A batch return (`[node.dispatched, terminal]` at once,
 * as the P2 stub did — sound only because it had no real side effect) could not
 * make that ordering guarantee. The executor maps every operational failure to
 * a terminal `node.failed`/`call.returned{failure}` event and must not throw
 * for expected errors; a thrown bug still leaves `node.dispatched` durable.
 */
export interface Executor {
  perform(command: ExecutorCommand, runId: string): AsyncIterable<EngineEvent>;
  /**
   * CX2 (#1320, spec D6) — abort every live dispatch of `runId`. Each aborted
   * attempt still ends with a terminal of its own (`node.failed{kind:'cancelled'}`
   * at the latest), so nothing it held is left in flight. Called ONLY from
   * `onCancelFolded`, i.e. AFTER `run.cancelRequested` is folded: the reducer is
   * then already in cancel mode when the first cancelled failure arrives, so that
   * failure can never be routed down a failure edge.
   *
   * Optional because a test executor with nothing to abort need not implement it.
   */
  abortRun?(runId: string): void;
}

/**
 * The alarm seam the driver needs to perform a `scheduleRetry` (F2c), and that
 * the boot reconciler needs to tell a healthy HOLD from a stranded one.
 *
 * Structurally satisfied by #5 S1's `AlarmClock.arm` + the wakeup repo's
 * `getWakeupByKey`, but declared HERE rather than imported from
 * `scheduler/alarms.ts` for two reasons: that module already imports
 * `run/event-bus.js` (so importing it back would close a cycle), and the driver
 * genuinely needs only these two methods — a narrow seam keeps the retry alarm
 * testable with a small stub.
 *
 * `find` and `arm` MUST be backed by the SAME store. That is not a nicety: the
 * reconciler's whole B2 check is "arm wrote nothing, therefore re-arm", so a
 * `find` that reads a different store than `arm` writes would report every held
 * run stranded — and a test whose stub split them would pass against a broken
 * reconciler. Pairing them on one interface is what makes that impossible to
 * wire wrong.
 */
export interface RetryAlarms {
  /** Idempotent by `(kind, dedupeKey)`: a replayed arm returns the EXISTING row. */
  arm(input: ArmWakeupInput): ScheduledWakeup;
  /**
   * The row `arm(input)` would return, or `null` if none is armed. Keyed by the
   * SAME derived `(kind, dedupeKey)` as `arm`, from the same input — never a
   * hand-spelled key — so the two cannot disagree about identity.
   *
   * Returns the row WHATEVER its status: a spent (`fired`/`suppressed`/
   * `cancelled`) row is not a live alarm, and `arm` will not replace it, so the
   * caller must be able to see the difference. Collapsing that to a boolean here
   * would hide the one case that is neither healthy nor re-armable.
   */
  find(input: ArmWakeupInput): ScheduledWakeup | null;
}

/**
 * The `kind` under which a node's retry alarm is armed. Matches the handler
 * registered in `scheduler/retry-alarm.ts` — the clock refuses to arm a kind
 * with no handler, so these two cannot silently drift apart.
 */
export const RETRY_WAKEUP_KIND = 'node_retry';

/** The driver's clock: `deps.now`, or the wall clock when a caller gives none. */
function clockOf(deps: Pick<DriverDeps, 'now'>): () => number {
  return deps.now ?? (() => Date.now());
}

/**
 * The `kind` under which a `wait` node's timer alarm is armed (#4 A5/A6). Matches
 * the handler registered in `scheduler/wait-alarm.ts` — the clock refuses to arm a
 * kind with no handler, so these two cannot silently drift apart. Distinct from
 * `RETRY_WAKEUP_KIND` so the two consumers' rows never collide and each handler
 * only ever sees its own.
 */
export const WAIT_WAKEUP_KIND = 'node_wait';

/**
 * The `kind` under which a `webhook` node's EXPIRY alarm is armed (#4 A13). Matches
 * the handler registered in `scheduler/external-wait-alarm.ts`. Distinct from
 * `WAIT_WAKEUP_KIND`/`RETRY_WAKEUP_KIND` so each consumer's rows never collide and
 * each handler only ever sees its own — the expiry fold (`externalWait.expired` →
 * `failure`) is webhook-specific, unlike wait's `timer.due` → `success`.
 */
export const EXTERNAL_WAIT_WAKEUP_KIND = 'node_external_wait';

/**
 * #1600 OR41 C8d — the `kind` under which a Get metadata *Wait until* re-check
 * alarm is armed. Matches the handler in `scheduler/recheck-alarm.ts`; its due
 * fold re-dispatches the node (`node.recheckDue`), unlike wait's `success`.
 */
export const RECHECK_WAKEUP_KIND = 'node_recheck';

/**
 * The `kind` under which a `loop` container's WALL-CLOCK timeout alarm is armed
 * (#4 A17). Matches the handler registered in `scheduler/container-timeout-alarm.ts`.
 * Distinct from the node-scoped kinds so each consumer's rows never collide — this
 * is the first CONTAINER-scoped alarm (its `ref` names a container, not a node),
 * and its due fold FAILS the loop (`container.timedOut`), unlike wait's `success`.
 */
export const CONTAINER_TIMEOUT_WAKEUP_KIND = 'container_timeout';

export interface DriverDeps {
  db: Db;
  resolveDoc: DocResolver;
  executor: Executor;
  /**
   * F2c — the durable-alarm seam. REQUIRED, not optional, and deliberately so:
   * the reducer can emit `scheduleRetry` for any doc that sets `policy.retry`,
   * and a driver that cannot serve it would leave the node `retry_pending`
   * forever with NO recovery path (§A.5 — a held run's only recovery IS its
   * alarm row). Making it required moves that from a runtime hang to a compile
   * error at every construction site.
   */
  alarms: RetryAlarms;
  /**
   * #4 A13 — the webhook external-wait CAPABILITY-TOKEN signer: derives the
   * deterministic token a parked `webhook` node's inbound callback must present
   * (`HMAC(masterKey, runId|nodeId|attemptId)` — the seam is closed over the master
   * key in `index.ts` so the driver never handles the key itself, and the routes
   * derive identically via the shared `webhooks/external-wait-token.ts`).
   *
   * OPTIONAL, unlike `alarms` — and the asymmetry is deliberate. `alarms` is
   * required because ANY doc with `policy.retry` needs it, and its absence would
   * HANG a `retry_pending` node with no recovery. Only a `webhook` node needs this,
   * and its absence THROWS loudly in `armExternalWait` (a config error surfaced, not
   * a silent hang), so a server with no webhooks constructs the driver unchanged.
   */
  signExternalWaitToken?: (args: { runId: string; nodeId: string; attemptId: string }) => string;
  /**
   * CX2 (#1320) — the cancel intents + live-pump poke registry (`cancel.ts`).
   * OPTIONAL: without it no cancel can be delivered to a run this driver pumps,
   * and nothing else changes. Production wires the ONE process-wide registry in
   * `index.ts`, into this boundary and the boot reconciler alike, because a
   * cancel must reach whichever holder owns the run.
   */
  cancels?: RunCancels;
  /** P6 — the live-monitor bus. When present, every event this driver appends is
   * published to it (after the durable append) so a watching WS client tails the
   * run in real time. Optional: P2/P3 driver tests run without a bus unchanged. */
  bus?: RunEventBus;
  /** Clock seam (epoch ms) for a retry's `dueAt`; defaults to the wall clock,
   * mirroring `AlarmClockDeps.now`. The REDUCER never reads a clock — this is
   * the impure half of D4's split, and the time it produces is STORED. */
  now?: () => number;
  /** Minimal logger seam; optional for tests. Lives on the DRIVER boundary, not
   * just the launcher's, because every drive entry point reports the same faults. */
  log?: DriveLog;
}

/* #870 — `TERMINAL_RUN` was a private list here; it now lives in `shared` as
   `TERMINAL_RUN_STATUS`, beside the terminal-EVENT set it is the twin of, so the
   web run monitor can ask the same question without a third copy. */
const TERMINAL_RUN = TERMINAL_RUN_STATUS;

/**
 * A belt-and-suspenders bound on driver iterations, and NOT the general liveness
 * guarantee it once claimed to be. The old claim ("the reducer already
 * GUARANTEES termination … so a validated doc can never reach this") was false
 * three ways: `validateDoc` never required a container `maxRounds` (only a
 * back-edge `maxBounces`), it bound nothing on the way in (#444 gated the WRITE
 * path afterwards, but rows written before that gate are still unvalidated, so
 * a doc here is still not "validated"), and this bounds the COMMAND-QUEUE pump,
 * which is the wrong layer for either shape that actually breaks liveness. A
 * deadlocked doc drains the queue and never comes back here; a spinning reducer
 * never returns control to this loop at all.
 *
 * What it does bound: an unforeseen reducer bug that keeps EMITTING commands,
 * which it fails SAFELY (a `capped` terminal) rather than spinning a headless
 * server. Deadlock/spin defences live in the reducer itself — the shape-specific
 * ones in `malformed-doc.test.ts`, and #491's general liveness backstop in
 * `settle` (a fixpoint awaiting nothing terminalizes as `failure{stalled}`),
 * which is what actually closed the deadlock case named above.
 */
const MAX_DRIVER_STEPS = 1_000_000;

/**
 * Structural fold cap for `driveFinishRun`'s reduce-first loop. A rejected
 * `success` yields a `failure` replacement and a `failure` is ALWAYS accepted
 * (the impossibility guard fires only for `success`), so convergence takes ≤2
 * folds — this is a backstop, never a real limit. It exists so a future reducer
 * that keeps rejecting the driver's own finish cannot spin under the per-run
 * lock: exceeding it throws (→ `terminalizeInterrupted`), never hangs.
 */
const MAX_FINISH_FOLDS = 8;

/**
 * Build the pure engine for a run from its immutable pipeline version's graph.
 * The ONE production seam (driver, alarms, child, reseed, reconcile, external
 * wait all come through here), so `variables` (#844 V2) is passed once: its
 * defaults seed `RunState.variables`, and a version bound without them would
 * fail every `${vars.x}` read.
 */
export function buildEngine(pv: PipelineVersion): Engine {
  return createEngine({
    nodes: pv.nodes,
    edges: pv.edges,
    containers: pv.containers,
    variables: pv.variables,
    // #1483 — the reducer evaluates the valued ones when the run finishes.
    outputs: pv.outputs,
  });
}

/**
 * #5 S4/S7 — the execution-lease TTL. A `running` run HOLDS a lease until
 * now+TTL: the initial grant is stamped on entry to `running` (below), and S7's
 * heartbeat sweep (`scheduler/lease.ts`) RENEWS it while the run's drive is
 * live. The lease is "when to next VERIFY liveness": a lease that expires
 * without renewal fires the durable `run_lease` alarm, whose reclaim re-runs
 * the boot-reconcile policy under the drive lock. The value IS the
 * heartbeat-miss budget — five missed sweeps at the 60s `LEASE_SWEEP_MS`
 * (resolving the old "S7 tunes it when renewal lands" note: 5 minutes stands).
 */
export const LEASE_TTL_MS = 5 * 60_000;

/**
 * Sync the DB run's lifecycle status/finishedAt to `status`. Only touches `runs`
 * when something actually changed (idempotent); `finishedAt` is stamped ONCE, the
 * first time the run reaches a terminal status, and never moved.
 * `RunLifecycleStatus` is a subset of the DB's `RunStatus`, so the mapping is
 * identity.
 *
 * Takes the STATUS, not a `RunState`: a row's lifecycle is not always sourced
 * from a projection. #443 makes the run's LOG authoritative over the projection
 * for terminality, so the reconciler syncs a finished row straight from the log's
 * `run.finished` without folding at all — passing a whole `RunState` here would
 * imply a projection is required, which is exactly the coupling #443 removes.
 * Every caller only ever had `state.status` to give.
 */
export function syncRunLifecycle(db: Db, runId: string, status: RunLifecycleStatus): void {
  const existing = getRun(db, runId);
  if (existing === null) return;
  const finishedAt = TERMINAL_RUN.has(status)
    ? (existing.finishedAt ?? Date.now())
    : existing.finishedAt;
  if (existing.status === status && existing.finishedAt === finishedAt) return;
  // #5 S4 — project the execution lease from status: `running` HOLDS a lease,
  // anything else (waiting/terminal) RELEASES it. Written only on a real status
  // change (the early-return above), so the lease is stamped ONCE on entry to
  // `running` and never re-stamped mid-run — renewal is S7.
  const leaseUntil = status === 'running' ? Date.now() + LEASE_TTL_MS : null;
  updateRun(db, runId, { status, finishedAt, leaseUntil });
}

/**
 * The `ArmWakeupInput` for a node's retry alarm — the SSOT for that alarm's
 * IDENTITY, shared by the two callers that must agree on it: `armRetry` (which
 * arms it) and the boot reconciler (which asks whether it exists). A second
 * hand-rolled copy of this shape in the reconciler would make the B2 check
 * silently vacuous the first time either drifted — it would look up a key nothing
 * ever armed, find nothing, and re-arm a healthy hold on every boot.
 *
 * `dueAt` is `now + the retry interval`. The interval is the node's
 * `retryIntervalSeconds`, read from the run's IMMUTABLE bound version — the same
 * doc the reducer read when it decided eligibility, so the two cannot disagree
 * and a replay reads the identical value.
 *
 * #2 L7 — a caller-supplied `retryAfterSeconds` (a provider's `Retry-After` hint,
 * threaded from the durable `node.failed` via the `scheduleRetry` command)
 * OVERRIDES the policy interval: the provider knows its own reset window, so
 * retrying earlier just re-throttles and retrying later wastes time. It is a
 * frozen event fact, so replay-determinism holds exactly as for the doc field.
 * The boot reconciler does NOT supply it (it re-derives from the doc), so a
 * crash-before-arm re-arm falls back to the policy interval — a benign
 * degradation (see `recoverHeld`), never an identity change: `dueAt` is not part
 * of the alarm dedupe key.
 *
 * #602 — the hint is FLOORED at `DEFAULT_RETRY_INTERVAL_SECONDS` (30s), spec #1
 * D4's system-wide anti-hot-loop minimum: a rate-limit is a provider actively
 * throttling us, so honouring a sub-30s `Retry-After` would re-fire inside the
 * exact window that floor exists to forbid (see the const's own note). The floor
 * only bites BELOW 30s — L7's "provider authority" is intact above it, including
 * a hint SHORTER than a larger author `retryIntervalSeconds` (the provider's real
 * window beats a static guess). It applies to the hint alone: only a supplied
 * `retryAfterSeconds` is clamped, so the no-hint path keeps trusting the author's
 * configured interval verbatim (a weak >0s signal can thus yield a shorter wait
 * than NO signal, which correctly falls back to that interval). The clamp is a
 * use-time reconciliation, not a rewrite of the frozen fact: the `node.failed`
 * event still records what the provider actually said.
 */
export function retryArmInput(
  deps: Pick<DriverDeps, 'resolveDoc' | 'now'>,
  args: {
    runId: string;
    pipelineVersionId: string;
    nodeId: string;
    failedAttemptId: string;
    retryAfterSeconds?: number;
  },
): ArmWakeupInput {
  const now = clockOf(deps);
  const doc = deps.resolveDoc(args.pipelineVersionId);
  // #4 A4b — a retry held inside a PARALLEL foreach body names an instance key;
  // the policy lives on the doc node behind it (exact id first — a legacy
  // literal `x@2` node resolves to itself). The alarm's ref/dedupe key keeps the
  // INSTANCE id, so two items' holds on the same doc node never collide.
  const policy = resolveDocNode(doc.nodes, args.nodeId)?.policy;
  // #602 — floor a supplied provider hint at the 30s D4 anti-hot-loop minimum;
  // the no-hint path (reconciler) keeps the author's configured interval as-is.
  const flooredHint =
    args.retryAfterSeconds !== undefined
      ? Math.max(args.retryAfterSeconds, DEFAULT_RETRY_INTERVAL_SECONDS)
      : undefined;
  const intervalSeconds =
    flooredHint ?? policy?.retryIntervalSeconds ?? DEFAULT_RETRY_INTERVAL_SECONDS;
  return {
    kind: RETRY_WAKEUP_KIND,
    // The per-kind `ref` shape S1 declares for retry. `attemptId` is not
    // decoration: it is the handle the handler's freshness check needs to tell
    // "this alarm is for the attempt still held" from "a stale one".
    ref: { runId: args.runId, nodeId: args.nodeId, attemptId: args.failedAttemptId },
    dueAt: now() + intervalSeconds * 1000,
    // Spec #5's spike headline — "omit the attempt and attempt-2's retry collides
    // with attempt-1's already-`fired` row, so it SILENTLY NEVER ARMS" — is
    // VACUOUS FOR THIS KIND, and saying so is the point of this comment. The
    // dedupe key is `kind:serializeRef(ref):discriminator` and retry's `ref`
    // ALREADY carries `attemptId`, so the two attempts' keys differ whatever the
    // discriminator holds; the collision it is credited with preventing cannot
    // happen here. The spike's finding is real for kinds whose `ref` does NOT
    // carry the occurrence (`round-<r>`, `tick-<epoch>`). Kept — a redundant
    // discriminator costs nothing and S1 requires the field — but credited
    // honestly, because the next author of a kind reads this to decide theirs.
    discriminator: `attempt-${args.failedAttemptId}`,
  };
}

/**
 * Perform a `scheduleRetry` (F2c): ARM the durable alarm, then hand back the
 * `node.retryScheduled` event recording when the retry is due. The impure half
 * of D4's split — the reducer decided ELIGIBLE, this decides WHEN.
 *
 * **The order is the whole design, and it is asymmetric.** Arming first means a
 * crash before the append leaves an armed alarm that still fires, re-dispatches
 * the node, and only loses a log line. The reverse — append, then arm — would on
 * a crash leave a log that PROMISES a retry with no alarm to deliver it, and a
 * node held forever: `onResumed` re-derives nothing for `retry_pending` and the
 * boot reconciler does not select it (§A.5). One order costs observability, the
 * other hangs the run.
 *
 * `nextAttemptAt` is read back from the ARMED ROW rather than the value computed
 * here. `arm` is idempotent by `(kind, dedupeKey)`, so a replayed command returns
 * the ORIGINAL row — logging the row's `dueAt` records the time the alarm will
 * actually fire, where logging the local computation would record a fresh,
 * fictional one. Same reason `run.started.startedAt` is stamped from the run row.
 */
function armRetry(
  deps: DriverDeps,
  state: RunState,
  command: Extract<EngineCommand, { type: 'scheduleRetry' }>,
): EngineEvent {
  const row = deps.alarms.arm(
    retryArmInput(deps, {
      runId: state.runId,
      pipelineVersionId: state.pipelineVersionId,
      nodeId: command.nodeId,
      failedAttemptId: command.failedAttemptId,
      // #2 L7 — prefer the provider's `Retry-After` hint over the policy interval.
      retryAfterSeconds: command.retryAfterSeconds,
    }),
  );

  return {
    type: 'node.retryScheduled',
    runId: state.runId,
    nodeId: command.nodeId,
    attemptId: command.failedAttemptId,
    nextAttemptAt: row.dueAt,
  };
}

/**
 * The `ArmWakeupInput` for a `wait` node's timer alarm (#4 A5/A6) — the SSOT for
 * that alarm's IDENTITY. Unlike retry's `retryArmInput`, there is only ONE caller
 * (`armWait`): a `wait_pending` node always has a live alarm (the arm precedes the
 * `timer.waitScheduled` that enters the hold), so the boot reconciler never has to
 * ask whether one exists and there is no second call site to keep in agreement.
 *
 * `dueAt` is `now + seconds*1000`, where `seconds` was resolved PURELY by the
 * reducer (`scheduleWait.seconds`, a `${}` over run state the driver cannot re-read
 * off the immutable doc the way it reads retry's static interval). The clock is the
 * driver's; the duration is the reducer's — D4's pure/impure split.
 */
export function waitArmInput(
  deps: Pick<DriverDeps, 'now'>,
  args: { runId: string; nodeId: string; attemptId: string; seconds: number },
): ArmWakeupInput {
  const now = clockOf(deps);
  return {
    kind: WAIT_WAKEUP_KIND,
    // The per-kind `ref` shape S1 declares for wait. `attemptId` is the freshness
    // handle the handler needs to tell "the alarm for the still-parked attempt"
    // from "a stale one".
    ref: { runId: args.runId, nodeId: args.nodeId, attemptId: args.attemptId },
    // ROUND to integer ms: S1's `dueAt` is `z.number().int()` (`ArmWakeupInputSchema`
    // + `timer.waitScheduled`), and `seconds` — unlike retry's integer-bounded
    // `retryIntervalSeconds` — is a `${}`-driven number that may be fractional (a
    // computed backoff, a `Retry-After: 2.5`). Without the round, `now + 2.5*1000`
    // fails `parse` INSIDE `armWait` → `startRun` rejects → the run re-throws on every
    // boot (a poison pill), instead of a clean sub-second wait. `dueAt` is STORED, so
    // rounding once here stays replay-deterministic (a replayed arm returns the row).
    dueAt: Math.round(now() + args.seconds * 1000),
    // VACUOUS for this kind (the `ref` already carries `attemptId`, so two attempts'
    // keys differ whatever the discriminator holds — same as retry, per the spike
    // block in `retryArmInput`). Required by S1 and kept self-describing; the
    // occurrence-collision it guards against cannot happen for a ref-pinned kind.
    discriminator: `wait-${args.attemptId}`,
  };
}

/**
 * #1745 — ARM a parking alarm and return a row that is still LIVE, for the three
 * holds whose alarm is armed before the event that parks the node (`armWait`,
 * `armExternalWait`, `armRecheck`).
 *
 * Arming is idempotent by `(kind, dedupeKey)` whatever the row's status, so a
 * re-emitted command can get back a SPENT row. That happens after a crash between
 * the arm and the append, when the process stays down past the due time: the
 * clock's first tick at boot finds the overdue row while the node is still
 * `ready`, and the handler's parked-at-attempt guard suppresses it. Parking on
 * that row would leave the node with no alarm, and the run `waiting` forever.
 *
 * So a spent row is replaced by a fresh one under a time-suffixed discriminator,
 * at the spent row's ORIGINAL due time. That time has already passed, so the
 * next tick fires it: the outage used up the wait, and a replayed arm keeps the
 * original time as it always has (a webhook's correlation row keeps its original
 * expiry too, so the two stay in agreement).
 */
function armLive(deps: DriverDeps, input: ArmWakeupInput): ScheduledWakeup {
  const row = deps.alarms.arm(input);
  if (row.status === 'pending') return row;
  return deps.alarms.arm({
    ...input,
    dueAt: row.dueAt,
    discriminator: `${input.discriminator}-${clockOf(deps)()}`,
  });
}

/**
 * Perform a `scheduleWait` (#4 A6): ARM the durable alarm, then hand back the
 * `timer.waitScheduled` event recording when the wait is due. Same arm-before-append
 * asymmetry as `armRetry`, and here it is what removes the boot-reconcile burden:
 * the arm commits BEFORE the append that folds the node to `wait_pending`, so a
 * `wait_pending` node ALWAYS has a live alarm — a crash before the append leaves the
 * node `ready` (its `scheduleWait` re-emitted by `resume`/`projectRunState`, which
 * re-arms idempotently, or past a spent row via `armLive`), never a parked node
 * with no alarm. `dueAt` is read back from the ARMED ROW, so a replayed command
 * (idempotent by `(kind, dedupeKey)`) keeps the ORIGINAL due time rather than a
 * fresh one.
 */
function armWait(
  deps: DriverDeps,
  state: RunState,
  command: Extract<EngineCommand, { type: 'scheduleWait' }>,
): EngineEvent {
  const row = armLive(
    deps,
    waitArmInput(deps, {
      runId: state.runId,
      nodeId: command.nodeId,
      attemptId: command.attemptId,
      seconds: command.seconds,
    }),
  );

  return {
    type: 'timer.waitScheduled',
    runId: state.runId,
    nodeId: command.nodeId,
    attemptId: command.attemptId,
    dueAt: row.dueAt,
  };
}

/**
 * #1600 OR41 C8d — perform a `scheduleRecheck`: fix the *Give up after*
 * deadline, then either ARM the re-check alarm and hand back
 * `node.recheckScheduled` (arm before append through `armLive`, as `armWait`,
 * so a parked node always has a live alarm), or, when the check that just answered "not yet"
 * ran at or after the deadline, hand back the permanent `wait_until_timeout`
 * failure instead.
 *
 * The deadline is the first check's time + *Give up after*, carried on the
 * command from the node's state after the first `node.recheckScheduled`. A
 * crash before that first event recomputes it from the resume time, a small,
 * stated extension. The last alarm is clamped to the deadline, so the final
 * check runs at it. Both times are STORED on the event, so replay never reads
 * the clock.
 */
function armRecheck(
  deps: DriverDeps,
  state: RunState,
  command: Extract<EngineCommand, { type: 'scheduleRecheck' }>,
): EngineEvent {
  const now = clockOf(deps)();
  const giveUpAt = command.giveUpAt ?? now + command.giveUpAfterSeconds * 1000;
  if (now >= giveUpAt) {
    return {
      type: 'node.failed',
      runId: state.runId,
      nodeId: command.nodeId,
      attemptId: command.attemptId,
      error: `Wait until gave up after ${command.giveUpAfterSeconds}s: ${command.reason}`,
      kind: 'permanent',
      code: FAILURE_CODES.WAIT_UNTIL_TIMEOUT,
    };
  }
  const input = {
    kind: RECHECK_WAKEUP_KIND,
    ref: { runId: state.runId, nodeId: command.nodeId, attemptId: command.attemptId },
    dueAt: Math.min(now + command.afterSeconds * 1000, giveUpAt),
    discriminator: `recheck-${command.attemptId}`,
  };
  const row = armLive(deps, input);
  return {
    type: 'node.recheckScheduled',
    runId: state.runId,
    nodeId: command.nodeId,
    attemptId: command.attemptId,
    nextCheckAt: row.dueAt,
    giveUpAt,
  };
}

/**
 * #4 A17 — the arm-input for a `loop` container's wall-clock timeout alarm. The
 * CONTAINER-scoped cousin of `waitArmInput`: its `ref` names the container (not a
 * node) and there is NO attempt handle — a container timeout is armed ONCE per run
 * (at enter), not per attempt, so the freshness check the handler makes is "is the
 * container still `active`", read from the log, not an attempt match.
 *
 * `seconds` is a STATIC positive int from the immutable doc, but it is CLAMPED to
 * `MAX_WAIT_SECONDS` before `dueAt = now + seconds*1000` so an absurd value can
 * never overflow past `Number.MAX_SAFE_INTEGER` and poison the arm (the STORED
 * `dueAt` would drift, or `±Infinity` would fail `ArmWakeupInputSchema`). Clamping
 * — not throwing as `evalDurationSeconds` does for `wait` — is the graceful choice
 * for a SAFETY bound the loop already has other exits for, and there is no
 * prep-failure channel at the settle enter site that emits the command. A clamp to
 * ~253k years is indistinguishable from "no practical timeout" for any real loop.
 */
export function containerTimeoutArmInput(
  deps: Pick<DriverDeps, 'now'>,
  args: { runId: string; containerId: string; seconds: number },
): ArmWakeupInput {
  const now = clockOf(deps);
  const bounded = Math.min(args.seconds, MAX_WAIT_SECONDS);
  return {
    kind: CONTAINER_TIMEOUT_WAKEUP_KIND,
    // The container is the freshness handle — no attempt. Arm-once per run, so the
    // ref alone is unique per (run, container).
    ref: { runId: args.runId, containerId: args.containerId },
    // ROUND to integer ms for `ArmWakeupInputSchema`'s `z.number().int()` (a static
    // int `seconds` cannot be fractional, but `now()` may be, and the round keeps
    // this replay-deterministic exactly as `waitArmInput` documents).
    dueAt: Math.round(now() + bounded * 1000),
    // VACUOUS for this kind (the `ref` already pins the (run, container) occurrence,
    // and only one timeout is ever armed per container) — kept self-describing, as
    // wait/retry keep theirs.
    discriminator: `container-timeout-${args.containerId}`,
  };
}

/**
 * Perform a `scheduleContainerTimeout` (#4 A17): ARM the durable timeout alarm,
 * then hand back the `container.timeoutScheduled` event recording when the loop
 * times out. Same arm-before-append asymmetry as `armWait`: the arm commits BEFORE
 * the append whose fold stamps `timeoutDueAt`, so a loop that records the marker
 * always has a live alarm; a crash before the append leaves the loop `active` with
 * no marker, and `onResumed`/`projectRunState` re-emit `scheduleContainerTimeout`,
 * which re-arms idempotently by `(kind, dedupeKey)` and keeps the ORIGINAL `dueAt`.
 */
function armContainerTimeout(
  deps: DriverDeps,
  state: RunState,
  command: Extract<EngineCommand, { type: 'scheduleContainerTimeout' }>,
): EngineEvent {
  const row = deps.alarms.arm(
    containerTimeoutArmInput(deps, {
      runId: state.runId,
      containerId: command.containerId,
      seconds: command.seconds,
    }),
  );

  return {
    type: 'container.timeoutScheduled',
    runId: state.runId,
    containerId: command.containerId,
    dueAt: row.dueAt,
  };
}

/**
 * #4 A13 — the arm-input for a `webhook` node's EXPIRY alarm. The twin of
 * `waitArmInput` under `EXTERNAL_WAIT_WAKEUP_KIND`: same `{runId,nodeId,attemptId}`
 * ref (the freshness handle the expiry handler needs), same integer-ms `dueAt`
 * rounding (a `${}` `timeoutSeconds` may be fractional), same vacuous per-attempt
 * discriminator. `dueAt` here is the EXPIRY instant — when, absent a callback, the
 * clock appends `externalWait.expired`.
 */
export function externalWaitArmInput(
  deps: Pick<DriverDeps, 'now'>,
  args: { runId: string; nodeId: string; attemptId: string; timeoutSeconds: number },
): ArmWakeupInput {
  const now = clockOf(deps);
  return {
    kind: EXTERNAL_WAIT_WAKEUP_KIND,
    ref: { runId: args.runId, nodeId: args.nodeId, attemptId: args.attemptId },
    dueAt: Math.round(now() + args.timeoutSeconds * 1000),
    discriminator: `external-wait-${args.attemptId}`,
  };
}

/**
 * Perform a `scheduleExternalWait` (#4 A13): DERIVE the correlation token, ARM the
 * expiry alarm, RECORD the correlation row, then hand back the `externalWait.created`
 * event. Same arm-before-append asymmetry as `armWait`: the alarm + row commit
 * BEFORE the append that folds the node to `external_wait_pending`, so a parked
 * webhook ALWAYS has a live alarm + a live correlation row — a crash before the
 * append leaves the node `ready` (its `scheduleExternalWait` re-emitted by
 * `resume`, which re-derives the SAME deterministic token → re-arms + re-records
 * idempotently, or past a spent alarm via `armLive`). `dueAt` is read back from
 * the ARMED ROW (idempotent by `(kind, dedupeKey)`), so a replayed command keeps
 * the ORIGINAL expiry, and the correlation row's `expiresAt` is stamped from that
 * same `dueAt`.
 *
 * THROWS if `signExternalWaitToken` is unwired — a deployment/config error surfaced
 * loudly (a webhook doc on a server that never wired the signer), never a silent
 * hang. `index.ts` always wires it, so production never hits this.
 */
function armExternalWait(
  deps: DriverDeps,
  state: RunState,
  command: Extract<EngineCommand, { type: 'scheduleExternalWait' }>,
): EngineEvent {
  if (deps.signExternalWaitToken === undefined) {
    throw new Error(
      `cannot park webhook node '${command.nodeId}': DriverDeps.signExternalWaitToken is not wired`,
    );
  }
  const key = { runId: state.runId, nodeId: command.nodeId, attemptId: command.attemptId };
  // #1600 OR41 C11c — a Web *Wait for callback* recorded its row before the
  // request. A callback that already arrived settles the node here instead of
  // parking it: no alarm is armed (nothing will expire), and `dueAt` is now.
  const prior = getExternalWaitByAttempt(deps.db, key.runId, key.nodeId, key.attemptId);
  if (prior !== null && prior.earlyCallback !== null) {
    const arrived = JSON.parse(prior.earlyCallback) as {
      callback: unknown;
      reportedError?: string;
    };
    return {
      type: 'externalWait.created',
      ...key,
      dueAt: clockOf(deps)(),
      arrived: {
        callback: arrived.callback,
        ...(arrived.reportedError !== undefined ? { reportedError: arrived.reportedError } : {}),
      },
    };
  }
  const token = deps.signExternalWaitToken(key);
  const row = armLive(
    deps,
    externalWaitArmInput(deps, {
      runId: state.runId,
      nodeId: command.nodeId,
      attemptId: command.attemptId,
      timeoutSeconds: command.timeoutSeconds,
    }),
  );
  const now = clockOf(deps);
  recordExternalWait(deps.db, {
    runId: state.runId,
    nodeId: command.nodeId,
    attemptId: command.attemptId,
    tokenHash: hashExternalWaitToken(token),
    expiresAt: row.dueAt,
    now: now(),
  });
  // A row recorded before the request holds a provisional expiry; the armed
  // alarm's is the real one.
  if (prior !== null) stampExternalWaitExpiry(deps.db, key, row.dueAt);

  return {
    type: 'externalWait.created',
    runId: state.runId,
    nodeId: command.nodeId,
    attemptId: command.attemptId,
    dueAt: row.dueAt,
  };
}

/**
 * Perform the driver's OWN `finishRun` command REDUCE-FIRST (#477): fold the
 * `run.finished` BEFORE appending it, and make it durable ONLY if the reducer
 * ACCEPTS. Returns the terminal state (the row is synced here).
 *
 * **Why this ONE command inverts the append-then-fold order.** For an EXECUTOR
 * event append-before-fold is a load-bearing crash-safety contract:
 * `node.dispatched` must be durable before the side effect runs (see the
 * `Executor` doc). `finishRun` is different — the reducer's verdict needs no log,
 * so it is known before the append. `pump` used to append `run.finished` and
 * only then fold it, so a `run.finished{success}` the reducer REJECTS (the
 * impossibility check in `reduce.ts` — the run has a live/pending node or an
 * unhandled failure) sat DURABLY in the log, followed by the
 * `finishRun{failure,invalid_event}` it returned instead. A crash between those
 * two appends left the rejected success as the log's ONLY terminal, and since
 * #443 makes the LOG authoritative for terminality (`terminalFactFromLog`), the
 * boot reconciler resyncs the row to `success` where it should be `failure`.
 * Folding first makes that impossible log UNCONSTRUCTIBLE: the rejected event is
 * never appended, so last-terminal-wins is unconditionally right.
 *
 * F1b (§B.2) removed the *cause* — the two outcome-predicate call sites that
 * could disagree so `settle` emits a `finishRun{success}` the reducer then
 * rejects. This removes the *class*: a mid-deploy reducer change (an old log
 * re-driven by a newer reducer) can reject the driver's own finish too.
 *
 * A rejected `run.finished{success}` yields a replacement `finishRun{failure,
 * invalid_event}`, and a `failure` outcome is ALWAYS accepted (the impossibility
 * guard fires only for `success`), so the loop folds at most twice and
 * terminates. The rejected fold's diagnostics are CARRIED to the seq of the
 * event that actually lands — the rejected event has no seq of its own, so this
 * is how #497's durable-sink guarantee is kept without inventing a phantom one.
 *
 * Crash-safety of the new order: a crash after the accepting fold but before the
 * append leaves a NON-terminal log (its last event is the terminal NODE event,
 * no `run.finished`) — exactly the "finalize a crash-dropped finishRun" case the
 * boot reconciler already regenerates via `run.resumed` re-running the walk. So
 * the inverted order trades an impossible-durable-terminal for a well-worn
 * recoverable one.
 */
function driveFinishRun(
  deps: DriverDeps,
  engine: Engine,
  state: RunState,
  command: Extract<EngineCommand, { type: 'finishRun' }>,
): RunState {
  let pending: Extract<EngineCommand, { type: 'finishRun' }> = command;
  const carried: string[] = [];
  // `MAX_FINISH_FOLDS` (module scope) is the structural termination guarantee —
  // convergence takes ≤2 folds in practice; the cap only stops a future reducer
  // that never converges from spinning under the per-run lock.
  for (let attempt = 1; ; attempt += 1) {
    const event: EngineEvent = {
      type: 'run.finished',
      runId: state.runId,
      outcome: pending.outcome,
      reason: pending.reason,
      // #1483 — the pipeline's output values, evaluated by the reducer.
      ...(pending.outputs !== undefined ? { outputs: pending.outputs } : {}),
      ...(pending.outputErrors !== undefined ? { outputErrors: pending.outputErrors } : {}),
    };
    // Fold the PARSED event, never the raw one — the F2b invariant every fold
    // site honours (see `appendEngineEvent`). `run.finished` carries no
    // `.default()` today, so raw ≡ parsed, but folding the parsed value keeps
    // this correct if one is ever added and mirrors the reconciler's hand-paired
    // append/fold. `appendEngineEvent` re-parses idempotently on accept.
    const parsed = EngineEventSchema.parse(stampEvent(event));
    const result = engine.reduce(state, parsed);
    if (TERMINAL_RUN.has(result.state.status)) {
      // Accepted: the terminal is real — NOW make it durable (and publish), then
      // record every carried + own diagnostic against its seq (#497).
      const appended = appendEngineEvent(deps.db, parsed, deps.bus);
      recordRunDiagnostics(
        deps.db,
        appended.record.runId,
        appended.record.seq,
        'fold',
        [...carried, ...result.diagnostics],
        deps.log,
      );
      syncRunLifecycle(deps.db, result.state.runId, result.state.status);
      return result.state;
    }
    // Rejected: never append the impossible event. Follow the reducer's
    // replacement, carrying the rejection's diagnostics to whatever event lands.
    carried.push(...result.diagnostics);
    const replacement = result.commands.find(
      (c): c is Extract<EngineCommand, { type: 'finishRun' }> => c.type === 'finishRun',
    );
    if (replacement === undefined || attempt >= MAX_FINISH_FOLDS) {
      // Both branches are unreachable with the current reducer (a rejected
      // success always returns a `finishRun{failure}`, always accepted, so this
      // converges in one step). A future reducer that rejects without a
      // replacement — or without ever converging — is an invariant violation,
      // not a hang: throw so the caller's `terminalizeInterrupted` records it,
      // rather than looping forever under the per-run lock or building a
      // `run.finished` from an undefined command.
      throw new Error(
        `reducer did not converge to an accepted run.finished for run '${state.runId}' ` +
          `(attempt ${attempt}${replacement === undefined ? ', no replacement finishRun' : ''}): ` +
          carried.join('; '),
      );
    }
    pending = replacement;
  }
}

/**
 * #2 L14c — the SOLE WRITER of the per-connection quota reset window (the studio
 * analog of the engine's reset-epoch-split invariant: the `agent_cli` adapter only
 * EXTRACTS the reset window into `retryAfterSeconds`; this one site PERSISTS it).
 *
 * Called for every event the pump appends. On a POST-DISPATCH `rate_limit` failure
 * — the adapter discovered a subscription CLI's quota is spent — it records the
 * reset window keyed by the connection the executor stamped on the event (the L13a
 * `${}`-resolved id; the node's template string is not it). Every subsequent
 * dispatch of that shared connection then reads the window and is admission-gated
 * before it spawns a doomed subprocess.
 *
 * Anchored to the event's durable `ts` (`eventTs`), NOT a fresh clock: the write is
 * a pure function of the frozen event, so it is idempotent under a re-dispatch (the
 * `MAX`-upsert absorbs a repeat) and needs no clock seam. Replay-safe BY
 * CONSTRUCTION — the pump appends only genuinely-new events; boot/resume rebuilds
 * state through `projectRunState`'s pure fold, NOT this path, so a replayed
 * `node.failed{rate_limit}` never re-fires the write.
 *
 * Gated on `kind === agent_cli`: a provider-API 429 (anthropic/openai) carries the
 * SAME `rate_limit` code via L7 but has no subscription quota window, so it keeps
 * its existing per-node retry unchanged. Best-effort — a failed write only loses the
 * optimisation and degrades to the reactive path, never to incorrectness.
 */
function recordQuotaWindowIfExhausted(db: Db, event: EngineEvent, eventTs: number): void {
  if (
    event.type !== 'node.failed' ||
    event.code !== FAILURE_CODES.RATE_LIMIT ||
    event.retryAfterSeconds === undefined ||
    event.connectionId === undefined
  ) {
    return;
  }
  const connection = getConnection(db, event.connectionId);
  if (connection?.kind !== AGENT_CLI_CONNECTION_KIND) return;
  recordConnectionQuotaExhaustion(
    db,
    event.connectionId,
    eventTs + event.retryAfterSeconds * 1000,
    eventTs,
  );
}

/**
 * #4 A4b (slice 1, #566) — the per-run cap on concurrently in-flight executor
 * streams. Before this existed the pump was wall-clock SERIAL within a run, so
 * `batchCount > 1` (slice 2) would have been inert surface and even parallel
 * top-level siblings ran one at a time. The cap is a fixed constant, not
 * config: it bounds how many `performDispatch` pre-flights (DB reads + secret
 * decrypts) a single wide run can hold live at once — the global executor
 * `p-limit` caps only the ADAPTER phase, which sits after the pre-flight — and
 * it is the admission seam slice 2's `foreach` fan-out will ride. Widen it only
 * with evidence (#559's YAGNI posture applies to making it a knob).
 */
const PER_RUN_DISPATCH_CONCURRENCY = 4;

/** CX2 (#1320) — a pump inbox entry that stands for "fold the cancel intent". */
const CANCEL_MARKER = Symbol('cancel-marker');

/** CX2/CX3 (#1320) — a stream of exactly one event: the answer a command gets
 * when the cancel folded before it started. */
async function* oneEvent(event: EngineEvent): AsyncGenerator<EngineEvent> {
  yield event;
}

/**
 * #1673 — an attempt that fails before `node.dispatched` (the executor's
 * pre-flight refused it, or the cancel folded while it sat in the per-run cap's
 * queue) records the user properties its dispatch resolved on that
 * `node.failed`, so its activity-runs row is not blank. One seam for every
 * executor and the queued-cancel path. A failure after the dispatch is left
 * alone: the dispatch already recorded them. A pipeline call (#1673 part 2)
 * records them on its attempt's first event, which nothing else stamps.
 */
async function* withPreDispatchUserProperties(
  command: ExecutorCommand,
  stream: AsyncIterable<EngineEvent>,
): AsyncGenerator<EngineEvent> {
  const props = command.resolvedUserProperties;
  if (props === undefined) {
    yield* stream;
    return;
  }
  // #1673 — a dispatch's own record is its `node.dispatched` (the executor
  // stamps that); a failure before it carries them instead. A pipeline call's
  // first event of the attempt is its record: `call.started`, or the
  // `call.returned`/`node.failed` of a call that never started.
  let opened = false;
  for await (const event of stream) {
    if (opened || !('attemptId' in event) || event.attemptId !== command.attemptId) {
      yield event;
      continue;
    }
    if (command.type === 'dispatchNode') {
      if (event.type === 'node.dispatched') opened = true;
      yield event.type === 'node.failed' ? { ...event, userProperties: props } : event;
    } else if (
      event.type === 'call.started' ||
      event.type === 'call.returned' ||
      event.type === 'call.detached' ||
      event.type === 'node.failed'
    ) {
      opened = true;
      yield { ...event, userProperties: props };
    } else {
      yield event;
    }
  }
}

/**
 * #1673 — an activity the engine evaluates never reaches the executor: the
 * driver appends its event (its branch, its write, its success or failure, its
 * park) from the command the reducer built, which carries the user properties
 * resolved for it. Record them there, so its activity-runs row shows them as a
 * dispatched attempt's would; so does an inactive activity's placeholder run
 * (`node.inactive`). Only on that command's own attempt. Redacted on a
 * secure node at append time, as every copy is (`redactSecureEvent`). The
 * events either seam stamps are the ones `RecordedUserPropertiesSchema` lists.
 */
function withRecordedUserProperties(
  // Never a `dispatchNode`/`startChild`: those go to the executor, whose
  // stream `withPreDispatchUserProperties` stamps, so typed out here.
  command: Exclude<EngineCommand, ExecutorCommand>,
  event: EngineEvent,
): EngineEvent {
  const props = 'resolvedUserProperties' in command ? command.resolvedUserProperties : undefined;
  if (props === undefined || !('attemptId' in command)) return event;
  switch (event.type) {
    case 'condition.evaluated':
    case 'switch.evaluated':
    case 'variable.set':
    case 'variable.append':
    case 'node.succeeded':
    case 'node.failed':
    case 'timer.waitScheduled':
    case 'externalWait.created':
    case 'node.inactive':
      return event.attemptId === command.attemptId ? { ...event, userProperties: props } : event;
    default:
      return event;
  }
}

/**
 * #1567 OR36 A2 — `event` carrying the evaluation its command's reducer
 * recorded (the expression, its operands and the result), bounded at the run
 * owner's `runCapture.inputMaxChars`. Unchanged when the command recorded none.
 * Never secure: the four commands that carry one are an If, Switch, variable
 * write, Fail or Filter, and `redactSecureEvent` handles the secure ones.
 */
function withRecordedEvaluation(
  command: Exclude<EngineCommand, ExecutorCommand>,
  event: EngineEvent,
  cap: () => number,
): EngineEvent {
  const evaluation = 'evaluation' in command ? command.evaluation : undefined;
  if (evaluation === undefined || !('attemptId' in command)) return event;
  switch (event.type) {
    case 'condition.evaluated':
    case 'switch.evaluated':
    case 'variable.set':
    case 'variable.append':
    case 'node.succeeded':
    case 'node.failed': {
      if (event.attemptId !== command.attemptId) return event;
      const recorded = captureEvaluation(evaluation, cap());
      return recorded === undefined ? event : { ...event, evaluation: recorded };
    }
    default:
      return event;
  }
}

/** #1567 OR36 A4 — the JSON-record cap a run's owner set; the default for an unowned run. */
function runCaptureCap(db: Db, runId: string): number {
  const ownerId = getRun(db, runId)?.ownerId ?? null;
  return ownerId === null
    ? DEFAULT_WORKSPACE_SETTINGS.runCapture.inputMaxChars
    : getWorkspaceSettings(db, ownerId).settings.runCapture.inputMaxChars;
}

/**
 * CX2 (#1320, spec D6) — the ONE hook every fold of `run.cancelRequested` calls:
 * the pump's marker, a starting drive, `startRun`, and the boot reconciler.
 * It aborts the run's live dispatches, then (CX3, D8) asks the run's live
 * non-detached children to cancel too. Nowhere else calls either.
 */
export function onCancelFolded(
  deps: {
    executor?: Pick<Executor, 'abortRun'>;
    cancels?: Pick<RunCancels, 'cancelChildren'>;
    log?: DriveLog;
  },
  runId: string,
): void {
  // NEVER throws. It runs right after the fold, and a throw here would stop the
  // caller before the `finishRun` that fold produced — leaving a `pending` run
  // with a cancel and no terminal, which the boot sweep would then misreport.
  // The abort is best-effort by nature: an attempt it misses still ends on its
  // own, and its successors are never dispatched because the fold already
  // happened.
  try {
    deps.executor?.abortRun?.(runId);
  } catch (err) {
    deps.log?.error({ err, runId }, 'run cancel: aborting live dispatches failed');
  }
  // Separately caught: a failed abort must not cost the children their cancel,
  // nor the other way round. Not awaited — the parent never waits on its
  // children's cancels (D8, best-effort).
  try {
    deps.cancels?.cancelChildren(runId, { kind: 'parent_cancelled', parentRunId: runId });
  } catch (err) {
    deps.log?.error({ err, runId }, 'run cancel: reaching child runs failed');
  }
}

/**
 * CX2 (#1320, spec D6) — a drive that is STARTING folds a pending cancel intent
 * after projecting from the log and BEFORE computing its first commands, so its
 * initial queue comes from a cancel-aware state and no dispatch computed from a
 * cancel-unaware projection can escape. `null` when there was nothing to fold.
 */
export function foldPendingCancel(
  deps: Pick<DriverDeps, 'db' | 'bus' | 'cancels' | 'log'> & { executor?: Executor },
  engine: Engine,
  state: RunState,
  runId: string,
): ReturnType<typeof appendAndFold> | null {
  const cancels = deps.cancels;
  if (cancels?.pending(runId) !== true) return null;
  return foldCancel(deps, engine, state, runId, cancels.peek(runId)!);
}

/**
 * Append and fold `run.cancelRequested{source}` — the one body behind a pending
 * intent (`foldPendingCancel`) and a cancel the reconciler derives itself (CX3,
 * #1053's `parent_terminal`). Any pending intent is consumed with it, so an
 * intent and a derived cancel can never both be folded. `null` when a cancel is
 * already folded: the reducer would ignore a second, but appending one is noise.
 */
export function foldCancel(
  deps: Pick<DriverDeps, 'db' | 'bus' | 'cancels' | 'log'> & { executor?: Executor },
  engine: Engine,
  state: RunState,
  runId: string,
  source: CancelSource,
): ReturnType<typeof appendAndFold> | null {
  const cancels = deps.cancels;
  // Already folded (a duplicate request that raced the first).
  if (state.cancelRequested !== null) {
    cancels?.take(runId);
    return null;
  }
  const result = appendAndFold(
    deps.db,
    deps.bus,
    engine,
    state,
    { type: 'run.cancelRequested', runId, source },
    deps.log,
  );
  // Consumed only once the fact is durable: an append that threw leaves the
  // intent for the next holder.
  cancels?.take(runId);
  syncRunLifecycle(deps.db, runId, result.state.status);
  onCancelFolded(deps, runId);
  return result;
}

/** How a stream event left the pump's fold channel (see `pump`). */
type SinkOutcome = 'folded' | 'dropped';

/**
 * The reduce↔persist fixpoint. Drains `commands` (and everything they cascade),
 * appending every produced event and folding it. Stops when the queue empties
 * (with no stream still in flight) or the run reaches a terminal fact. Returns
 * the final projected state.
 *
 * `finishRun` is the DRIVER's own command — REDUCE-FIRST (`driveFinishRun`, #477:
 * append only a finish the reducer accepts); `dispatchNode`/`startChild` go to
 * the executor (append-before-fold, the crash-safety contract).
 *
 * CONCURRENCY (#4 A4b slice 1): executor-bound commands no longer block the
 * loop — each spawns a pusher task that pulls its `perform` stream and hands
 * every event to THIS loop through a FIFO channel, so adapter side effects of
 * different nodes overlap wall-clock while the fold path stays strictly
 * serialized. Two properties are load-bearing:
 *
 *  - **Single appender.** A pusher only ENQUEUES; every append+fold happens in
 *    this loop, on the one in-memory `state`, under the one drive lock
 *    (`drives.ts`). The F2c invariant was never "adapters are serial" — it is
 *    "one drive per run, one appender" — and that survives unchanged.
 *  - **Per-stream backpressure = crash-safety.** A pusher's channel push
 *    resolves only AFTER its event is appended+folded, so the async-generator
 *    executor resumes past `yield node.dispatched` (i.e. starts the side
 *    effect) only once `node.dispatched` is durable — the same pull-based
 *    guarantee the serial loop gave, per stream (see the `Executor` doc).
 *
 * Teardown (terminal fact reached, or a fold/stream error): remaining queued
 * channel events are resolved `dropped` (never appended — a run that failed on
 * one branch does not record phantom progress on another), and the pump AWAITS
 * every pusher's settlement before returning, so no untracked work survives
 * under the drive lock. A generator mid-adapter finishes that adapter
 * unobserved (its `finally` releases the abort controller and the global
 * p-limit slot) — the same "in-flight side effect completes, its events are
 * dropped" posture the serial pump's mid-stream `break` had.
 */
export async function pump(
  deps: DriverDeps,
  engine: Engine,
  initialState: RunState,
  commands: EngineCommand[],
): Promise<RunState> {
  let state = initialState;
  const queue: EngineCommand[] = [...commands];
  let steps = 0;
  // #1567 OR36 A4 — the run owner's capture cap, read once per pump, when the
  // first evaluation record needs it.
  let cap: number | undefined;
  const captureCap = (): number => (cap ??= runCaptureCap(deps.db, initialState.runId));

  // ---- stream plumbing (see the CONCURRENCY doc block above) ---------------
  const streamLimit = pLimit(PER_RUN_DISPATCH_CONCURRENCY);
  // A `CANCEL_MARKER` entry is a poke (CX2, D6): the intent is consumed when
  // the marker is SHIFTED, so the cancel folds in this pump's own log order.
  const pendingFolds: {
    event: EngineEvent | typeof CANCEL_MARKER;
    settle: (outcome: SinkOutcome) => void;
  }[] = [];
  const pushers: Promise<void>[] = [];
  const streamErrors: unknown[] = [];
  let liveStreams = 0;
  let dropped = false;
  let waker: (() => void) | null = null;
  const wake = (): void => {
    const w = waker;
    waker = null;
    w?.();
  };
  const spawn = (command: ExecutorCommand): void => {
    liveStreams += 1;
    const pusher = streamLimit(async () => {
      // Teardown already began while this stream sat in the per-run cap's
      // queue: never START a stream whose events can only be dropped.
      if (dropped) return;
      // CX2 (#1320) — the cancel folded while this stream sat in the per-run
      // cap's queue. Its attempt never started, but the reducer counts its node
      // as in flight, so dropping the stream would hold the run live forever:
      // it ends with the cancelled failure instead, and the adapter never runs.
      // CX3 — a `startChild` in the same position never creates its child: the
      // call node resolves as a child the cancel stopped.
      const streamed = withPreDispatchUserProperties(
        command,
        state.cancelRequested === null
          ? deps.executor.perform(command, state.runId)
          : command.type === 'dispatchNode'
            ? oneEvent(runCancelledFailure(state.runId, command.nodeId, command.attemptId))
            : oneEvent(childNeverStarted(state.runId, command)),
      );
      for await (const event of streamed) {
        const outcome = await new Promise<SinkOutcome>((settle) => {
          if (dropped) {
            settle('dropped');
            return;
          }
          pendingFolds.push({ event, settle });
          wake();
        });
        // `break` runs the generator's implicit `.return()`: the executor
        // resumes from its current suspension point, finishes any in-flight
        // adapter work, and runs its `finally` blocks — awaited via `pushers`.
        if (outcome === 'dropped') break;
      }
    })
      .catch((err: unknown) => {
        streamErrors.push(err);
      })
      .finally(() => {
        liveStreams -= 1;
        wake();
      });
    pushers.push(pusher);
  };

  // Append+fold ONE event on the serialized path; true = the run is terminal.
  const fold = (event: EngineEvent): boolean => {
    // Fold the PARSED event, never the raw input: they differ wherever the
    // schema has a `.default()`, and `node.failed.kind` — the field F2b's
    // retry-eligibility keys off — is exactly that. See `appendEngineEvent`.
    // `appendAndFold` also records the fold's diagnostics against the seq it
    // just appended at (#497) — the run's main derivation site.
    const result = appendAndFold(deps.db, deps.bus, engine, state, event, deps.log);
    state = result.state;
    recordQuotaWindowIfExhausted(deps.db, event, result.record.ts);
    syncRunLifecycle(deps.db, state.runId, state.status);
    queue.push(...result.commands);
    return TERMINAL_RUN.has(state.status);
  };

  // CX2 (#1320) — consume and fold this run's cancel intent, if it is still
  // there: another marker, or a starting drive, may already have folded it.
  // Take + append + fold run in ONE tick (`cancel.ts`), then the abort follows
  // the fold, never precedes it.
  const foldCancelIntent = (): boolean => {
    const source = deps.cancels?.peek(state.runId);
    if (source === undefined) return false;
    if (state.cancelRequested !== null) {
      deps.cancels?.take(state.runId);
      return false;
    }
    const terminal = fold({ type: 'run.cancelRequested', runId: state.runId, source });
    deps.cancels?.take(state.runId);
    onCancelFolded(deps, state.runId);
    return terminal;
  };

  // CX2 (#1320) — publish this pump's poke for as long as it holds the run. A
  // cancel requested BEFORE the poke existed is picked up by the marker pushed
  // straight after. `startRun` and `drive` fold any intent synchronously just
  // before calling here, so for them this is a no-op; it is what covers the boot
  // reconciler, which folds its intent at the top of `reconcileOne` and can
  // `await` before it pumps.
  const pokeMe = (): void => {
    if (dropped) return;
    // At the FRONT: an event already queued ahead of it (a `node.succeeded`,
    // say) would otherwise fold first and dispatch a successor the cancel is
    // about to stop anyway. Folding the cancel first starts nothing needless.
    pendingFolds.unshift({ event: CANCEL_MARKER, settle: () => undefined });
    wake();
  };
  const unregisterPoke = deps.cancels?.registerPoke(state.runId, pokeMe);
  if (deps.cancels?.pending(state.runId) === true) pokeMe();

  // A pump-side (fold) error is CAPTURED, not thrown past teardown: a direct
  // rethrow would exit before the streamErrors merge below, silently discarding
  // any concurrently-failed streams' diagnostics (the review WARNING on #657).
  let pumpError: unknown;
  let pumpThrew = false;
  try {
    pumping: while (true) {
      if (queue.length === 0) {
        // No command to drive: fold the next stream event if one is queued,
        // else sleep until a pusher pushes or settles, else we are done.
        const next = pendingFolds.shift();
        if (next !== undefined) {
          let terminal: boolean;
          try {
            terminal = next.event === CANCEL_MARKER ? foldCancelIntent() : fold(next.event);
          } catch (err) {
            // Settle BEFORE rethrowing: the entry is already shifted OUT of
            // `pendingFolds`, so the teardown sweep below cannot reach it — an
            // unsettled entry would strand its pusher mid-push and hang the
            // `Promise.all(pushers)` await forever, holding the per-run drive
            // lock with the error swallowed. `'dropped'` is safe on both
            // sub-cases: a parse throw appended nothing; a post-append throw
            // leaves the pusher breaking without resuming its generator — the
            // crash-equivalent posture boot reconcile already recovers.
            next.settle('dropped');
            throw err;
          }
          next.settle('folded');
          if (terminal) break;
          continue;
        }
        if (liveStreams > 0) {
          await new Promise<void>((resolve) => {
            waker = resolve;
          });
          continue;
        }
        break;
      }

      if (++steps > MAX_DRIVER_STEPS) {
        // Fail-safe: terminalize rather than hang. See MAX_DRIVER_STEPS.
        fold({
          type: 'run.finished',
          runId: state.runId,
          outcome: 'failure',
          reason: 'capped',
        });
        break;
      }

      const command = queue.shift()!;

      // The driver's OWN `finishRun` is REDUCE-FIRST (#477): fold before append, so
      // a `run.finished` the reducer would reject is never made durable. It always
      // terminalizes, so nothing cascades and the pump stops here.
      if (command.type === 'finishRun') {
        state = driveFinishRun(deps, engine, state, command);
        break;
      }

      // `dispatchNode`/`startChild` go to the executor CONCURRENTLY (A4b slice 1):
      // spawn the stream's pusher and keep driving — its events reach the fold
      // path through the channel, `node.dispatched` still folded (durable) before
      // the side effect runs via per-stream backpressure. See the CONCURRENCY doc.
      if (command.type === 'dispatchNode' || command.type === 'startChild') {
        spawn(command);
        continue;
      }

      // Everything else is the driver's OWN command — each a single synchronous
      // event, needing no executor, folded INLINE on the serialized path.
      //
      // They route through this `source` rather than appending on their own: the
      // fold below is what publishes to the P6 bus (so a watching client's raw
      // event feed sees the retry/branch as it happens), folds the PARSED event,
      // and syncs the row. `armRetry` runs while building the array, keeping the arm
      // strictly BEFORE the append. Unlike `finishRun`, neither event is a verdict
      // on its own event, so append-before-fold is fine. `evaluateControl` carries
      // the branch the reducer already computed PURELY (#4 A1) — the driver just
      // makes it durable as `condition.evaluated`.
      let source: EngineEvent[];
      if (command.type === 'scheduleRetry') {
        source = [armRetry(deps, state, command)];
      } else if (command.type === 'scheduleRecheck') {
        // #1600 OR41 C8d — a Get metadata Wait until re-check: arm then append
        // `node.recheckScheduled` (parks the node), or fail it past the deadline.
        source = [armRecheck(deps, state, command)];
      } else if (command.type === 'scheduleWait') {
        // #4 A6 — the driver's OWN `scheduleWait` command (a `control` `wait` parks
        // on a durable timer): ARM S1's alarm then append `timer.waitScheduled`, whose
        // fold parks the node `wait_pending`. `armWait` runs while building the array,
        // keeping the arm strictly BEFORE the append (so a `wait_pending` node always
        // has a live alarm — the property that removes the boot-reconcile burden). The
        // alarm clock's `node_wait` handler later appends `timer.due` when it fires. No
        // executor, like `scheduleRetry`/`evaluateControl`.
        source = [armWait(deps, state, command)];
      } else if (command.type === 'scheduleExternalWait') {
        // #4 A13 — the driver's OWN `scheduleExternalWait` command (a `control`
        // `webhook` parks awaiting an inbound callback): DERIVE the token, ARM S1's
        // EXPIRY alarm + RECORD the correlation row, then append `externalWait.created`,
        // whose fold parks the node `external_wait_pending`. `armExternalWait` runs
        // while building the array, keeping the arm+record strictly BEFORE the append
        // (so a parked webhook always has a live alarm + row). The clock's
        // `node_external_wait` handler appends `externalWait.expired` on timeout, and
        // the `POST /api/external-wait/:token` route appends `externalWait.completed` on
        // a callback. No executor, like `scheduleWait`.
        source = [armExternalWait(deps, state, command)];
      } else if (command.type === 'scheduleContainerTimeout') {
        // #4 A17 — the driver's OWN `scheduleContainerTimeout` command (a `loop`
        // container just went `active` with a wall-clock `timeout`): ARM S1's timeout
        // alarm then append `container.timeoutScheduled`, whose fold stamps the loop's
        // `timeoutDueAt`. `armContainerTimeout` runs while building the array, keeping
        // the arm strictly BEFORE the append (so a loop that records the marker always
        // has a live alarm). The clock's `container_timeout` handler appends
        // `container.timedOut` when it fires, failing the loop. No executor, like
        // `scheduleWait` — parks nothing (children keep running).
        source = [armContainerTimeout(deps, state, command)];
      } else if (command.type === 'evaluateControl') {
        // The control node's durable event is named by `command.event`
        // (`condition.evaluated` for an `if`, `switch.evaluated` for a `switch`, #4
        // A1/A2) — the reducer already computed the `branch` PURELY; the driver just
        // makes it durable under the right event type. Both fold identically
        // (`onControlBranchEvaluated`); the distinct type preserves the log's
        // if-vs-switch distinction.
        source = [
          {
            type: command.event,
            runId: state.runId,
            nodeId: command.nodeId,
            attemptId: command.attemptId,
            branch: command.branch,
          },
        ];
      } else if (command.type === 'failNode') {
        // #4 A7 — the driver's OWN `failNode` command (a `control` `fail` force-fails):
        // append `node.failed` with the message the reducer already resolved PURELY,
        // fixed `kind:'permanent'` (a deliberate fail is deterministic → never
        // retry-eligible) and `code:'forced_fail'`. Folded by the SAME `onFailed`
        // handler a connector failure reaches, so the graph's `failure` edges (or an
        // unhandled → run-fail) handle it. No executor, like `evaluateControl`.
        // #844 V5 — a variable write that cannot be made sends its own `code`
        // (`VARIABLE_*`); absent means the `fail` activity's `forced_fail`.
        source = [
          {
            type: 'node.failed',
            runId: state.runId,
            nodeId: command.nodeId,
            attemptId: command.attemptId,
            error: command.error,
            kind: 'permanent',
            code: command.code ?? FAILURE_CODES.FORCED_FAIL,
          },
        ];
      } else if (command.type === 'writeVariable') {
        // #844 V5 (spec V-D4) — the driver's OWN `writeVariable` command: append
        // the write the reducer already evaluated and checked PURELY, as
        // `variable.set`/`variable.append` (the write and the node's success, one
        // event). Folded by `onVariableWritten`. No executor, like `failNode`.
        source = [
          {
            type: command.op === 'set' ? 'variable.set' : 'variable.append',
            runId: state.runId,
            nodeId: command.nodeId,
            attemptId: command.attemptId,
            name: command.name,
            value: command.value,
          },
        ];
      } else if (command.type === 'succeedControl') {
        // #4 A8 — the driver's OWN `succeedControl` command (a `control` `filter`
        // succeeds): append `node.succeeded` with the `outputs` the reducer already
        // resolved PURELY (the filtered `{ result }`). Folded by the SAME `onSucceeded`
        // handler a connector success reaches (a `ready` control node IS `LIVE_NODE`),
        // so the declared-output contract applies unchanged. No executor, like
        // `evaluateControl`/`failNode`.
        source = [
          {
            type: 'node.succeeded',
            runId: state.runId,
            nodeId: command.nodeId,
            attemptId: command.attemptId,
            outputs: command.outputs,
          },
        ];
      } else if (command.type === 'inactivateNode') {
        // #1600 OR41 C0c — the driver's OWN `inactivateNode` command (the node is
        // switched off): append its placeholder `node.inactive`, whose fold makes
        // `markAs` the node's terminal status. No executor: nothing runs.
        source = [
          {
            type: 'node.inactive',
            runId: state.runId,
            nodeId: command.nodeId,
            attemptId: command.attemptId,
            markAs: command.markAs,
          },
        ];
      } else {
        // #5 S3 (#619) — the driver's OWN `parkRun` command (the run parked on a
        // durable timer/callback): append `run.waiting{reason}`, whose fold flips the
        // run running→waiting. No executor, like `evaluateControl`. `run.waiting` is
        // NOT terminal, so the pump continues — but a parked run has no further
        // command, so the queue drains and the pump returns with the run `waiting`
        // (its row synced by the `syncRunLifecycle` in the fold loop below). The
        // reverse edge waiting→running is the reducer's, on the resolving event.
        // (`else`, not `else if`: after the executor-bound + `finishRun` splits
        // above, `parkRun` is the last member of the command union — TS proves
        // `source` assigned on every path.)
        source = [{ type: 'run.waiting', runId: state.runId, reason: command.reason }];
      }

      for (const event of source) {
        // #1673 — the event an engine-evaluated activity's command appends
        // records the user properties the reducer resolved for it.
        // #1567 OR36 A2 — and the evaluation that decided it.
        const recorded = withRecordedEvaluation(
          command,
          withRecordedUserProperties(command, event),
          captureCap,
        );
        if (fold(recorded)) break pumping;
      }
    }
  } catch (err) {
    pumpError = err;
    pumpThrew = true;
  } finally {
    // Teardown — reached on terminal, on queue-drained-and-streams-idle, and on
    // a thrown fold error alike. Resolve every queued (and future) channel push
    // as `dropped` so blocked pushers break out, then AWAIT their settlement:
    // a pusher's `break` runs the generator's `.return()`, which finishes any
    // in-flight adapter work and its `finally` blocks, so nothing untracked
    // survives past the drive lock. Dropped events are NEVER appended.
    // CX2 (#1320) — unpublish the poke BEFORE anything is dropped. A marker
    // dropped below never consumed its intent, so the intent is still in the
    // map, and the drive the route queued behind this lock folds it.
    unregisterPoke?.();
    dropped = true;
    for (const pending of pendingFolds.splice(0)) pending.settle('dropped');
    await Promise.all(pushers);
  }
  // A stream that THREW (an executor bug — expected errors map to terminal
  // events, see the `Executor` doc) or a pump-side fold error fails the drive
  // after teardown, exactly as the serial pump's in-line `for await` used to
  // propagate it. Failures can land TOGETHER (streams with each other, or a
  // fold error with already-failed streams) — a lone error rethrows with its
  // identity intact (pump error first: it is what stopped the drive); several
  // aggregate so no diagnostic is silently dropped.
  const driveErrors = pumpThrew ? [pumpError, ...streamErrors] : streamErrors;
  if (driveErrors.length === 1) throw driveErrors[0];
  if (driveErrors.length > 1) {
    throw new AggregateError(driveErrors, `${driveErrors.length} drive failures`);
  }

  return state;
}

/** Minimal logger seam (Fastify's `log` satisfies it); optional for tests. */
export interface DriveLog {
  error(obj: unknown, msg?: string): void;
  /** Optional lower-severity channel for a diagnosable-but-non-fatal event (e.g.
   * a fail-closed fallback on a corrupted row). The real `fastify.log` (pino)
   * provides it; a minimal test stub may omit it, so call sites guard with
   * `deps.log?.warn?.(...)`. */
  warn?(obj: unknown, msg?: string): void;
}

/** What `terminalizeInterrupted` needs — no executor, no alarms, no lock. */
export type TerminalizeDeps = Pick<DriverDeps, 'db' | 'resolveDoc' | 'bus' | 'log'>;

/**
 * `TERMINAL_RUN` is the engine's SSOT for run-lifecycle-terminal, typed over the
 * narrower `RunLifecycleStatus`; a DB row's `status` is the wider `RunStatus`, so
 * widen the set's element type for this membership check.
 */
const isTerminalRow = (status: string): boolean =>
  (TERMINAL_RUN as ReadonlySet<string>).has(status);

/**
 * #1367 — the sentence a refused start leaves on the run, for the operator.
 *
 * Only the refusals whose messages are WRITTEN for an author are quoted: a bad
 * param (`ParamResolveError`, which never echoes a secret's value) and a version
 * that is missing or unreadable (`DocUnresolvableError` and its unparseable
 * subtype). Anything else is a fault inside the server — a DB error, a bug — whose
 * message can carry SQL or file paths, and `run_diagnostics` is served to the
 * run's owner. So that case says only that it happened; the detail is already in
 * the server log the caller wrote. A NEW start-time refusal that authors should
 * read joins this list when it is built, as a missing or retyped global
 * (`GlobalStartError`, #844 GL3) has.
 */
function startRefusalMessage(cause: unknown): string {
  if (
    cause instanceof ParamResolveError ||
    cause instanceof DocUnresolvableError ||
    cause instanceof GlobalStartError
  ) {
    return `The run did not start: ${cause.message}`;
  }
  return 'The run did not start: an unexpected server error stopped it. The server log has the details.';
}

/**
 * Terminalize a run whose background drive threw UNEXPECTEDLY (the driver maps
 * every EXPECTED activity failure to a terminal event itself, so reaching
 * here is a bug/bad-doc, not a normal failure). Keep the append-log the
 * authoritative source of truth (the P6 monitor tails it):
 *   - NO events (the fault was before `run.started`, e.g. a bad doc) → there
 *     is no event-sourced lifecycle to preserve; the row is pure provenance,
 *     so a direct lifecycle patch to `interrupted` is correct.
 *   - a non-terminal log (the fault was mid-pump, after `run.started`) →
 *     APPEND a `run.interrupted` event FIRST (this needs no doc, so the
 *     terminal fact is durable in the log even if the doc is now unresolvable),
 *     THEN sync the row: from a proper fold when the doc resolves (as the boot
 *     reconciler does), or by a direct patch if `resolveDoc` throws. Either
 *     way the row and the log agree on `interrupted` — never diverge.
 * A run reaching here CAN already have a terminal LOG (#443) — this used to
 * claim it could not, which was WRONG: `pump` makes the terminal `run.finished`
 * durable BEFORE it syncs the row, so a throw in between leaves the terminal fact
 * in the log while the row is still `running`, and `startRun` throws, landing
 * here. Post-#477 `driveFinishRun` folds its finish before appending it, but the
 * append still precedes `recordRunDiagnostics`/`syncRunLifecycle` (and the
 * `capped` fail-safe still appends-then-folds), so a throw after that durable
 * append is exactly the gap — the log is terminal, the row is not.
 * Appending `run.interrupted` on top would bury a run's real terminal fact
 * under a false one — and since #443 makes the LOG authoritative for
 * terminality, the boot reconciler would then resync a SUCCEEDED run to
 * `interrupted`. So a terminal log means: append NOTHING, just sync the row to
 * what the log already says. `isTerminalRow` stays too, so a concurrently
 * terminalized row is never clobbered.
 *
 * This is the one producer that could append a terminal event AFTER an accepted
 * terminal event — the exact invariant `terminalFactFromLog` rests on. Keep it
 * that way.
 *
 * `reason` is what the appended `run.interrupted` RECORDS, and it is a parameter
 * rather than the hardcoded `drive_failed` because #1048 gave this function a
 * second caller with a different story: the boot sweep terminalizes a run that
 * NEVER STARTED, where no drive existed to fail. The reason is durable and is
 * what an operator reads off the run, so inheriting `drive_failed` there would
 * have minted a false fact — the same objection `interruptRun`
 * (`reconcile.ts`) was written to avoid. The default keeps every existing
 * drive-path caller unchanged.
 *
 * `cause` is the error that made the caller give up, and it matters ONLY on the
 * empty-log branch (#1367). A run refused before anything was appended has no
 * event to carry a reason — no `run.interrupted` is written there, by design —
 * so without it the run page shows a bare `interrupted` and the reason lives
 * only in the server log. With a cause, that branch also records ONE `start`
 * diagnostic saying why (`startRefusalMessage`). A non-empty log gets none: its
 * appended `run.interrupted` is the visible terminal fact in the event feed, and
 * its generic `reason` is unchanged here — the error's own detail on that path
 * stays in the server log, as it did before #1367.
 * The boot sweep passes no cause, because no error exists there to report.
 */
export function terminalizeInterrupted(
  deps: TerminalizeDeps,
  runId: string,
  { reason = 'drive_failed', cause }: { reason?: string; cause?: unknown } = {},
): void {
  const { db } = deps;
  const patchRow = (): void => {
    const run = getRun(db, runId);
    if (run !== null && !isTerminalRow(run.status)) {
      // #5 S4 — this is the ONE terminal transition that bypasses
      // `syncRunLifecycle` (a lone row-patch when the log has no events), so it
      // must RELEASE the execution lease itself; otherwise an interrupted run
      // keeps a stale `leaseUntil` that S7's lease-expiry reconciler would treat
      // as a phantom live worker.
      updateRun(db, runId, { status: 'interrupted', finishedAt: Date.now(), leaseUntil: null });
    }
  };
  let events: EngineEvent[];
  let run: ReturnType<typeof getRun>;
  try {
    events = loadEngineEvents(db, runId);
    run = getRun(db, runId);
  } catch (cleanupErr) {
    deps.log?.error({ err: cleanupErr, runId }, 'run interrupt-cleanup read failed');
    return;
  }
  if (run === null || isTerminalRow(run.status)) return;
  if (events.length === 0) {
    patchRow();
    if (cause !== undefined) {
      recordRunDiagnostics(db, runId, 0, 'start', [startRefusalMessage(cause)], deps.log);
    }
    return;
  }
  // The LOG already records a terminal fact: the run really did finish, and the
  // throw was in the fold/sync AFTER the durable append. Sync the row from that
  // fact — never append a contradicting terminal over it (#443).
  const terminal = terminalFactFromLog(events);
  if (terminal !== null) {
    syncRunLifecycle(db, runId, terminal);
    return;
  }
  // Non-terminal log: record the terminal fact in the LOG first (no doc
  // needed), so the log stays authoritative even if the fold below can't run.
  const interrupted: EngineEvent = { type: 'run.interrupted', runId, reason };
  let appended: ReturnType<typeof appendEngineEvent>;
  try {
    appended = appendEngineEvent(db, interrupted, deps.bus);
  } catch (appendErr) {
    // Couldn't even append — best-effort patch so no zombie row lingers.
    deps.log?.error({ err: appendErr, runId }, 'run interrupt append failed');
    patchRow();
    return;
  }
  try {
    const engine = buildEngine(deps.resolveDoc(run.pipelineVersionId));
    // Fold the PARSED event, not the raw one — see `appendEngineEvent`.
    //
    // NOT `appendAndFold`: the append above deliberately sits in its OWN `try`,
    // because it must become durable even when the doc cannot resolve and this
    // fold therefore cannot run. So the record is paired to the append by hand,
    // on the SAME `db` handle it used (#497's rule, reached the long way).
    const result = engine.reduce(engine.projectRunState(events), appended.event);
    recordRunDiagnostics(db, runId, appended.record.seq, 'fold', result.diagnostics, deps.log);
    // The fold IS terminal on every reachable path: `run.interrupted` folds a
    // `running` run to `interrupted`, AND (#5 S12) a lone-`run.triggerContext`
    // `pending` run to `interrupted` too — the reducer terminalizes both, so the
    // persisted row and a re-projection of the log agree (no zombie, no
    // divergence). Sync the row FROM that projection rather than bypassing it.
    syncRunLifecycle(db, runId, result.state.status);
  } catch (foldErr) {
    // The doc is unresolvable (e.g. its version was deleted). The
    // `run.interrupted` event is ALREADY durable in the log; just make the row
    // agree via a direct patch — log and row still converge on `interrupted`.
    deps.log?.error({ err: foldErr, runId }, 'run interrupt fold failed; row patched directly');
    patchRow();
  }
}

/**
 * The deps a DRIVE ENTRY POINT needs: the driver boundary plus the per-run lock.
 *
 * Separate from `DriverDeps` because the two answer different questions.
 * `DriverDeps` is "what `pump` needs to perform commands"; this is "what is
 * allowed to START a pump". Only the entry points carry it — the launcher and
 * the retry alarm — which is the list `executor.ts`'s sequential-pump invariant
 * actually depends on. The boot reconciler pumps too and deliberately does NOT
 * carry it; see `reconcile.ts`'s header for why it cannot race.
 */
export interface DriveDeps extends DriverDeps {
  drives: RunDrives;
}

/**
 * F2c — drive a run that is ALREADY underway, from the log, under its lock. The
 * ONE entry point for "something happened out of band; take this run further".
 *
 * Why every line of this is load-bearing (all of it measured, none of it
 * theorised — see the joint spec's B1):
 *
 *  - **The lock.** The alarm clock is a SECOND pump source for a run the
 *    launcher may still be driving. Two `pump`s each hold their own in-memory
 *    `RunState` and never re-read the log, so they diverge permanently and both
 *    write: a shared successor got dispatched TWICE under the same `attemptId` —
 *    a real LLM call billed twice — and the run then hung with no `run.finished`.
 *  - **Re-projecting INSIDE the lock.** Serializing alone does not fix it. A
 *    second drive that waits its turn and then pumps a snapshot taken BEFORE the
 *    wait is just as stale as one that never waited. The lock's only purpose is
 *    to make this `loadEngineEvents` a fixed point nothing can append behind.
 *  - **`engine.resume` rather than the caller's commands.** `projectRunState`
 *    discards commands, so a fresh projection alone would silently drop the
 *    dispatch this drive exists to perform. `resume` re-derives it — and re-derives
 *    it from the CURRENT log, which is exactly why the caller's own commands
 *    (computed against a projection this drive may have moved past) are discarded
 *    rather than passed in.
 *  - **The terminal check.** The LOG decides whether a run is over, never a
 *    re-fold (#443). Two alarms due in one tick both queue a drive here; the
 *    first finishes the run, and this is what stops the second from re-driving a
 *    settled run's nodes.
 */
export async function driveRun(deps: DriveDeps, runId: string): Promise<void> {
  await deps.drives.serialize(runId, () => driveLocked(deps, runId));
}

/**
 * CX2 (#1320, spec D6) — the SERIALIZED half of a cancel: runs once no pump
 * holds the run's lock. If the cancel intent is still in the map (no live pump
 * folded it, or a pump's teardown dropped its marker) this drive folds it and
 * takes the run to its end. If a pump already folded it, there is nothing to do,
 * and re-driving a run nobody asked to drive would be wrong, so it does nothing.
 */
export async function driveCancelIntent(deps: DriveDeps, runId: string): Promise<void> {
  await deps.drives.serialize(runId, async () => {
    if (deps.cancels?.pending(runId) !== true) return;
    await driveLocked(deps, runId);
    // Normally `drive` consumed it. It is still here when the run had already
    // ended (a cancel that lost the race) or the drive threw before folding it
    // (and terminalized the run): either way there is nothing left to stop, and
    // it must not sit in the map for good.
    deps.cancels.take(runId);
  });
}

/** `drive` under the run's lock, with the thrown-drive handling both entry points share. */
async function driveLocked(deps: DriveDeps, runId: string): Promise<void> {
  try {
    await drive(deps, runId);
  } catch (err) {
    // The SAME handling the launcher gives an unexpectedly-thrown drive, and
    // shared with it rather than re-implemented: without this, an identical
    // fault is a visible needs-attention run when the LAUNCHER drives and a
    // SILENT HANG when the alarm does — the run stays `running`, its alarm row
    // is now spent, and the throw stops at the clock's floating `afterCommit`
    // catch as one log line. That asymmetry between two entry points doing the
    // same job is what produced B1; it does not get to survive B1's fix.
    deps.log?.error({ err, runId }, 'retry drive failed');
    terminalizeInterrupted(deps, runId, { cause: err });
  }
}

/** `driveRun`'s critical section — already under the run's lock. */
async function drive(deps: DriveDeps, runId: string): Promise<void> {
  {
    const events = loadEngineEvents(deps.db, runId);

    // Hoisted above `resolveDoc` for the reason `reconcile.ts` documents: the log
    // needs no doc, so an unresolvable version cannot strand a finished run.
    const terminal = terminalFactFromLog(events);
    if (terminal !== null) {
      syncRunLifecycle(deps.db, runId, terminal);
      return;
    }

    // Gone (deleted mid-flight): there is nothing to drive and nothing to record.
    // Mirrors the retry handler's own `run_not_found` verdict. Without this the
    // throw would land in the alarm clock's floating `afterCommit` catch and the
    // run would silently never drive — a hang reported as a log line.
    const run = getRun(deps.db, runId);
    if (run === null) return;

    // From the run ROW, not the projection: that is what lets the doc resolve
    // before anything is folded.
    const engine = buildEngine(deps.resolveDoc(run.pipelineVersionId));
    const projected = engine.projectRunState(events);
    const cancelled = foldPendingCancel(deps, engine, projected, runId);
    // A cancel folded onto a run that never started (`pending`, no `run.started`)
    // carries its own `finishRun`, and `resume` would re-derive nothing for a
    // run that is not `running`. Every other state resumes as usual, and
    // `resume` under a cancel fails the `ready` nodes whose commands died with
    // the pump that owned them (CX1's `resumeCancelled`).
    const result =
      cancelled !== null && cancelled.state.status === 'pending'
        ? cancelled
        : engine.resume(cancelled?.state ?? projected);
    // #497 — `resume` folds NO event, so there is no appended `seq` to key its
    // diagnostics to. They are keyed at the log position they were DERIVED AT
    // (the max seq of the projection) under a distinct `phase`, which is exactly
    // why `phase` is in the unique key: `retry-alarm.ts` appends `node.retryDue`
    // at seq N, folds it, and its afterCommit drives straight here — where the
    // projection's max seq IS N. Same key, two different derivations; without
    // `phase` the insert's `OR IGNORE` would splice them into one list that is
    // silently part-fold, part-resume.
    //
    // This is also the reason the sink is DURABLE rather than re-derived on read
    // by an endpoint that folds the log: these diagnostics are not a function of
    // the log, so no re-fold could reproduce them.
    const at = maxRunEventSeq(deps.db, runId);
    if (at !== null) {
      recordRunDiagnostics(deps.db, runId, at, 'resume', result.diagnostics, deps.log);
    }
    syncRunLifecycle(deps.db, runId, result.state.status);
    await pump(deps, engine, result.state, result.commands);
  }
}

/**
 * Start a fresh run: resolve its params (secrets stripped), append `run.started`
 * and drive it to quiescence. Refuses a run that already has a log — starting is
 * for a `pending` run; a crashed run is resumed by the boot reconciler instead.
 *
 * NOT self-locking: its caller (`launcher.ts`) wraps this AND its failure
 * cleanup in one `drives.serialize`, so the interrupt append cannot interleave
 * with another drive either. A lock taken here would leave that gap open.
 */
export async function startRun(
  deps: DriverDeps,
  run: Run,
  triggerContext?: TriggerContext,
): Promise<RunState> {
  const existing = loadEngineEvents(deps.db, run.id);
  if (existing.length > 0) {
    // CX2 (#1320) — a cancel's drive can reach a not-yet-started run first and
    // finish it `cancelled` (spec D5). Starting it afterwards is not a fault, so
    // it is not reported as one: the run is already over. Scoped to exactly that
    // shape; every other existing log still refuses, as a double start should.
    const terminal = terminalFactFromLog(existing);
    if (terminal === 'cancelled' && !hasRunStartedFact(existing)) {
      syncRunLifecycle(deps.db, run.id, terminal);
      return buildEngine(deps.resolveDoc(run.pipelineVersionId)).projectRunState(existing);
    }
    throw new Error(`run '${run.id}' already has an event log — use the boot reconciler to resume`);
  }
  const pv = deps.resolveDoc(run.pipelineVersionId);
  const resolvedParams = resolveRunParams(pv, run.params);
  // #844 GL3 — the globals snapshot, beside the params and for the same reason:
  // it throws while the log is still EMPTY, before `foldPendingCancel` or any
  // other append (spec GL-D3). A child and an admitted queued run come through
  // here too, so each takes its own live snapshot at its own start.
  const globals = resolveRunGlobals(deps.db, run);
  const engine = buildEngine(pv);

  // #5 S12 — seed the durable trigger context BEFORE `run.started`, so a root
  // node's config can read `${trigger.*}` on the first dispatch. Deliberately
  // appended AFTER `resolveDoc`/`resolveRunParams` (above): those throw on a bad
  // doc/params, and doing so with an EMPTY log lets `terminalizeInterrupted`
  // patch the row cleanly to `interrupted` — front-loading this append would
  // instead strand a lone-`run.triggerContext` log and a `pending` zombie row.
  // Only emitted when a trigger fired the run; a child `call_pipeline` run passes
  // none, so its `RunState.triggerContext` stays `null`.
  let seed = engine.seedState();
  // CX2 (#1320, spec D5) — cancelled before it started: fold the cancel onto the
  // seed, which finishes the run `cancelled` at once. No `run.started` is
  // written, so no work was ever begun.
  const cancelled = foldPendingCancel(deps, engine, seed, run.id);
  if (cancelled !== null) return pump(deps, engine, cancelled.state, cancelled.commands);
  if (triggerContext !== undefined) {
    const tctxEvent: EngineEvent = {
      type: 'run.triggerContext',
      runId: run.id,
      triggerId: triggerContext.triggerId,
      // Omit the optionals when absent so the durable payload stays minimal and
      // folds to `null` on the other side (schema fields are `.optional()`). Both
      // are normalized to `null` by `launcher.fire()`, so a single `!== null`
      // suffices — `body` is never `undefined` here.
      ...(triggerContext.scheduledTime !== null
        ? { scheduledTime: triggerContext.scheduledTime }
        : {}),
      ...(triggerContext.body !== null ? { body: triggerContext.body } : {}),
    };
    seed = appendAndFold(deps.db, deps.bus, engine, seed, tctxEvent, deps.log).state;
  }

  const started: EngineEvent = {
    type: 'run.started',
    runId: run.id,
    pipelineVersionId: run.pipelineVersionId,
    // Stamped from the run ROW, not a fresh clock: `runs.started_at` already
    // owns "when did this run start", so reading the clock again here would give
    // one named fact two durable answers that silently disagree — by minutes,
    // once #5's scheduler admits queued runs. Logging it as a fact (rather than
    // letting the reducer read a clock) is what keeps `${run.startedAt}`
    // identical on every replay.
    startedAt: new Date(run.startedAt).toISOString(),
    params: resolvedParams,
    ...(globals !== undefined ? { globals } : {}),
  };
  // #497: this fold is where `docDefects` drain — `onRunStarted` reports every
  // defect the bind neutralized (#480/#487/#488), once per run. Before the sink
  // existed they were derived here and dropped on the floor. Folds onto `seed`
  // (the post-`run.triggerContext` state, #5 S12), so `onRunStarted` carries the
  // trigger context across the started transition rather than dropping it.
  const result = appendAndFold(deps.db, deps.bus, engine, seed, started, deps.log);
  syncRunLifecycle(deps.db, run.id, result.state.status);
  return pump(deps, engine, result.state, result.commands);
}

export { TERMINAL_RUN };
