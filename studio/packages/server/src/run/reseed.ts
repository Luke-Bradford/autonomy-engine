import {
  copiedIdsOf,
  copiedVariableWritesOf,
  resolveRunParams,
  type EngineEvent,
  type VariableWrite,
} from '@autonomy-studio/shared';
import { createRun, findLiveRerunOf, getRun } from '../repo/runs.js';
import { loadEngineLog, terminalFactFromLog } from './events.js';
import { buildEngine, type DriveDeps } from './driver.js';
import { GlobalStartError, resolveRunGlobals } from './globals.js';
import type { Db } from '../repo/types.js';
import { foldOutOfBand, publishThenDrive } from './out-of-band.js';
import { copiedUserPropertiesOf, projectActivityRuns } from './activity-runs.js';

/**
 * RS2 — the LIVE rerun-from-failed PRODUCER: start a NEW run `R2` that skips the
 * source run `R1`'s already-succeeded work and resumes from the failure.
 *
 * The mechanism RS1 shipped (the reducer's `run.started.rerunOf` defer + the
 * `run.reseeded` fold) is applied here by APPENDING the reseed pair to R2's log:
 *   `run.triggerContext?` (R1's, replayed verbatim so `${trigger.*}` reuses R1's
 *   fire-time facts — the single SSOT, spec §"The reseed event") →
 *   `run.started{rerunOf: R1}` (defers start-time dispatch) →
 *   `run.reseeded{sourceRunId: R1, frontier, copiedOutputs, copiedContainers, childLinks?}`
 * (the frontier computed by the PURE `engine.reseedFrontier`).
 *
 * CRASH-SAFETY (RS1's load-bearing invariant): the deferred `run.started{rerunOf}`
 * folds to a `running`/all-pending half-state that, resumed WITHOUT its following
 * `run.reseeded`, RE-DISPATCHES the frontier (re-executing copied work). So the
 * three appends land in ONE `db.transaction` — and the run row is synced to its
 * folded status INSIDE that transaction: the row is created `pending`, and the boot
 * reconciler scans `running` rows ONLY, so a committed reseed log left on a
 * `pending` row would be permanently stranded. Syncing to `running` in-tx closes
 * that. The bus is fed only AFTER commit (a subscriber must never see an event a
 * rollback could erase), then `driveRun` re-projects and `resume` re-derives the
 * dispatch BEYOND the frontier — the exact append-in-one-tx + drive-after-commit
 * shape as `external-wait-service.ts`.
 *
 * PROVENANCE / SETTLED FORKS (operator, spec §Provenance):
 *  - **Params are NOT overridable.** R2 reuses R1's params EXACTLY (the copied
 *    frontier outputs were computed under them; a new-param/old-output mix is a
 *    silent inconsistency). `rerunFromFailed` takes no param argument. Override is
 *    a simple-rerun (F11) concern, which copies nothing.
 *  - **R2 pins R1's `pipelineVersionId`** (same immutable version ⇒ same output
 *    contract, so `copiedOutputs` are trusted raw — RS1's sourcing contract).
 *  - **`triggerId = null`, `parentRunId = null`.** A rerun is an explicit operator
 *    action, not a trigger fire; `${trigger.*}` still resolves via the replayed
 *    `run.triggerContext` event (which carries R1's triggerId), and rerun lineage
 *    is the `run.started.rerunOf` link (the `runs.rerunOf` row column is RS6).
 *
 * CONSCIOUS NON-GOAL (RS2): a rerun drives immediately and does NOT pass through
 * the launcher's concurrency admission (`launcher.ts`) — an explicit operator
 * rerun is not gated by the trigger/pipeline caps that bound AUTOMATED fires.
 * Routing reruns through admission is a later refinement, not a defect. (The
 * editor's Run, `launcher.runNow` — #1395 — IS capped, and says why.)
 */
export interface ReseedService {
  /**
   * Start a rerun-from-failed of `sourceRunId`. Resolves once R2 is durably created
   * + its reseed pair committed; R2 then DRIVES IN THE BACKGROUND (like a manual
   * fire — `launcher.launch`), so the caller does not block on the whole rerun.
   *
   * Returns R2's id + `drive`, the background drive promise. HTTP callers send
   * `202 { runId }` and ignore `drive` (a long rerun must not hold the request
   * open); tests await `drive` to observe R2's terminal outcome. `drive` never
   * rejects — `driveRun` owns its faults (`terminalizeInterrupted`) — and a crash
   * before it runs recovers via the boot reconciler (R2's row is durably `running`
   * with its reseed log, the RS1 crash-safety invariant).
   * @throws {RerunNotEligibleError} if the source run is missing, has no log, or
   *   did not terminate in a FAILURE (`failure`/`interrupted`/`cancelled` — CX
   *   spec D9) — only a run that did not succeed is rerun-from-failed eligible; a
   *   successful run has nothing to resume from —
   *   or (#896) if a rerun of it is still live, which is the transient one: at most
   *   one rerun of a given source run may be in flight at a time, so a remount or a
   *   second tab cannot bill the same resumed work twice.
   * @throws {DocUnresolvableError} if the source run's immutable pipeline version
   *   no longer resolves (deleted/unparseable) — a rerun cannot re-pin it.
   */
  rerunFromFailed(sourceRunId: string): Promise<{ runId: string; drive: Promise<void> }>;
  /**
   * #1484 OR35 M4 — rerun `sourceRunId` from `activityId`: the same reseed, with
   * the chosen activity and everything downstream of it left off the frontier
   * (`ReseedFrontierOptions.from`), so they run again on the successful work
   * upstream. Unlike a rerun from failed, the source may have succeeded: it only
   * has to have ended. Params and globals are the source's, as for a rerun from
   * failed, because upstream outputs are reused. Same one-live-rerun guard.
   * @throws {RerunNotEligibleError} as `rerunFromFailed` (except a successful
   *   source), or when the version that ran has no activity `activityId`.
   * @throws {DocUnresolvableError} as `rerunFromFailed`.
   */
  rerunFromActivity(
    sourceRunId: string,
    activityId: string,
  ): Promise<{ runId: string; drive: Promise<void> }>;
}

/** Which reseed a producer call makes; `from_activity` names the activity. */
type ReseedMode = { kind: 'from_failed' } | { kind: 'from_activity'; activityId: string };

/**
 * The source run cannot be rerun this way RIGHT NOW: it is missing, has no
 * event log, did not terminate in a failure (rerun from failed) or at all, names
 * no such activity (rerun from activity), or (#896) already has a rerun in
 * flight. Client-safe — carries the id + a short reason, never run contents. The
 * route maps it to `409` (a conflict with the request).
 *
 * Note the last reason is TRANSIENT, unlike the others: the source run is
 * perfectly eligible and becomes rerunnable again the moment the live rerun
 * terminates. The reason string says so; the class does not distinguish them,
 * because nothing consumes the difference yet — the web client surfaces the
 * message verbatim. A UI that wanted to offer "go to the run already in flight"
 * would need a distinct error code (the `stale_write` precedent in `errors.ts`),
 * and should add one then rather than string-match this.
 */
export class RerunNotEligibleError extends Error {
  constructor(
    public readonly sourceRunId: string,
    public readonly reason: string,
  ) {
    super(`run '${sourceRunId}' cannot be rerun: ${reason}`);
    this.name = 'RerunNotEligibleError';
  }
}

export function createReseedService(deps: DriveDeps): ReseedService {
  const { db } = deps;
  return {
    rerunFromFailed: (sourceRunId) => reseed(sourceRunId, { kind: 'from_failed' }),
    rerunFromActivity: (sourceRunId, activityId) =>
      reseed(sourceRunId, { kind: 'from_activity', activityId }),
  };

  async function reseed(
    sourceRunId: string,
    mode: ReseedMode,
  ): Promise<{ runId: string; drive: Promise<void> }> {
    // 1. The source run must exist, have a log, and have ended. The LOG decides
    // terminality (#443) — never a re-fold. `success` is excluded for a rerun
    // from failed: it resumes from a failure, and a fully-successful run would
    // copy its entire graph and finish immediately (a simple rerun's job, F11).
    // A rerun from activity has its own starting point, so a success is fine.
    const sourceLog = loadEngineLog(db, sourceRunId);
    const sourceEvents = sourceLog.map((entry) => entry.event);
    if (sourceEvents.length === 0) {
      throw new RerunNotEligibleError(sourceRunId, 'the run has no event log');
    }
    const terminal = terminalFactFromLog(sourceEvents);
    if (terminal === null) {
      throw new RerunNotEligibleError(sourceRunId, 'the run has not terminated');
    }
    if (terminal === 'success' && mode.kind === 'from_failed') {
      throw new RerunNotEligibleError(sourceRunId, 'the run succeeded (nothing to resume from)');
    }

    const source = getRun(db, sourceRunId);
    if (source === null) {
      // Raced a deletion between the log read and here.
      throw new RerunNotEligibleError(sourceRunId, 'the run no longer exists');
    }

    // 1b. #896 — at most ONE live rerun per source run. A rerun re-executes every
    // node from the failure onward, so a second one of the same source is a second
    // bill for work already under way. The client cannot own this guard: its
    // in-flight flag is component state on a page keyed by run id, so navigating
    // away mid-flight and back re-arms the button — and a second tab or a `curl`
    // never had the flag at all. Nor would an idempotency KEY fix it, since the
    // remount that loses the flag loses a client-minted key with it; a key that
    // survived would have to be derived from the source run id, which is this.
    //
    // Checked HERE, before the expensive part, deliberately. Nothing in this
    // method awaits between the check and `createRun` below — every step is
    // synchronous (better-sqlite3, one connection, one process; the method is
    // `async` only to satisfy the interface) — so two calls cannot interleave and
    // an early check is exactly as atomic as one inside the transaction, while
    // sparing a duplicate click a full log replay + frontier projection. It also
    // has to precede `resolveDoc`: "your rerun is already running" is actionable,
    // and must not be masked by an unresolvable-version message that is not.
    const liveRerun = findLiveRerunOf(db, sourceRunId);
    if (liveRerun !== null) {
      throw new RerunNotEligibleError(
        sourceRunId,
        `a rerun of it is already in progress ('${liveRerun.id}', ${liveRerun.status})`,
      );
    }

    // 2. Resolve the SAME immutable version R1 pinned; build the engine + project
    // R1's state. `resolveDoc` throws `DocUnresolvableError` if the version is
    // gone/unparseable — a rerun cannot re-pin it, so let it propagate (409).
    const doc = deps.resolveDoc(source.pipelineVersionId);
    if (
      mode.kind === 'from_activity' &&
      !doc.nodes.some((n) => n.id === mode.activityId) &&
      !(doc.containers ?? []).some((c) => c.id === mode.activityId)
    ) {
      throw new RerunNotEligibleError(
        sourceRunId,
        `the version it ran has no activity '${mode.activityId}'`,
      );
    }
    const engine = buildEngine(doc);
    const sourceState = engine.projectRunState(sourceEvents);

    // 3. The PURE frontier over R1's projection (strict successful prefix), less
    // the chosen activity and its downstream for a rerun from activity.
    const reseed = engine.reseedFrontier(
      sourceState,
      mode.kind === 'from_activity' ? { from: mode.activityId } : {},
    );
    const { frontier, copiedOutputs, copiedContainers, childLinks, copiedInactive } = reseed;
    // #1673 — the user properties R1 recorded for each copied node, so the
    // rerun's reused rows show what the work it reused ran with. Display only:
    // a projection that throws costs the reused rows their cells, never the rerun.
    let copiedUserProperties: ReturnType<typeof copiedUserPropertiesOf> = {};
    try {
      copiedUserProperties = copiedUserPropertiesOf(
        projectActivityRuns(doc, engine, sourceLog).rows,
        frontier,
      );
    } catch (err) {
      deps.log?.warn?.(
        { err, sourceRunId },
        'rerun: the source run’s activity runs would not project; reused rows show no user properties',
      );
    }
    // #844 V5 (spec V-D7) — exactly the COPIED nodes' variable writes, in R1's
    // log order (R1's own carried writes first, for a rerun of a rerun).
    const copiedVariableWrites = copiedVariableWritesOf(
      sourceEvents,
      copiedIdsOf(reseed, doc.containers ?? []),
    );

    // 4. `resolveRunParams` reproduces R1's resolved params (same version, same
    // raw params) for the `run.started` payload — computed BEFORE the tx (pure).
    const resolvedParams = resolveRunParams(doc, source.params);
    const sourceTctx = sourceEvents.find((e) => e.type === 'run.triggerContext');
    const globals = rerunGlobals(db, source, sourceEvents);

    // 5+6. Create R2 and append the whole reseed pair in ONE transaction, so a
    // crash can never leave a `pending` R2 row with no log (or a lone
    // `run.started{rerunOf}` half-state — RS1's crash-safety invariant). The row
    // is created + its status synced to the folded state ALL in-tx; the boot
    // reconciler scans `running` rows, so a crash after commit recovers R2. `bus`
    // is `undefined` in-tx — a rolled-back event must never reach a subscriber;
    // the committed records are published after commit. Replay R1's
    // `run.triggerContext` event VERBATIM (swap runId) so `${trigger.*}` reuses
    // R1's fire-time facts.
    const { runId, records } = db.transaction(() => {
      const r2 = createRun(db, {
        ownerId: source.ownerId,
        pipelineVersionId: source.pipelineVersionId,
        triggerId: null,
        parentRunId: null,
        params: source.params,
        // RS6 — durable lineage: the row records the rerun-from-failed link in
        // the SAME tx as the `run.started{rerunOf}` event appended below, so
        // the row projection and the event log can never disagree.
        rerunOf: sourceRunId,
        rerunKind: mode.kind,
      });
      const tctx: [] | [EngineEvent] =
        sourceTctx !== undefined && sourceTctx.type === 'run.triggerContext'
          ? [{ ...sourceTctx, runId: r2.id }]
          : [];
      const started: EngineEvent = {
        type: 'run.started',
        runId: r2.id,
        pipelineVersionId: source.pipelineVersionId,
        startedAt: new Date(r2.startedAt).toISOString(),
        params: resolvedParams,
        ...(globals !== undefined ? { globals } : {}),
        rerunOf: sourceRunId,
      };
      // The schema keeps `copiedVariableWrites` optional for OLD logs only; a new
      // reseed must always write it, so this writer's type requires it.
      const reseeded: Extract<EngineEvent, { type: 'run.reseeded' }> & {
        copiedVariableWrites: VariableWrite[];
      } = {
        type: 'run.reseeded',
        runId: r2.id,
        sourceRunId,
        frontier,
        copiedOutputs,
        copiedContainers,
        // RS4 — omitted when no call node was copied, so a reseed with none
        // logs exactly the shape it did before the field existed.
        ...(childLinks.length > 0 ? { childLinks } : {}),
        copiedVariableWrites,
        // #1669 — likewise omitted when no copied node is inactive.
        ...(copiedInactive.length > 0 ? { copiedInactive } : {}),
        // #1673 — likewise omitted when no copied node recorded any.
        ...(Object.keys(copiedUserProperties).length > 0 ? { copiedUserProperties } : {}),
      };

      const { records: recs } = foldOutOfBand(
        db,
        engine,
        engine.seedState(),
        [...tctx, started, reseeded],
        deps.log,
      );
      return { runId: r2.id, records: recs };
    });

    // 7. AFTER commit: feed the live-tail bus, then drive R2 IN THE BACKGROUND
    // (fire-and-forget, the manual-fire convention — the caller does not block on
    // the whole rerun). `resume` re-derives the dispatch beyond the frontier (a
    // settled `ready` node carries its `currentAttemptId`, so `onResumed` re-emits
    // it; copied frontier successes carry none and are skipped — no double
    // execution). `driveRun` owns its own faults, so `drive` never rejects.
    const drive = publishThenDrive(deps, records);
    return { runId, drive };
  }
}

/**
 * #844 GL3 (spec GL-D3) — the globals a rerun-from-failed logs: the SOURCE run's
 * logged snapshot, VERBATIM, never the live values. The RS param rule, for the
 * same reason: the copied frontier's outputs were computed under the old
 * values, and mixing in new ones would be a silent inconsistency. So the rerun
 * still works after a global it read was edited or deleted. (A `call_pipeline`
 * child the rerun dispatches afresh takes its own live snapshot at its start.)
 *
 * A source cancelled before it started logged no `run.started`, so it copied
 * nothing and has nothing to copy: that rerun is a fresh start, and takes a
 * live snapshot under the start check.
 */
function rerunGlobals(
  db: Db,
  source: { id: string; ownerId: string | null; pipelineVersionId: string },
  sourceEvents: readonly EngineEvent[],
): Record<string, unknown> | undefined {
  const started = sourceEvents.find((e) => e.type === 'run.started');
  if (started !== undefined && started.type === 'run.started') return started.globals;
  try {
    return resolveRunGlobals(db, source);
  } catch (err) {
    if (err instanceof GlobalStartError) throw new RerunNotEligibleError(source.id, err.message);
    throw err;
  }
}
