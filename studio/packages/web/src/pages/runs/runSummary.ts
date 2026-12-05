import {
  accumulateMetered,
  docNodeIdOf,
  emptyMeteredTotals,
  nodeCostFromTotals,
  parseInstanceKey,
  TERMINAL_NODE,
  TERMINAL_RUN_ROW_STATUS,
  TERMINAL_RUN_STATUS,
  terminalStatusOf,
  UNPARK_EVENTS as ENGINE_UNPARK_EVENTS,
  type CaptureToolTurn,
  type DispatchInput,
  type EngineEvent,
  type ErrorDetail,
  type FailureKind,
  type MeteredTotals,
  type NodeCost,
  type NodeRunStatus,
  type RunStatus,
  type RunEvent,
  type RunLifecycleStatus,
  type RunState,
  type VariableWrite,
  type WaitingReason,
  webCallbackOutcome,
  WEB_NO_REQUEST_OUTPUTS,
} from '@autonomy-studio/shared';

import { parseEngineEvent } from './parsedEvent';
import type { Overlay } from './useRunProjection';
import type { StreamPhase } from './useRunStream';

/**
 * PURE derivations the live-run view renders from a run's event log. They take
 * the same `RunEvent` envelopes the REST replay returns and the WebSocket
 * tails, so history and live frames fold identically. Nothing here does I/O or
 * touches `window` except `runStreamUrl`, whose location is injectable for
 * tests.
 *
 * The full engine reducer (`createEngine(doc).projectRunState`) is the SSOT for
 * node state, and as of U11 the run page DOES fold it — R1
 * (`GET /api/runs/:id/detail`) resolves the version doc it needs, and
 * `runProjection.ts`/`RunCanvas.tsx` draw the result on the graph.
 *
 * This doc-FREE derivation is kept deliberately, and is not a leftover. It needs
 * no doc, so it still renders for a run whose version no longer resolves, and it
 * still renders while the stream is mid-replay — both cases where the overlay
 * correctly refuses to draw.
 *
 * U25 ended the second half of that arrangement. The fold is still doc-free, but
 * its status vocabulary is no longer its OWN: it speaks the engine's
 * `NodeRunStatus` and only ever emits the subset a bare event log can justify.
 * "Where the two disagree the engine is right" used to be a docblock promise
 * that no code kept — the page rendered both and let them contradict each other.
 * `reconcileNodeActivity` is that promise as code.
 */

/** Same-origin WebSocket URL for a run's live event tail. `wss` under TLS. */
export function runStreamUrl(
  runId: string,
  loc: { protocol: string; host: string } = window.location,
): string {
  const proto = loc.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${loc.host}/api/runs/${encodeURIComponent(runId)}/events/stream`;
}

/**
 * What the monitor says a node is doing — the ENGINE's vocabulary, so the graph
 * and the table cannot word the same node differently (U25). It was its own
 * five-word enum until then, which is what let one page say `retry_pending`
 * above and `retrying` below for one node.
 *
 * A bare event log cannot justify all ten members, and this fold emits only the
 * ones it can observe:
 *
 * - `dispatched` — a `node.dispatched`, or a control node's own evaluation.
 * - `retry_pending` — #483/F2b: the node failed `transient`ly, its policy still
 *   has budget, and it is waiting out the retry interval.
 * - `wait_pending` / `external_wait_pending` — the node is PARKED on a DURABLE
 *   alarm that announced itself in the log: a `wait`'s timer, or a `webhook`'s
 *   inbound callback. These were ONE word (`waiting`) before U25, which told an
 *   operator staring at a stuck run that it was parked without saying on what —
 *   the difference between "wait for it" and "something external owes us a
 *   call". The log always knew; every reader threw it away.
 * - `success` / `failure` — terminal.
 *
 * The four it cannot emit are exactly the four that need the doc, and they are
 * why `reconcileNodeActivity` exists: `pending`/`ready` (no event is appended
 * for a node that has not started) and `skipped` (routing-around emits nothing
 * at all — the reducer computes it), plus the engine's `waiting`, which means a
 * `call_pipeline`'s child run is in flight. A call node USED to be the one park
 * this fold structurally could not see: the engine parks it via a `startChild`
 * COMMAND, and while `call.returned` was its only event there was nothing in the
 * log to fold for the entire time a child ran (#735's blind spot). #796 closed
 * that with `call.started` — a new engine event, as the diagnosis said it needed
 * rather than a projection change — and the same ticket landed real child
 * execution, so the earlier note here that `call_pipeline` "does not execute yet"
 * and that there was therefore "no child run to be blind to" is now false twice
 * over. The residual park this fold still cannot see is the window between the
 * command and that append, which a crash can freeze.
 *
 * The holds are healthy, in-progress states, and deliberately distinct from
 * `dispatched`: dispatched means the node is executing, and a held/parked node
 * is not — conflating them would tell an operator watching a stuck run that
 * work is happening when nothing is.
 */
/** #1746 — a parked re-check's reason and its times (epoch ms), once armed. */
export interface WaitingOn {
  reason: string;
  nextCheckAt: number | undefined;
  giveUpAt: number | undefined;
}

export interface NodeActivity {
  nodeId: string;
  status: NodeRunStatus;
  /**
   * Non-fatal advisory events recorded for this node. Warnings do not decide
   * status or create a row; this count only makes an existing row discoverable
   * after the raw event feed has dropped older entries.
   */
  warningCount: number;
  /**
   * How many times the node has been STARTED, and retries bump it.
   *
   * For an executed node that is its dispatch count. But SIX activity kinds are
   * engine-evaluated and never dispatched at all — `if`, `switch`, `wait`,
   * `webhook`, `fail`, `filter` — as is a `call_pipeline` node, so counting only
   * `node.dispatched` would leave every one of them reading terminal after 0
   * attempts, i.e. "never ran".
   *
   * Two rules cover them without a doc (which this view does not have, so it
   * cannot ask what KIND a node is):
   *  - an event that STARTS a node counts (a dispatch, an `if`/`switch`
   *    evaluation, a `wait`/`webhook` park) — each carries its own `attemptId`,
   *    so one event is one attempt exactly;
   *  - a TERMINAL event for a node with no attempts yet is itself the start
   *    (`fail`/`filter`, whose only event is their `node.failed`/`node.succeeded`,
   *    and a call node, whose only event is `call.returned` or — adopting an
   *    already-announced child — `call.detached`). A dispatched node
   *    already has attempts ≥ 1 by then, so this never double-counts.
   */
  attempts: number;
  /** Count of streamed `node.output` observability events. */
  outputs: number;
  /** Name of the most recent `node.output`, if any (a live progress hint). */
  lastOutputName: string | undefined;
  /**
   * #1299 — the most recent `node.output` of the CURRENT attempt, name and value
   * together: a copy's per-batch progress tick is only useful once the running
   * node shows its latest value. One object rather than a sibling `value` field,
   * because `node.output.value` is `z.unknown()` — a tick whose value is
   * `undefined` must still read as a tick.
   *
   * Cleared on every dispatch and retry re-open, unlike `lastOutputName`: this is attempt-scoped
   * progress, and attempt 1's "1,000 rows in flight" shown while attempt 2 runs
   * would be a live reading of a copy that has already rolled back. Shared by a
   * parallel foreach's item instances like the rest of the row, so there it is
   * whichever item ticked last.
   */
  lastOutput: { name: string; value: unknown } | undefined;
  /** The failure message, once the node has failed. */
  error: string | undefined;
  /**
   * #1 F0's machine-readable failure CLASS, off the `node.failed` that set
   * `error` — the difference between "the provider throttled us" and "the
   * credential is wrong", which the raw message is not obliged to say.
   *
   * `undefined` is a real answer, not a gap. THREE paths reach a failed node
   * without a stated class: `externalWait.expired`, whose expiry alarm fails the
   * node directly; `call.returned{childOutcome !== 'success'}`, which reports a
   * child run's verdict and has no failure of its own to classify; and a
   * `node.failed` appended before F0 minted the field, whose class the schema's
   * `.default('permanent')` supplies at the PARSE boundary rather than the
   * producer. Readers must render the absence rather than substitute a default —
   * the reducer's own reading of an expired wait as permanent lives in the
   * reducer, and restating it here would make this a second, drifting authority
   * on it.
   */
  failureKind: FailureKind | undefined;
  /** The optional machine detail beside `failureKind` (`FAILURE_CODES`, open). */
  failureCode: string | undefined;
  /**
   * #996 M6 (#1162, data-movement spec §2.1) — WHERE this node's most recent
   * dispatch actually resolved to, for a DATASET-BOUND activity (`copy`).
   *
   * §2.1 states the debt in as many words: the node holds a dataset *ref*, and
   * a dataset row is MUTABLE, so a rerun pinned to the same `pipelineVersionId`
   * writes wherever that dataset points TODAY. The compensating control it
   * names is the dispatch record — "the run log says where it actually wrote,
   * not merely which dataset it named". M6 slice B (#1149) made that record
   * durable; this is the fold that lets a human read it.
   *
   * `undefined` is a real answer, not a gap, and is never manufactured: only a
   * dataset-bound activity resolves an address at all, and a `node.dispatched`
   * appended before #1149 carries no such fact to invent. Unlike `failureKind`
   * no raw-payload check is needed to tell those apart from a default — the
   * field is `.optional()` with NO `.default()` in `EngineEventSchema`, so the
   * parsed event is already honest about absence.
   *
   * LAST DISPATCH WINS, deliberately. A retry can resolve somewhere the
   * previous attempt did not, and pairing attempt 1's target with attempt 2's
   * outcome would answer "where did this data go" wrongly and confidently. The
   * per-ATTEMPT record stays in the event feed, which glosses each dispatch.
   *
   * PAIRED BY FOREACH ITEM, like `input` (#1340). `ensure` folds a parallel
   * foreach's `w@1` and `w@2` onto one `w`, and items genuinely resolve
   * DIFFERENT addresses: `datasetParams` are `${}`-substituted per item, and
   * `path` is an overridable dataset parameter, so `'${item}'` names a
   * different file for each. When the row shows a settled item's result
   * (`instanceId`) this is that item's own address — absent if that item has
   * no dispatch on record — and otherwise the latest dispatch's, which
   * `inputInstanceId` names.
   */
  datasetAddresses: Extract<EngineEvent, { type: 'node.dispatched' }>['datasetAddresses'];
  /**
   * #890 — the input a dispatch recorded: the node's config after
   * `${}` substitution, as bounded JSON text (`captureDispatchInput`). The marker
   * on a secure node. `undefined` is an honest absence, never a default: a log
   * written before #890, an `llm_call` not on `capture: 'full'`, and every node
   * the executor never dispatches (control activities, a pipeline call, a node
   * rerun-from-failed copied) record none.
   *
   * Last dispatch wins, and cleared with `datasetAddresses` when a node re-opens,
   * for the same reason: a retry resolves its input afresh. EXCEPT when the row
   * shows a settled foreach item's result (`instanceId`): then it is that item's
   * own input, so a result and an input from different items are never paired.
   */
  input: DispatchInput | undefined;
  /**
   * #890 — the connection and dataset PARAMETERS that same dispatch applied
   * (`node.dispatched.params`), which `input` cannot show because it is the
   * node's config only. Set, replaced, cleared and paired by foreach item at
   * exactly the points `input` is, so the two always describe one dispatch.
   */
  params: DispatchInput | undefined;
  /**
   * #1567 OR36 — that same dispatch's record of how each `${}` became its value
   * (`node.dispatched.expressions`), and of each dataset end as it was
   * (`datasetSnapshots`: kind, config after parameters, a query's SQL, the row
   * hash). Set, replaced, cleared and paired by foreach item exactly as `params`.
   */
  expressions: DispatchInput | undefined;
  datasetSnapshots: DispatchInput | undefined;
  /**
   * #1567 OR36 — how an engine-evaluated activity decided (If, Switch, a
   * variable write, Filter, Fail): its latest attempt's recorded evaluation.
   */
  evaluation: DispatchInput | undefined;
  /** #1567 OR36 — a thrown error's cause chain and stack (`node.failed.detail`). */
  errorDetail: ErrorDetail | undefined;
  /**
   * #1746 — why a Wait until is parked on its re-check timer: the last
   * `node.notReady`'s reason, and the times `node.recheckScheduled` armed. Read it
   * only while `status` is `wait_pending`; it is not cleared when the node
   * settles, because the status is what says whether it still applies.
   */
  waiting?: WaitingOn | undefined;
  /** #1567 OR36 — the parameters a pipeline call passed its child (`call.started.params`). */
  callParams: DispatchInput | undefined;
  /**
   * #890 — WHICH foreach item's dispatch `input`, `params` and `datasetAddresses`
   * describe (`'w@2'`, as `instanceId`). An item's dispatch genuinely differs
   * from its siblings', and `instanceId` is stamped by TERMINAL events only — so
   * a parallel item still running would otherwise label another item's dispatch
   * with the settled one's.
   */
  inputInstanceId: string | undefined;
  /**
   * The DECLARED outputs recorded by the node's most recent TERMINAL-SUCCESS
   * event — the node's typed result contract, distinct from
   * `outputs`/`lastOutputName` above, which count the streamed `node.output`
   * observability frames.
   *
   * `node.succeeded` is only the commonest of those events, not the only one
   * (#911): a parked node resolves on `externalWait.completed` / `timer.due`, an
   * engine-evaluated control node on `condition`/`switch.evaluated`, a call node
   * on `call.returned`, and a rerun's COPIED frontier on the run-level
   * `run.reseeded` (#918) — none of which is followed by a `node.succeeded`.
   * Each of those SIX sets this field, because the alternative is a successful
   * node whose result reads as unrecorded.
   *
   * That list is the whole of the union today, and the `never` assertion at the
   * foot of the switch is what keeps it so: a seventh event cannot be added
   * without its author choosing a side.
   *
   * `undefined` vs `{}` are DIFFERENT claims and this reader keeps them apart:
   * `undefined` means no terminal result is on record (never reported, still
   * running, parked, failed, or reset by a re-attempt), `{}` means one IS on
   * record and it is empty. The panel renders them differently for that reason —
   * absent section vs "No output values were recorded." — so collapsing them
   * would report an absent fact as a benign default. Note the empty case says
   * nothing about the node's CONTRACT: a pre-A16 `externalWait.completed` folds
   * to `{}` on a webhook that declares outputs.
   *
   * It holds what the EVENT recorded, which is not always the same set the
   * engine made refable: `onExternalWaitCompleted` re-filters an inbound
   * callback body against the immutable version's declared contract and stores
   * `{}` when that contract is absent or invalid, so a hand-crafted event could
   * show a key here that `${nodes.x.output.k}` will not resolve. `deriveNodeActivity`
   * takes an event log and nothing else — it has no doc and no version to filter
   * against — and the projected overlay is not a substitute (it is withheld until
   * replay completes and is absent for foreach body nodes by design, so sourcing
   * from it would blank exactly the rows this field lights up).
   */
  outputValues: Record<string, unknown> | undefined;
  /**
   * #918 / RS6 — the SOURCE run this node's result was COPIED from, when the
   * node did not execute in this run at all. `undefined` for every ordinary
   * node, so the claim is made exactly where it is true.
   *
   * A rerun-from-failed reseeds its successful prefix rather than re-running it:
   * `run.reseeded` marks each frontier node terminal-`success` carrying R1's
   * stored outputs, and `reduce.ts` writes it `{status:'success', attempts:0}` —
   * byte-identical to an executed success. Without this field the monitor would
   * present another run's result as this run's work, which the RS spec calls a
   * correctness lie rather than a cosmetic one, and the `0 attempts` beside it
   * would read as a rendering bug instead of as the fact it is.
   *
   * WHY THE ID AND NOT A BOOLEAN, given `RunDetailPage` already renders "Rerun
   * of <sourceRunId>" from the run row: that row comes from a REST read of the
   * run, and this fold's whole reason for existing is the path where that read
   * is absent or the pipeline version will not resolve while the event log still
   * renders (see `useRunProjection`). A boolean would make the panel's sentence
   * depend on a second source that can be missing exactly when this one is not.
   * The two cannot disagree when both are present — `reseed.ts` writes the
   * `rerunOf` column and appends this event in ONE transaction.
   */
  copiedFromRunId: string | undefined;
  /**
   * #1600 OR41 C0c — `true` iff this node's status was RECORDED by a
   * `node.inactive` placeholder: the activity is switched off and never ran, so
   * `status` is its *Mark as* outcome, not something it did. Cleared with every
   * other result field when the node starts again (a loop round). `undefined`,
   * never `false`, otherwise, as every other absent fact on the row is.
   */
  inactive: true | undefined;
  /**
   * RS4 — the child run a COPIED `call_pipeline` node's result came from, off
   * `run.reseeded.childLinks`. Set only alongside `copiedFromRunId` and cleared
   * with it: the two are one fact (this result was computed elsewhere, and here
   * is where).
   *
   * A SEPARATE FIELD, never folded into `childRunIds`, and the difference is a
   * claim about money. `childRunIds` are the children THIS run spawned, and
   * `RunCostSummary` reads them as spend this run's total excludes. A reused
   * child spent nothing in this run — its cost belongs to the run it was
   * spawned in — so listing it there would state an exclusion that never
   * happened.
   *
   * It can only name a run that exists: the producer derives it from a call
   * node that reached `success`, which the reducer allows only for the child
   * id it minted and the executor reports only for a child it really created.
   */
  copiedChildRunId: string | undefined;
  /**
   * #844 V7 (spec V-D9) — the variable write a `set_variable`/`append_variable`
   * node's latest result recorded: the op, the variable and the value, taken
   * from its `variable.*` event (for an `append`, the ELEMENT appended, never
   * the whole array — that is what the event carries). For a COPIED writer it
   * is the last of the reseed's `copiedVariableWrites` for that node.
   *
   * Result-scoped like `outputValues`, so a re-opened writer drops it.
   * `undefined` on every other node, and on a writer that has not written yet.
   */
  variableWrite: Omit<VariableWrite, 'nodeId'> | undefined;
  /**
   * The RAW node id the result on show came from, when it differed from the
   * canvas node id this row folds onto (`w@1` → `w`) — set by EVERY terminal
   * branch, so a parked or evaluated instance is attributed like a dispatched
   * one. `undefined` for an ordinary node, so the collapse is named exactly
   * where it happened instead of being caveated everywhere.
   *
   * It names the KEY, not a cause: an `id@n` key is how a parallel foreach's
   * items are written, but a SEQUENTIAL doc may legitimately carry a literal
   * `x@2` node id (save-time only refuses those for `batchCount >= 2`), so no
   * reader may infer "this is a parallel foreach" from its presence.
   */
  instanceId: string | undefined;
  /**
   * #867 — the envelope `ts` of the event that STARTED the latest attempt, and
   * the `ts` of the event that ENDED it. `undefined`/`undefined` is the common
   * and correct answer for a whole class of nodes; see below.
   *
   * The log's append stamps are the only clock available. The reducer is pure
   * and stamps no per-node time, and `activity.captured.latencyMs` is a
   * DIFFERENT number — one provider call's wall time, on two activity kinds —
   * so it cannot answer "how long did this node take".
   *
   * The span is per-ATTEMPT, which is what keeps it honest: a retry hold
   * (`node.retryScheduled` → `node.retryDue`, minutes under policy) sits
   * BETWEEN attempt n's end and attempt n+1's start, so it falls outside every
   * span rather than inside one. A first-dispatch→terminal span would swallow
   * it and present the total as runtime.
   *
   * Which events count is NOT the same question as which ones count an
   * `attempt` above, and conflating them is the trap here. A start may only be
   * an event with a DISTINCT later terminal — `node.dispatched`,
   * `timer.waitScheduled`, `externalWait.created`. An `if`/`switch` is started
   * AND succeeded by its single `condition.evaluated`/`switch.evaluated`, as a
   * `fail`/`filter`/`call_pipeline` node is by its single terminal event, so
   * those get no start at all and render as "no span" — never as `0ms`, which
   * would state a measurement nothing made.
   *
   * For a `wait`/`webhook` the span deliberately IS the park: for those nodes
   * waiting is the work, and `timer.due`/`externalWait.completed` are their
   * success event (no `node.succeeded` follows). So the rendered number is wall
   * clock from start to settle, INCLUDING any park — which is why the UI says
   * so rather than calling it execution time.
   */
  startedAtMs: number | undefined;
  endedAtMs: number | undefined;
  /**
   * #1007 / U12a — EVERY span this node recorded, oldest first, not just the
   * latest one the two scalars above describe.
   *
   * The scalars are unchanged and still written by the same three helpers; this
   * array is kept BESIDE them (the pattern `cost`/`toolCalls` already use) rather
   * than being made their source. That is deliberate, and the reason is the one
   * arm where the two differ: `node.retryDue` DROPS the span, because between a
   * retry firing and the re-dispatch the row must not show the previous
   * attempt's completed duration beside a running status. For the scalars that
   * drop is required behaviour; for a timeline it would erase exactly the
   * history the timeline exists to show — every policy retry would delete the
   * attempt it retried. So a drop discards an OPEN span (nothing was measured)
   * and RETIRES a closed one into this array (something was).
   *
   * The two therefore part company exactly when `dropSpan` retires a CLOSED
   * span, which has TWO producers, not one: `node.retryDue`/`node.retryRequested`
   * as described, and `closeSpan`'s instance-mismatch arm, which calls the same
   * helper — so a parallel-`foreach` row holding one completed attempt can also
   * end with scalars saying "no span" beside a last entry that has a real end.
   * Otherwise they agree, and no reader should re-derive either from this array.
   *
   * An entry is one START event to its matching TERMINAL — the same pairing the
   * `startedAtMs` docblock above defines, with the same consequences: a node
   * whose only event is its terminal (`fail`, `filter`, `call_pipeline`, `if`,
   * `switch`) contributes NO entry rather than a zero-length one, and a parallel
   * `foreach` body node contributes none either, because a start and a terminal
   * from different items are not a measurement of anything.
   *
   * These are SPANS, not attempts, and the difference is visible on a sequential
   * `foreach`: each round re-dispatches the node, so a node that never failed can
   * still hold several entries. `attempts` above counts starts and folds rounds
   * the same way; neither number is an attempt ORDINAL a reader should print.
   *
   * "Retired" means no LATER attempt rewrites an entry — it does not promise
   * immunity to a REDELIVERED terminal for the same one. `closeSpan` leaves the
   * node tracked, so a second terminal event for the same attempt would rewrite
   * that entry's end in place. This array inherits the fold's stated
   * no-staleness-guard posture (see the note above `ensure`) rather than
   * carrying its own: on such a log the arm has ALREADY rewritten the row's
   * status and outputs, and guarding only the span would leave the row reading
   * one attempt's verdict beside another attempt's bar — a second, drifting
   * authority on a redelivery the append gate is the single owner of. The
   * residual is the same one that note names, and no larger.
   *
   * READ-ONLY to every caller. Unlike `cost` and `toolCalls`, a pass-through row
   * out of `reconcileNodeActivity` shares this array with the folded row rather
   * than copying it — deliberately, since copying it per row per render would
   * allocate on a live tail's hot path to guard a hazard with no writer. Nothing
   * downstream mutates it; anything that wants to must copy first.
   */
  spans: AttemptSpan[];
  /**
   * #932 — the `call_pipeline` CHILD RUNS this node spawned, in log order.
   *
   * A child runs under its OWN run id, so its `activity.metered` events land in
   * the child's log and never in this one. Every per-run total is therefore an
   * understatement, and until this field existed the parent's log named the
   * children nowhere the operator could see: `childRunId` arrived on the events
   * below and was dropped by the fold, so a run that spent money in a sub-pipeline
   * showed a total excluding it with nothing saying so, and no route to the run
   * that holds the rest. `RunCostSummary` is what says so.
   *
   * ACCUMULATED FROM `call.started` ONLY, and that is load-bearing rather than a
   * choice of convenience. `call.returned` also carries a `childRunId`, but the
   * executor mints one for a spawn it REFUSED — `callFailed` (`executor.ts`)
   * answers a missing child-run seam, a `MAX_CALL_DEPTH` breach, a cross-owner
   * target, an archived pipeline and every other `ensure` refusal with a typed
   * `call.returned{failure}` carrying the id of a run that was never created.
   * Folding that arm would claim an exclusion that never happened and link the
   * operator to a 404. `call.started` is appended only AFTER the child's row
   * exists (its schema: the log "can hold a spawned child with no announcement,
   * but never an announcement with no child"), so every id here names a real run.
   *
   * NO RESIDUAL from the adopt-an-already-terminal-child path, though the shape
   * of `executor.ts` invites the reading that there is one (#1038 read it that
   * way): that branch resolves the node from `call.returned` and returns BEFORE
   * the announcement block, so it looks like a child that ran unannounced. It
   * cannot be — `ensure` returning `{terminal: true, announced: false}` has no
   * producer. The argument is deliberately NOT re-derived here: it lives with
   * the code it is about, in `executor.ts`'s `ensured.terminal` branch, and is
   * pinned by `executor.test.ts` ("the announcement is what unlocks the kick").
   *
   * The residual that DOES exist runs the other way, and this field is right to
   * omit it. If the announcement is DROPPED — the parent terminalized on another
   * branch while this stream sat mid-`startChild` — the child row survives as a
   * `pending` orphan that no sweep ever selects (#1041 carries the path).
   * Such a child never ran and spent nothing, so naming it under a caveat about
   * MISSING SPEND would assert money that was never spent. That is the whole
   * difference between this fold and `GET /api/runs?parentRunId=`, and it is why
   * the query is not simply the better source: it is more COMPLETE about rows
   * and less TRUTHFUL about spend.
   *
   * APPEND-ONLY and never cleared, unlike the result fields `clearResult` drops.
   * A back-edge loop re-opens a call node with a fresh `attemptId` and so a fresh
   * deterministic child id, and a parallel foreach folds its item instances onto
   * this one row — several real children, each of which really spent. Deduped
   * defensively: the producer already re-announces only when the parent's log
   * lacks that `childRunId`, and `useRunStream` dedupes by `seq`, so a duplicate
   * should not reach here at all.
   *
   * READ-ONLY to every caller, on the same terms as `spans` above: the array is
   * handed out by reference through the fold's shallow spread, so mutating it
   * mutates the projection. Anything that wants to reorder or filter must copy
   * first.
   */
  childRunIds: string[];
  /**
   * #866 — what this node SPENT: the `activity.metered` responses billed under
   * it, folded through the shared fail-closed accumulator so the per-node and
   * per-run readings cannot drift (`pricing/run-cost.ts` owns the rule).
   *
   * A node with no LLM activity holds an EMPTY cost, which is the true answer —
   * zero billed exchanges, `complete: true`, nothing to price. It is not a
   * "cost unknown": nothing was expected to be priced. The panel decides whether
   * that is worth rendering.
   *
   * SUMMED ACROSS ATTEMPTS, deliberately, unlike the result fields above which
   * `resetForNewAttempt` clears when a node re-opens. A retry re-runs the work
   * and the provider bills again; dropping attempt n's spend when attempt n+1
   * starts would under-report real money. `RunCost.responseCount` says the same
   * thing at run level ("billed exchanges … the money was spent each time").
   */
  cost: NodeCost;
  /**
   * Whether any of that spend arrived under an INSTANCE key (`w@1`), i.e. from a
   * parallel foreach ITEM rather than the canvas node itself.
   *
   * It exists because this row folds every item onto one node (`ensure`), and
   * the two things the panel shows about such a row then have DIFFERENT scopes:
   * `outputValues`/`instanceId` are ONE item's, last-write-wins, while the cost
   * is ALL of them summed. Summing is right for money — every item's charge is
   * real — but a panel that states both without qualification asserts two
   * incompatible scopes about one row, so the fact is recorded rather than left
   * for the reader to infer.
   */
  costSpansInstances: boolean;
  /**
   * #866 — the tool calls an LLM node's loop made, in LOG ORDER.
   *
   * `activity.toolCalled` carries `toolName`/`round`/`callId`/`isError` IN THE
   * CLEAR; only the args/result payloads are reduced to chars + hash. So "which
   * tools ran, in which exchange, which errored" is renderable today, and this
   * is the fold that makes it so.
   */
  toolCalls: NodeToolCall[];
  /**
   * #605 L9b — the prompt/completion TEXT a `capture: 'full'` node stored, one
   * entry per captured provider exchange, in LOG ORDER. Only captures carrying
   * text are folded: a metadata-mode capture holds lengths and hashes, and a
   * sha256 on screen is not worth a section. A secure node's texts arrive as
   * `SECURE_REDACTED` and are kept, so the panel can say they were withheld.
   */
  captures: NodeCapture[];
}

/** #605 L9b — one captured field's text, as stored. */
export interface CapturedText {
  /** What was kept — the whole text unless `truncated`. */
  text: string;
  /** The WHOLE text's length, so a cut can say how much it kept. */
  chars: number;
  truncated: boolean;
}

/** #605 L9b — one captured provider exchange of an `llm_call` node. */
export interface NodeCapture {
  model: string;
  /** The system instruction, when one was sent AND its text stored. */
  system: CapturedText | undefined;
  /** `toolTurn` marks a turn recording an earlier tool round-trip (#605). */
  messages: (CapturedText & {
    role: 'user' | 'assistant';
    toolTurn: CaptureToolTurn | undefined;
  })[];
  /** ABSENT when the exchange produced no readable completion (a failure). */
  completion: CapturedText | undefined;
  /** #605 — the model's reasoning summary, on a `captureReasoning` node. */
  reasoning: CapturedText | undefined;
  /** 1-based, as `NodeToolCall.attempt`: a retry captures again. */
  attempt: number;
  instanceId: string | undefined;
}

/**
 * One start-event→terminal-event span of a node's life, as the LOG recorded it.
 *
 * `startedAs`/`endedAs` are the node status the fold had already assigned when
 * the span opened and closed — read off the row rather than passed in, so they
 * cannot become a second opinion about what an event means. They are the log's
 * word for THAT span, which is not always the engine's current word for the
 * NODE: `reconcileNodeActivity` overwrites `NodeActivity.status` with the
 * engine's and deliberately does not touch these, because the engine has no
 * per-span opinion to overwrite them with. A reader showing both must say which
 * is which.
 *
 * `endedAs`/`endedAtMs` are `undefined` together, and mean the span is still
 * open — the terminal has not been appended. That is the absence of a
 * measurement, never a zero: this fold has no clock, so an open span states its
 * start and claims no length at all. The live counter a still-running row shows
 * is #890's `NodeDuration`, which owns a clock and reads this start.
 */
export interface AttemptSpan {
  startedAtMs: number;
  endedAtMs: number | undefined;
  startedAs: NodeRunStatus;
  endedAs: NodeRunStatus | undefined;
  /**
   * Which parallel-foreach ITEM opened the span (`w@1`), or `undefined` for the
   * canvas node itself. Carried per span rather than in a map beside the fold so
   * the record and the instance it belongs to cannot be separated.
   */
  instanceId: string | undefined;
}

/**
 * One `activity.toolCalled` fact, flattened for rendering.
 *
 * The args/result HASHES are deliberately not carried: they are fingerprints for
 * drift correlation, not content, and a sha256 on screen is not worth a column.
 * The CHAR counts are, because size is the one thing about an opaque payload a
 * reader can act on.
 */
export interface NodeToolCall {
  /**
   * The 0-based provider-EXCHANGE index that requested the call. NOT unique on
   * its own — it restarts at 0 on every attempt, and sibling foreach instances
   * run their own exchanges concurrently — which is why `attempt` and
   * `instanceId` sit beside it.
   */
  round: number;
  /** The executed tool name. `''` for a structurally nameless (malformed) call. */
  toolName: string;
  /**
   * The provider's call id, ABSENT where the provider issues none (Ollama).
   * NOT rendered as a column — it is a provider-side correlation handle, not
   * something an operator reads — but it is the one field that distinguishes two
   * otherwise-identical calls in the same round, so it is folded and used to key
   * the rendered rows.
   */
  callId: string | undefined;
  /** Whether the result fed back to the model was an ERROR tool_result. */
  isError: boolean;
  argsChars: number;
  resultChars: number;
  /**
   * Which ATTEMPT of the node made this call (1-based, the node's `attempts` at
   * the time it was appended). A retry re-runs the tool loop from round 0, so
   * without this the list carries duplicate rounds with nothing distinguishing
   * them.
   */
  attempt: number;
  /** The foreach ITEM key (`w@1`) this call came from, `undefined` otherwise. */
  instanceId: string | undefined;
}

/** The cost of a node nothing billed under: zero exchanges, complete, $0. */
export function emptyNodeCost(): NodeCost {
  return nodeCostFromTotals(emptyMeteredTotals());
}

/** The row shape the fold BUILDS. The three #866 fields are projected once at
 * the end (from accumulators kept beside the map) rather than mutated in place,
 * so no caller can be handed a live accumulator. */
type FoldingNode = Omit<NodeActivity, 'cost' | 'costSpansInstances' | 'toolCalls' | 'captures'>;

/**
 * Fold the node-bearing events into per-node activity, in first-seen order
 * (insertion order of the map = dispatch order, stable for rendering). A node
 * is first seen on its dispatch (or a `call.returned` for a call node whose
 * dispatch is not itself an event, or — since #918 — the run-level
 * `run.reseeded` that copies a rerun's frontier, which is the only event here
 * that seeds SEVERAL rows at once and lands them before any dispatch).
 */
export function deriveNodeActivity(events: RunEvent[]): NodeActivity[] {
  const byNode = new Map<string, FoldingNode>();
  /* #866 — the observability accumulators, kept BESIDE the row map rather than
     on the rows. They are only ever written for a node the fold has already
     seen start (see the `activity.*` cases), so they cannot conjure a row. */
  const costByNode = new Map<string, MeteredTotals>();
  const instanceSpannedCost = new Set<string>();
  const toolCallsByNode = new Map<string, NodeToolCall[]>();
  const capturesByNode = new Map<string, NodeCapture[]>();
  /* #890 / #1340 — each dispatch's recorded input, parameters and address, by
     RAW id (`w@2`), so a row showing a settled foreach item's result can show
     THAT item's dispatch (see the projection at the end). */
  const dispatchByRaw = new Map<
    string,
    {
      input: DispatchInput | undefined;
      params: DispatchInput | undefined;
      expressions: DispatchInput | undefined;
      datasetSnapshots: DispatchInput | undefined;
      datasetAddresses: NodeActivity['datasetAddresses'];
    }
  >();
  /* Dispatches per RAW node id — `w@1` counted apart from `w@2`, unlike the
     row's own `attempts`, which folds every item's dispatch onto one number.
     A tool call belongs to ONE item's attempt, and saying `w@2`'s first exchange
     happened on "attempt 2" (because a sibling had already dispatched) is a
     fact about the row, not about the call. Only dispatched activities emit
     `activity.toolCalled`, so for any node reaching that case this counter and
     `attempts` agree exactly where there are no instances. */
  const dispatchesByRawNode = new Map<string, number>();
  /** #1600 C8d — raw node ids whose next dispatch is a Wait until re-check. */
  const rechecking = new Set<string>();
  /**
   * #1746 — raw node ids parked on a Wait until re-check alarm: the phase before
   * `rechecking` (alarm armed, not yet due). Never pruned on a reset, which is
   * safe because a cancel only fails a row still showing `wait_pending`.
   */
  const recheckParked = new Set<string>();
  // #1600 OR41 C11c — a Web *Wait for callback*'s request outputs, by node, held
  // from `node.awaitingCallback` until the callback settles it (the reducer's
  // `NodeRunState.callback`). Its park continues the request's attempt and span.
  const heldCallbacks = new Map<string, Record<string, unknown>>();
  /**
   * #1746 — whether a `run.cancelRequested` has been folded. The reducer's
   * `onCancelRequested` fails every held retry and every parked re-check with no
   * node event of its own, and from then on fails a not-ready check instead of
   * parking it and schedules no retry. This fold mirrors those four rules, or a
   * cancelled run keeps such a row parked forever. A plain `wait` timer is not
   * touched: the reducer leaves it parked too (it is not in flight).
   */
  let cancelled = false;
  // #566 slice 2 / #4 A4b — a PARALLEL foreach's body events carry per-item
  // INSTANCE keys (`w@1`); fold them onto the CANVAS node's row (`w`) so item
  // instances light up the one node the author drew — last-write-wins, the same
  // collapse the sequential foreach's rounds already have. CAVEAT: a literal
  // node id shaped like `x@2` is folded onto `x` too — accepted; save-time now
  // refuses such ids for parallel docs, and a doc-free event view cannot tell
  // the two apart. Since #483 that collapse also covers the PARKED statuses, and
  // reads worse there: a parallel foreach over a `wait` shows `success` the
  // moment the FIRST instance's timer fires, while its siblings are still parked.
  // Same last-write-wins rule as before, just newly visible.
  //
  // NO STALENESS GUARD, unlike every reducer fold this mirrors (which check node
  // status + `attemptId` and no-op on redelivery). That is safe only because the
  // durable-alarm handlers gate the APPEND — `retry-alarm.ts`, `wait-alarm.ts`,
  // `external-wait-alarm.ts` all check the node is still parked at that attempt
  // before writing, and the webhook route has its own row-status guard — so a
  // stale `timer.due`/`externalWait.expired`/`node.retryDue` never reaches the
  // log at all. That is an EXTERNAL guarantee this file depends on: if an append
  // guard were ever relaxed, a late `externalWait.expired` would flip a green row
  // red here while the reducer treats it as a no-op, and the two views would
  // disagree with nothing failing. #911 adds a second consequence and a quieter
  // one: since `externalWait.completed` now RECORDS its payload, a redelivered
  // completion for a superseded attempt would present that attempt's body as the
  // current result — a wrong answer where the same log previously produced no
  // answer. Verified unreachable today at all three layers (the service
  // re-projects inside the tx and refuses unless the node is parked at exactly
  // that attempt, `markExternalWaitCompleted` is a `WHERE status='pending'` CAS,
  // and `useRunStream` dedupes by `seq`).
  const ensure = (rawNodeId: string): FoldingNode => {
    const nodeId = docNodeIdOf(rawNodeId);
    let n = byNode.get(nodeId);
    if (!n) {
      n = {
        nodeId,
        status: 'dispatched',
        warningCount: 0,
        attempts: 0,
        outputs: 0,
        lastOutputName: undefined,
        lastOutput: undefined,
        error: undefined,
        failureKind: undefined,
        failureCode: undefined,
        datasetAddresses: undefined,
        input: undefined,
        params: undefined,
        expressions: undefined,
        datasetSnapshots: undefined,
        evaluation: undefined,
        errorDetail: undefined,
        waiting: undefined,
        callParams: undefined,
        inputInstanceId: undefined,
        outputValues: undefined,
        copiedFromRunId: undefined,
        copiedChildRunId: undefined,
        inactive: undefined,
        variableWrite: undefined,
        instanceId: undefined,
        startedAtMs: undefined,
        endedAtMs: undefined,
        spans: [],
        childRunIds: [],
      };
      byNode.set(nodeId, n);
    }
    return n;
  };

  /**
   * Drop the node's last TERMINAL result, because the node has re-opened. One
   * helper rather than six assignments at each of the three re-open sites: the
   * message, its class, the outputs, the run they were copied from and the
   * instance they came from are one fact, and splitting them is how a stale kind
   * outlives the message it classifies.
   *
   * `copiedFromRunId` is cleared here for that one-fact reason and NOT because
   * a copied node can currently re-open — it cannot. `reseedFrontier`
   * conservatively excludes every top-level node in a back-edge loop body, and a
   * copied node carries no `currentAttemptId` for `resume` to pick up, so no
   * producer today re-dispatches one. The field moves with the result so that a
   * later producer which does cannot leave a copy claim standing over a result
   * this run actually computed.
   *
   * `childRunIds` is deliberately NOT in this set, which is the one exception
   * worth naming since everything else about a re-opened node's last result goes.
   * A spawned child is not a result the node can retract: it ran under its own
   * run id and spent real money there, and a re-opened call node (a back-edge
   * loop round) spawns an ADDITIONAL child rather than replacing the last one.
   * Dropping it would make the cost caveat understate an exclusion it had already
   * measured — the failure #932 is about, reintroduced one layer down.
   *
   * Called at the three RE-OPEN sites (dispatch, the retry re-open, the park)
   * and at the head of EVERY terminal branch. The terminal calls are what keep a
   * parallel foreach honest: its item instances are not serialised, so
   * `succeeded w@1` then `failed w@2` folds two instances onto one row and would
   * otherwise leave a green row carrying w@2's failure — with `instanceId`
   * confidently attributing the pair to one of them. Deliberately NOT called on
   * `node.retryScheduled` — the hold keeps its reason on screen (see that case).
   */
  const clearResult = (n: FoldingNode): void => {
    n.error = undefined;
    n.failureKind = undefined;
    n.failureCode = undefined;
    n.outputValues = undefined;
    n.copiedFromRunId = undefined;
    n.copiedChildRunId = undefined;
    n.inactive = undefined;
    n.variableWrite = undefined;
    n.instanceId = undefined;
    // #1567 — each describes one result, as `error` does.
    n.evaluation = undefined;
    n.errorDetail = undefined;
  };

  /** The raw id, when this event came from a foreach ITEM INSTANCE of the node. */
  const instanceOf = (rawNodeId: string): string | undefined =>
    docNodeIdOf(rawNodeId) === rawNodeId ? undefined : rawNodeId;

  /**
   * #1600 OR41 C11c — a Web *Wait for callback* settled by its callback, by the
   * rule the reducer uses (`webCallbackOutcome`): the request outputs plus
   * `callback`, or the failure the callback reported (its message rides the event).
   */
  const settleWebCallback = (
    n: FoldingNode,
    rawNodeId: string,
    request: Record<string, unknown>,
    callback: unknown,
    reportedError: string | undefined,
  ): void => {
    clearResult(n);
    const outcome = webCallbackOutcome(request, callback, reportedError);
    n.status = outcome.status;
    if (outcome.status === 'failure') n.error = outcome.error;
    else n.outputValues = outcome.outputs;
    n.instanceId = instanceOf(rawNodeId);
  };

  /**
   * A TERMINAL event for a node we never saw start. That happens for the
   * activities the engine evaluates itself and never dispatches — `fail` and
   * `filter`, whose only event is the `node.failed`/`node.succeeded` the driver
   * appends for them, and a `call_pipeline` node, whose only event is
   * `call.returned`. Their one event IS their one attempt. A dispatched (or
   * evaluated, or parked) node already has attempts ≥ 1 by the time it
   * terminates, so this can never double-count.
   */
  const countIfUnstarted = (n: FoldingNode): void => {
    if (n.attempts === 0) n.attempts = 1;
  };

  /**
   * #867 — whether the node's LAST `spans` entry is the one the two scalars
   * currently describe, i.e. "a span is being tracked".
   *
   * #1007 replaced the `Map<nodeId, instanceId>` this used to be. The instance
   * now rides on the span record itself, so the map had nothing left to hold but
   * its own presence, and presence is what a Set says. Membership is exactly the
   * old `spanInstance.has(nodeId)` and moves at exactly the same three moments;
   * the old `.get()` is `trackedSpan(n)?.instanceId`. Bookkeeping for the fold,
   * not a fact about the node.
   */
  const tracked = new Set<string>();

  /**
   * The span the scalars describe, or `undefined` when none is tracked.
   *
   * TWO invariants make this exact, and both are worth stating because
   * `closeSpan`'s instance comparison would otherwise be ambiguous — a node with
   * no tracked span and a tracked span whose `instanceId` is `undefined` (the
   * canvas node's own, which is the COMMON case) would both answer `undefined`.
   *
   *  1. `n.startedAtMs !== undefined` iff `tracked.has(n.nodeId)`. `openSpan`
   *     sets both, `dropSpan` clears both, `closeSpan` changes neither — and
   *     `closeSpan` returns early on `startedAtMs === undefined`, so by the time
   *     it compares an instance the node IS tracked and this cannot be
   *     `undefined`. That is what keeps the comparison a question about
   *     INSTANCES rather than about existence.
   *  2. The tracked span is the LAST element of `n.spans`. Only `openSpan`
   *     pushes (and adds to the Set in the same breath) and only `dropSpan`
   *     pops (from the tail, clearing the Set); `closeSpan` mutates fields in
   *     place. `n.spans` is per-node, so no other node's fold can disturb it.
   */
  const trackedSpan = (n: FoldingNode): AttemptSpan | undefined =>
    tracked.has(n.nodeId) ? n.spans[n.spans.length - 1] : undefined;

  /**
   * Open the latest attempt's span, discarding the previous attempt's end. The
   * reset is the point: a re-dispatched node that kept its old `endedAtMs`
   * would render the PREVIOUS attempt's duration beside a row that is running
   * again.
   *
   * #1007 — and the ORPHAN rule keeps `spans` honest across the same event. A
   * tracked span that is still OPEN when a second one opens was never closed and
   * never will be: that is the parallel `foreach` collapse (`dispatched w@1`
   * then `dispatched w@2` onto one row), where the scalars simply overwrite the
   * first start. Popping it says the same thing the overwrite says — nothing was
   * measured. A tracked span that is CLOSED is a completed measurement and stays.
   */
  const openSpan = (n: FoldingNode, rawNodeId: string, at: number): void => {
    const orphan = trackedSpan(n);
    if (orphan !== undefined && orphan.endedAtMs === undefined) n.spans.pop();
    n.startedAtMs = at;
    n.endedAtMs = undefined;
    n.spans.push({
      startedAtMs: at,
      endedAtMs: undefined,
      startedAs: n.status,
      endedAs: undefined,
      instanceId: instanceOf(rawNodeId),
    });
    tracked.add(n.nodeId);
  };

  /**
   * Forget the span entirely — no start, no end, and no claim about either.
   *
   * The Set delete keeps the invariant "a member exists iff a span is tracked"
   * true. Nothing reads a stale entry today (`openSpan` is the only writer of
   * `startedAtMs` and always rewrites it), so it is belt-and-braces rather than
   * load-bearing — stated so a later reader does not mistake it for a fix.
   *
   * #1007 — `spans` parts company with the scalars HERE, and only here. The
   * scalars must forget an already-CLOSED span too (`node.retryDue` drops one, so
   * that the row shows no duration beside a node that is running again), but the
   * timeline must not: a closed span is a measurement that really happened, and
   * discarding it would delete attempt n every time attempt n+1 was scheduled —
   * erasing precisely the retry history U12a exists to draw. So an OPEN span is
   * popped (nothing was measured) and a CLOSED one is retired into the array.
   */
  const dropSpan = (n: FoldingNode): void => {
    const span = trackedSpan(n);
    if (span !== undefined && span.endedAtMs === undefined) n.spans.pop();
    n.startedAtMs = undefined;
    n.endedAtMs = undefined;
    tracked.delete(n.nodeId);
  };

  /**
   * Close the span — unless the terminal came from a DIFFERENT instance than
   * the one that opened it, in which case there is no honest span to state and
   * the whole pair is dropped.
   *
   * A parallel foreach's items are not serialised, so `dispatched w@1` then
   * `succeeded w@2` folds onto one `w` row. Subtracting across that pair yields
   * a number that is neither item's runtime — a fabricated measurement, which
   * is strictly worse than the em-dash dropping it leaves. The same collapse is
   * why every terminal branch sets `instanceId`; this is that rule applied to
   * the one field where a mismatched pair invents data rather than misattributes
   * it.
   *
   * A terminal with no open span (a `fail`/`filter` node's only event) is a
   * no-op: it leaves the row with no start, which IS "no span".
   */
  const closeSpan = (n: FoldingNode, rawNodeId: string, at: number): void => {
    if (n.startedAtMs === undefined) return;
    if (trackedSpan(n)?.instanceId !== instanceOf(rawNodeId)) {
      dropSpan(n);
      return;
    }
    n.endedAtMs = at;
    const span = trackedSpan(n);
    if (span !== undefined) {
      span.endedAtMs = at;
      span.endedAs = n.status;
    }
  };

  for (const row of events) {
    const e = parseEngineEvent(row);
    if (e === null) continue;
    switch (e.type) {
      case 'node.dispatched': {
        // #1600 C8d — a Wait until re-check continues its first check's attempt
        // and span, as the Monitor's activity run does: no new attempt.
        const recheck = rechecking.delete(e.nodeId);
        heldCallbacks.delete(e.nodeId); // #1600 C11c — a new attempt holds nothing
        if (!recheck) {
          dispatchesByRawNode.set(e.nodeId, (dispatchesByRawNode.get(e.nodeId) ?? 0) + 1);
        }
        const n = ensure(e.nodeId);
        n.status = 'dispatched';
        if (!recheck) n.attempts += 1;
        clearResult(n);
        n.lastOutput = undefined;
        /* #1162 — assigned UNCONDITIONALLY, absence included. A dataset-bound
           activity resolves its address per dispatch, so reading the previous
           attempt's value through a dispatch that recorded none would keep a
           stale target on screen. Not part of `clearResult`: that runs at the
           head of every TERMINAL branch too, which would blank the address of
           precisely the settled copies whose destination anyone reads. */
        n.datasetAddresses = e.datasetAddresses;
        // #890 — unconditionally too, for the same reason.
        n.input = e.input;
        n.params = e.params;
        n.expressions = e.expressions;
        n.datasetSnapshots = e.datasetSnapshots;
        n.inputInstanceId = instanceOf(e.nodeId);
        dispatchByRaw.set(e.nodeId, {
          input: e.input,
          params: e.params,
          expressions: e.expressions,
          datasetSnapshots: e.datasetSnapshots,
          datasetAddresses: e.datasetAddresses,
        });
        if (!recheck) openSpan(n, e.nodeId, row.ts);
        break;
      }
      case 'node.output': {
        const n = ensure(e.nodeId);
        n.outputs += 1;
        n.lastOutputName = e.name;
        n.lastOutput = { name: e.name, value: e.value };
        break;
      }
      case 'node.succeeded': {
        const n = ensure(e.nodeId);
        clearResult(n);
        n.status = 'success';
        n.outputValues = e.outputs;
        n.evaluation = e.evaluation;
        n.instanceId = instanceOf(e.nodeId);
        closeSpan(n, e.nodeId, row.ts);
        countIfUnstarted(n); // a `filter`'s only event
        break;
      }
      case 'node.inactive': {
        // #1600 C0c — a switched-off node's placeholder: its *Mark as* outcome,
        // and nothing ran, so no attempt is counted and no span is opened.
        const n = ensure(e.nodeId);
        clearResult(n);
        n.status = e.markAs;
        n.inactive = true;
        n.instanceId = instanceOf(e.nodeId);
        break;
      }
      case 'node.failed': {
        const n = ensure(e.nodeId);
        clearResult(n);
        n.status = 'failure';
        n.error = e.error;
        /* `kind` carries `.default('permanent')` in `EngineEventSchema` — a
           PARSE boundary for failures stored before #1 F0 minted the field, and
           safe there because `permanent` never retries. It is NOT a fact the
           producer stated, so reading `e.kind` straight would print a
           machine-readable class onto an event that never had one. Presence is
           read off the RAW payload for that reason alone; the VALUE still comes
           from the parsed event, so this is not a second parser. */
        const statedKind = (row.payload as { kind?: unknown } | null)?.kind !== undefined;
        n.failureKind = statedKind ? e.kind : undefined;
        n.failureCode = e.code;
        n.evaluation = e.evaluation;
        n.errorDetail = e.detail;
        n.instanceId = instanceOf(e.nodeId);
        closeSpan(n, e.nodeId, row.ts);
        countIfUnstarted(n); // a `fail` control node's only event
        break;
      }
      case 'node.retryRequested':
      case 'node.retryDue': {
        // Both re-OPEN the node, and the `node.dispatched` that follows is what
        // bumps `attempts` — so neither counts an attempt of its own, or every
        // retry would be counted twice. (`retryRequested` is the boot
        // reconciler's crash-recovery decision, `retryDue` is F2b/F2c's policy
        // retry firing; they differ in the engine, not in what the monitor shows.)
        if (cancelled) {
          // #1746 — under a cancel neither re-opens anything. A `retryDue` finds
          // no hold left (the cancel failed it), and the reducer fails the
          // in-flight node a `retryRequested` names instead of re-dispatching it
          // (CX1 D7).
          const n = ensure(e.nodeId);
          if (e.type === 'node.retryRequested' && n.status === 'dispatched') {
            n.status = 'failure';
            closeSpan(n, e.nodeId, row.ts);
          }
          break;
        }
        const n = ensure(e.nodeId);
        n.status = 'dispatched';
        clearResult(n);
        /* And the span goes with the result, for the same reason. These events
           re-open the node WITHOUT starting an attempt (the `node.dispatched`
           that follows does that), so between the two the row would otherwise
           show the PREVIOUS attempt's completed span beside a `dispatched`
           status — "200ms" over a node that is running again, from an attempt
           before last. That window is a real live-tail frame, and it freezes
           permanently if the process dies after the boot reconciler's
           `node.retryRequested` and before the re-dispatch. */
        dropSpan(n);
        /* #1162 — and the resolved address goes with it, for the SAME argument
           one line up. These events re-open the node without resolving
           anything; the dataset row behind the ref is mutable, so leaving the
           last attempt's target standing would name a destination over a node
           that is being sent somewhere else. The re-dispatch sets it again.
           #1340 — only when the row is showing THIS item's dispatch. A parallel
           foreach's row shows the latest item's (`inputInstanceId`), and one
           item re-opening does not retract a sibling's dispatch that still
           stands; for a plain node both sides are `undefined`, so it clears. */
        if (n.inputInstanceId === instanceOf(e.nodeId)) {
          n.datasetAddresses = undefined;
          // #890 — and the input: the re-dispatch records its own.
          n.input = undefined;
          n.params = undefined;
          n.expressions = undefined;
          n.datasetSnapshots = undefined;
          n.inputInstanceId = undefined;
        }
        dispatchByRaw.delete(e.nodeId);
        /* #1299 — and the last progress tick, for the same argument again: the
           status is `dispatched` from here, so the table would show the failed
           attempt's "rows in flight" as live progress of a node that has not
           started its next attempt — and would keep showing it if the process
           dies before the re-dispatch. */
        n.lastOutput = undefined;
        break;
      }
      case 'node.retryScheduled': {
        // F2b/F2c (#483) — the node is HELD for its retry interval. `node.failed`
        // just painted it red; this says the run is still healthy and the node is
        // coming back. `error` is deliberately KEPT: it is the reason for the
        // hold, and the detail column is the only place it appears. It is cleared
        // by the `node.retryDue`/`node.dispatched` that re-open the node.
        // U24: the failure CLASS is kept for the same reason and cleared by the
        // same events — `clearResult` moves the whole result as one fact, so the
        // kind can never outlive the message it classifies.
        // #1746 — cancel mode schedules no retry, so an arm appended after the
        // cancel leaves the failure standing, as the reducer does.
        if (!cancelled) ensure(e.nodeId).status = 'retry_pending';
        break;
      }
      // #1600 OR41 C8d — a Get metadata Wait until that does not hold yet waits
      // on a re-check timer (the same park as a `wait`), and its span stays open
      // until a check finally settles it.
      case 'node.notReady':
      case 'node.recheckScheduled': {
        const n = ensure(e.nodeId);
        if (cancelled) {
          // #1746 — `onNotReady`/`onRecheckScheduled` fail the check under a
          // cancel. A row the cancel already settled stays as it is.
          if (n.status === 'dispatched') {
            n.status = 'failure';
            closeSpan(n, e.nodeId, row.ts);
          }
          break;
        }
        n.status = 'wait_pending';
        recheckParked.add(e.nodeId);
        // #1746 — the reason is the check's; the times arrive with the alarm.
        n.waiting =
          e.type === 'node.notReady'
            ? { reason: e.reason, nextCheckAt: undefined, giveUpAt: undefined }
            : n.waiting === undefined
              ? undefined
              : { ...n.waiting, nextCheckAt: e.nextCheckAt, giveUpAt: e.giveUpAt };
        break;
      }
      case 'node.recheckDue':
        // #1746 — the cancel already failed the park this alarm answers.
        if (cancelled) break;
        ensure(e.nodeId).status = 'dispatched';
        ensure(e.nodeId).waiting = undefined;
        rechecking.add(e.nodeId);
        recheckParked.delete(e.nodeId);
        break;
      // #4 A5/A6 + A13 — the node PARKED on an alarm (a `wait`'s timer) or on an
      // inbound callback (a `webhook`). These are the START of a control node's
      // life, not a transition within it: such nodes are engine-evaluated and
      // never dispatched, so this is also the event that counts their attempt.
      //
      // TWO cases rather than one, since U25. They shared a branch while the
      // monitor had a single `waiting` word for both, and folding them together
      // was the last place the distinction was lost: the log names which alarm a
      // node is parked on, the engine keeps them apart (`wait_pending` vs
      // `external_wait_pending`), and only this reader collapsed them.
      case 'timer.waitScheduled': {
        const n = ensure(e.nodeId);
        n.status = 'wait_pending';
        n.attempts += 1;
        clearResult(n);
        openSpan(n, e.nodeId, row.ts);
        break;
      }
      case 'node.awaitingCallback': {
        // #1600 OR41 C11c — the request succeeded; the node now waits for its
        // callback. It stays open; `externalWait.created` parks it.
        const n = ensure(e.nodeId);
        if (cancelled) {
          // `onAwaitingCallback` fails it under a cancel, as for a re-check.
          if (n.status === 'dispatched') {
            n.status = 'failure';
            closeSpan(n, e.nodeId, row.ts);
          }
          break;
        }
        heldCallbacks.set(e.nodeId, e.outputs);
        break;
      }
      case 'externalWait.created': {
        const n = ensure(e.nodeId);
        const held = heldCallbacks.get(e.nodeId);
        if (held !== undefined) {
          // #1600 OR41 C11c — a Web's park: the same attempt and span as its
          // request, so no new attempt and no new span.
          if (cancelled) {
            heldCallbacks.delete(e.nodeId);
            n.status = 'failure';
            closeSpan(n, e.nodeId, row.ts);
          } else if (e.arrived !== undefined) {
            // The callback came before the park: settled now.
            heldCallbacks.delete(e.nodeId);
            settleWebCallback(n, e.nodeId, held, e.arrived.callback, e.arrived.reportedError);
            closeSpan(n, e.nodeId, row.ts);
          } else {
            n.status = 'external_wait_pending';
          }
          break;
        }
        n.status = 'external_wait_pending';
        n.attempts += 1;
        clearResult(n);
        openSpan(n, e.nodeId, row.ts);
        if (e.arrived !== undefined) {
          // #1600 OR41 C11c-2 — a Web with no Request URL (never dispatched, so
          // no held request) whose callback came in a crash window before the
          // park: settled on the arm. Only a Web's park carries `arrived`. Under
          // a cancel the reducer ends the wait instead (`onExternalWaitCreated`
          // holds it from preparation), as for a held request above.
          if (cancelled) n.status = 'failure';
          else
            settleWebCallback(
              n,
              e.nodeId,
              WEB_NO_REQUEST_OUTPUTS,
              e.arrived.callback,
              e.arrived.reportedError,
            );
          closeSpan(n, e.nodeId, row.ts);
        }
        break;
      }
      // SPLIT rather than sharing one two-label case, following the same
      // precedent as `timer.waitScheduled`/`externalWait.created` above: the two
      // events resolve their parks identically but record DIFFERENT results, and
      // `e.outputs` does not typecheck on the `timer.due` member of the union
      // anyway. Sharing the label would put a discriminating ternary inside an
      // arm whose whole point is that the discriminant already chose.
      case 'timer.due': {
        // The park resolved successfully. This IS the node's success event —
        // there is no following `node.succeeded` for a parked node (reduce.ts
        // `onWaitDue` flips it to `success` directly).
        const n = ensure(e.nodeId);
        clearResult(n);
        n.status = 'success';
        // #911 — `{}`, not left blank: a `wait` declares no outputs (`registry.ts`
        // gives it `outputs: []`), and that is a result rather than the absence of
        // one. Must follow `clearResult`, which blanks the field.
        n.outputValues = {};
        n.instanceId = instanceOf(e.nodeId);
        closeSpan(n, e.nodeId, row.ts);
        break;
      }
      case 'externalWait.completed': {
        // The callback arrived, and THIS is the node's success event (reduce.ts
        // `onExternalWaitCompleted` flips it to `success` directly).
        const n = ensure(e.nodeId);
        // #1600 OR41 C11c-2 — a Web with no Request URL has no held request, and
        // only a Web's callback carries `reportedError`: settle it the same way.
        // On a success this fold cannot tell it from a webhook (it has no doc),
        // so it shows `e.outputs`, the callback, without the null request
        // outputs the reducer stores beside it.
        const held =
          heldCallbacks.get(e.nodeId) ??
          (e.reportedError !== undefined ? WEB_NO_REQUEST_OUTPUTS : undefined);
        if (held !== undefined) {
          // #1600 OR41 C11c — a Web's callback: its request outputs plus
          // `callback`, or the failure the callback reported.
          heldCallbacks.delete(e.nodeId);
          settleWebCallback(n, e.nodeId, held, e.outputs?.callback ?? null, e.reportedError);
          closeSpan(n, e.nodeId, row.ts);
          break;
        }
        clearResult(n);
        n.status = 'success';
        // #911 — and so this is the ONLY place a webhook's declared outputs can be
        // recorded from; before, the arm cleared the field and never re-set it, so
        // the operator's typed callback body appeared on no surface at all. `??
        // {}` because the field is `.optional()` for back-compat and
        // `onExternalWaitCompleted` folds a pre-A16 event without it to `{}` —
        // agreeing with the reducer beats inventing a third answer for one event.
        // Must follow `clearResult`, which blanks the field.
        n.outputValues = e.outputs ?? {};
        n.instanceId = instanceOf(e.nodeId);
        closeSpan(n, e.nodeId, row.ts);
        break;
      }
      case 'externalWait.expired': {
        heldCallbacks.delete(e.nodeId); // #1600 C11c — a Web's wait expires too
        // #4 A13 — the expiry alarm beat the callback, which the reducer treats as
        // a PERMANENT failure. The event carries no message (there is no provider
        // to quote), so state the reason rather than leave a red row with a blank
        // detail column.
        const n = ensure(e.nodeId);
        clearResult(n);
        n.status = 'failure';
        n.error = 'external wait expired before a callback arrived';
        n.instanceId = instanceOf(e.nodeId);
        closeSpan(n, e.nodeId, row.ts);
        break;
      }
      case 'condition.evaluated':
      case 'switch.evaluated': {
        // An `if`/`switch` is engine-evaluated and never dispatched, and THIS is
        // its terminal-success event (reduce.ts `onControlBranchEvaluated`). Until
        // it was folded, control nodes never appeared in this table at all — the
        // author drew them, the run executed them, and the monitor showed nothing.
        const n = ensure(e.nodeId);
        clearResult(n);
        n.status = 'success';
        n.attempts += 1;
        // #911 — same defect as the parked arms above, same reason: a control
        // node is a SUCCESS whose result was never recorded here, so its panel
        // omitted the Outputs section entirely rather than saying it declared
        // none. `{}` is exact — `registry.ts` declares `outputs: []` for both
        // `if` and `switch`, so there is never anything else to show, and the
        // branch taken is already reported by the graph and the event log.
        n.outputValues = {};
        n.evaluation = e.evaluation;
        n.instanceId = instanceOf(e.nodeId);
        break;
      }
      case 'variable.set':
      case 'variable.append': {
        // #844 V5 — a `set_variable`/`append_variable` is engine-evaluated like
        // an `if`, and THIS is its terminal-success event (reduce.ts
        // `onVariableWritten`): the write and the success are one event. Its
        // catalog entry declares `outputs: []`, so `{}` is exact; the value it
        // wrote is shown by the run page's Variables section and, per node, by
        // `variableWrite` (V7).
        const n = ensure(e.nodeId);
        clearResult(n);
        n.status = 'success';
        n.attempts += 1;
        n.outputValues = {};
        n.variableWrite = {
          op: e.type === 'variable.set' ? 'set' : 'append',
          name: e.name,
          value: e.value,
        };
        n.evaluation = e.evaluation;
        n.instanceId = instanceOf(e.nodeId);
        break;
      }
      case 'call.started': {
        // #796 / #735 — the child is in flight. Before this event a call node's
        // ONLY event was `call.returned`, so `ensure` first created its row at
        // RETURN: for the entire time a child ran, the node the operator was
        // waiting on had no row on this page at all. `waiting` is the status the
        // reducer already holds for it (`NodeRunStatus.waiting` = "child run in
        // flight"), so the live view and the fold now agree.
        const n = ensure(e.callNodeId);
        n.status = 'waiting';
        n.instanceId = instanceOf(e.callNodeId);
        // #1567 — what the child was started with; absent on an older log.
        n.callParams = e.params;
        countIfUnstarted(n);
        /* #932 — the ONE arm that may record a child. See `childRunIds`: this
           event is appended only after the child's row exists, while
           `call.returned` carries the same field for a REFUSED spawn that
           created no run. The guard is defensive, not a producer we know of. */
        if (!n.childRunIds.includes(e.childRunId)) n.childRunIds.push(e.childRunId);
        // Deliberately NOT `openSpan`. A restart re-emits `startChild` for a
        // still-`waiting` call node, so this event can legitimately appear more
        // than once for one child, and a second `openSpan` would draw a second
        // bar for one attempt. Giving a call node a real timeline span is
        // #796's own follow-up, not a free two-liner.
        break;
      }
      case 'call.returned': {
        const n = ensure(e.callNodeId);
        clearResult(n);
        n.status = e.childOutcome === 'success' ? 'success' : 'failure';
        // A call node's declared outputs arrive on THIS event rather than a
        // `node.succeeded` — it is the only terminal event a call node gets — so
        // without this the Outputs section stayed empty on the one activity that
        // can carry a whole child run's result. Folded on BOTH outcomes, not
        // gated on success: `call.returned`'s own schema records that a
        // `failure` child may still carry projected `outputs` (the findings
        // loop), and gating would silently drop exactly that documented case.
        n.outputValues = e.outputs;
        /* #796 — a REFUSED spawn says why; a child that ran and failed carries
           none (its own run page does). `clearResult` above already dropped an
           earlier attempt's reason, so a reason-less retry cannot inherit it. */
        if (e.reason !== undefined) n.error = e.reason;
        n.instanceId = instanceOf(e.callNodeId);
        /* Still a no-op: #796 landed `call.started` but deliberately does NOT
           open a span there (a restart can re-announce one child, which would
           draw a second bar for one attempt), so there is nothing here to
           close. Left wired for the day a call node gets a real span.
           `closeSpan` is documented as a no-op without an open span. */
        closeSpan(n, e.callNodeId, row.ts);
        countIfUnstarted(n); // a call node's only event
        break;
      }
      case 'call.detached': {
        /* #796 item 2 — a `wait: false` call node is DONE once its child is
           started: `success` with nothing returned, which is what the reducer
           folds. `{}` rather than leaving the section absent, on #911's
           reasoning for control nodes — "returned nothing" is exact. The
           child's id stays in `childRunIds` (recorded by `call.started`), so
           the drill still reaches a child that is very likely still running. */
        const n = ensure(e.callNodeId);
        clearResult(n);
        n.status = 'success';
        n.outputValues = {};
        n.instanceId = instanceOf(e.callNodeId);
        countIfUnstarted(n);
        break;
      }
      case 'run.reseeded': {
        /* #918 / RS1 — the ONE run-level event that carries per-node results,
           and the only arm here that seeds several rows from a single event.
           A rerun-from-failed does not re-run its successful prefix: this
           manifest marks each frontier node terminal-`success` carrying R1's
           stored outputs, and `reduce.ts` `onReseeded` writes exactly the same
           pair into `state.outputs`. Ignoring it left a copied node reading
           "success · 0 attempts" with NO Outputs section, while
           `${nodes.x.output.y}` resolved for it perfectly well downstream —
           #911's defect in the case where the engine most definitely holds the
           result.

           NO IMPOSSIBLE-LOG GUARD, and the file's general "no staleness guard"
           note above does NOT cover this one — that note rests on an APPEND-time
           guarantee held by the three alarm handlers and the webhook route, and
           this event is in none of them. Its guarantee is a different one:
           `reseed.ts` is the sole producer and appends the pair into a
           brand-new run's empty log inside a single transaction, so the
           reducer's own `progressed` refusal is unreachable from any real log.
           A half-mirror of that refusal here would be a second, drifting
           authority on it. The residual, stated rather than hidden: on a FORGED
           log this fold would let a copy overwrite a genuinely executed result,
           and — being doc-free and state-free — it cannot skip an unknown
           frontier id the way the reducer's diagnostic does.

           `copiedContainers` is deliberately NOT folded: this is a per-NODE
           table and it has no container rows at all, for the reason the inert
           group below states (container events carry no `nodeId`, and surfacing
           container state needs a version doc this page does not fetch). A
           copied container's own children are not on the frontier either —
           RS3 copies a completed container as one unit. */
        for (const nodeId of e.frontier) {
          const n = ensure(nodeId);
          clearResult(n);
          n.status = 'success';
          /* `?? {}` mirrors the reducer's own fallback for a frontier node the
             manifest gave no outputs. `{}` and `undefined` are different claims
             here (see `outputValues`) and a copied node always HAS a recorded
             result — it is on the event. */
          n.outputValues = e.copiedOutputs[nodeId] ?? {};
          n.copiedFromRunId = e.sourceRunId;
          /* RS4 — see `copiedChildRunId`. */
          n.copiedChildRunId = e.childLinks?.find((l) => l.callNodeId === nodeId)?.sourceChildRunId;
          /* #1669 — a copy the source run recorded through Mark as reads
             `inactive · succeeded` here too. Absent on older logs. */
          n.inactive = e.copiedInactive?.includes(nodeId) === true ? true : undefined;
          /* #844 V7 — a copied writer's write. The LAST one for this node, since
             the list is in the source run's log order and a writer re-run by a
             loop round wrote once per round. Absent on old logs (no writes). */
          const write = e.copiedVariableWrites?.findLast((w) => w.nodeId === nodeId);
          n.variableWrite =
            write === undefined
              ? undefined
              : { op: write.op, name: write.name, value: write.value };
          /* Dead for every frontier RS2 can produce (its contract is top-level
             ids only) and kept for symmetry with every other terminal branch —
             a doc may legitimately carry a literal `x@2` id, which `ensure`
             folds onto `x` here as it does everywhere else. */
          n.instanceId = instanceOf(nodeId);
          /* NO span, and NO `countIfUnstarted`. Both would be fabrications: the
             node did not run in THIS run, so there is no duration to state and
             no attempt to count. `attempts: 0` is the engine's own answer for a
             copied node, not a placeholder standing in for one — which is why
             the panel has to SAY the node was copied, or that zero reads as a
             bug sitting under a green badge. */
        }
        break;
      }

      // ── Deliberately NOT node activity ────────────────────────────────────
      // Listed as explicit empty cases rather than swept into a `default:`, and
      // that is the actual fix for #483's defect CLASS. #483 was not "two events
      // were missed"; it was that a `default:` silently absorbed NINE node-bearing
      // events and the monitor lied with every unit test green. Prose cannot stop
      // that recurring — the `never` assertion below can: every one of the union's
      // members is now named, so adding a 29th `EngineEvent` narrows `e` to
      // something other than `never` in the final branch and fails TYPECHECK until
      // its author decides which side it falls on. Same guard `engine/reduce.ts`
      // documents for `NodeRunStatus`, in the form a non-returning switch needs.

      // Why each is ignored, kept HERE rather than beside its `case` so the
      // labels stay adjacent — eslint's `no-fallthrough` counts a case carrying
      // only a comment as non-empty (the same constraint `engine/reduce.ts`
      // records):
      //   - `run.*` — RUN-level, no node row. `run.started`/`run.resumed`/
      //     `run.waiting` and the terminal pair are folded by
      //     `deriveRunLifecycle` below. `run.triggerContext` is folded by
      //     NOTHING today — it is provenance that only the raw event feed
      //     renders. `run.reseeded` was in that group until #918 and has its own
      //     arm above, because it is the only one carrying per-NODE results;
      //     `run.cancelRequested` has one just below (#1746), because it
      //     settles holds.
      //   - `container.*` — CONTAINER-level: they carry a `containerId` and NO
      //     `nodeId`, so in a per-node table there is no row for them to land in.
      //     Surfacing container state needs the version doc this page does not
      //     fetch (a P6c follow-up).
      //   - `activity.*` — node-bearing but pure OBSERVABILITY: they say nothing
      //     about whether the node is RUNNING, so none of them may set a status
      //     or create a row. `node.output` is folded above (it feeds the
      //     `outputs` count and the `lastOutputName` progress hint), and since
      //     #866 `activity.metered`/`activity.toolCalled` are folded too — into
      //     the cost/tool accumulators only, and ONLY onto a row that already
      //     exists — as, since #605, is `activity.captured`'s text.
      //     `agentTelemetry` remains wholly inert. `warned` increments only an
      //     existing row's advisory count; it never decides status or makes a row.
      // #1746 — the one run-level event that settles node rows (`cancelled`).
      case 'run.cancelRequested': {
        // A repeat cancel finds nothing left to settle.
        cancelled = true;
        for (const n of byNode.values()) {
          // A held retry's attempt already ended at its `node.failed`.
          if (n.status === 'retry_pending') n.status = 'failure';
        }
        // Parallel instances share their canvas row, so settle each row once and
        // end its span through the instance that span belongs to. A row a later
        // instance has moved off `wait_pending` keeps that instance's status:
        // the same last-write-wins collapse as everywhere else in this fold.
        const parkedRows = new Map<FoldingNode, string[]>();
        for (const raw of recheckParked) {
          const n = ensure(raw);
          parkedRows.set(n, [...(parkedRows.get(n) ?? []), raw]);
        }
        recheckParked.clear();
        for (const [n, raws] of parkedRows) {
          if (n.status !== 'wait_pending') continue;
          n.status = 'failure';
          const spanned = trackedSpan(n)?.instanceId;
          closeSpan(n, raws.find((raw) => instanceOf(raw) === spanned) ?? raws[0]!, row.ts);
        }
        break;
      }
      case 'run.started':
      case 'run.finished':
      case 'run.resumed':
      case 'run.interrupted':
      case 'run.waiting':
      case 'run.triggerContext':
      case 'container.timeoutScheduled':
      case 'container.timedOut':
      case 'activity.agentTelemetry':
        break;

      case 'activity.warned': {
        const target = byNode.get(docNodeIdOf(e.nodeId));
        if (target !== undefined) target.warningCount += 1;
        break;
      }

      /* #866 — SPEND. Attributed to an EXISTING row only: `node.dispatched`
         precedes every activity event the executor emits and the stream replays
         the log uncapped, so an unrowed metered event is unreachable in practice
         — but the rule the inert group states ("observability never creates a
         row") is the one worth keeping, because the alternative invents a node
         with a manufactured status. */
      case 'activity.metered': {
        const target = byNode.get(docNodeIdOf(e.nodeId));
        if (target === undefined) break;
        let totals = costByNode.get(target.nodeId);
        if (totals === undefined) {
          totals = emptyMeteredTotals();
          costByNode.set(target.nodeId, totals);
        }
        accumulateMetered(totals, e);
        if (instanceOf(e.nodeId) !== undefined) instanceSpannedCost.add(target.nodeId);
        break;
      }

      /* #605 L9b — the captured prompt/completion TEXT. Like the tool calls: onto
         an EXISTING row only, and a capture with no text at all (metadata mode)
         adds nothing. */
      case 'activity.captured': {
        const target = byNode.get(docNodeIdOf(e.nodeId));
        if (target === undefined) break;
        const system = capturedText(e.request.system);
        const completion = capturedText(e.completion);
        const reasoning = capturedText(e.reasoning);
        const messages = e.request.messages.flatMap((m) => {
          const t = capturedText(m);
          return t === undefined ? [] : [{ role: m.role, toolTurn: m.toolTurn, ...t }];
        });
        if (
          system === undefined &&
          completion === undefined &&
          reasoning === undefined &&
          messages.length === 0
        ) {
          break;
        }
        const list = capturesByNode.get(target.nodeId) ?? [];
        list.push({
          model: e.model,
          system,
          messages,
          completion,
          reasoning,
          attempt: dispatchesByRawNode.get(e.nodeId) ?? target.attempts,
          instanceId: instanceOf(e.nodeId),
        });
        capturesByNode.set(target.nodeId, list);
        break;
      }

      case 'activity.toolCalled': {
        const target = byNode.get(docNodeIdOf(e.nodeId));
        if (target === undefined) break;
        const list = toolCallsByNode.get(target.nodeId) ?? [];
        list.push({
          round: e.round,
          toolName: e.toolName,
          callId: e.callId,
          isError: e.isError,
          argsChars: e.argsChars,
          resultChars: e.resultChars,
          /* THIS ITEM's attempt at append time, not the row's. `node.dispatched`
             has already bumped it, so a first attempt reads 1. The fallback is
             unreachable through the executor (a tool call follows a dispatch of
             the same raw id) and exists so a malformed log degrades to the row's
             count rather than to a manufactured 0. */
          attempt: dispatchesByRawNode.get(e.nodeId) ?? target.attempts,
          instanceId: instanceOf(e.nodeId),
        });
        toolCallsByNode.set(target.nodeId, list);
        break;
      }
      default: {
        // Unreachable while every member above is named — which is exactly the
        // property being enforced. A new event type makes this assignment fail to
        // compile; it is not a runtime branch.
        const exhaustive: never = e;
        void exhaustive;
        break;
      }
    }
  }

  /* Project the #866 accumulators onto the rows ONCE, at the end. Walking the
     nodes (a handful) rather than the events (unbounded), so this is not the
     fourth log fold #849 is about. Each row gets its OWN empty cost rather than
     a shared constant — a shared object would hand every uncosted node the same
     mutable `providers`/`models` arrays. */
  return [...byNode.values()].map((n) => {
    const totals = costByNode.get(n.nodeId);
    return {
      ...n,
      cost: totals === undefined ? emptyNodeCost() : nodeCostFromTotals(totals),
      costSpansInstances: instanceSpannedCost.has(n.nodeId),
      toolCalls: toolCallsByNode.get(n.nodeId) ?? [],
      captures: capturesByNode.get(n.nodeId) ?? [],
      /* #890 / #1340 — when the row shows a settled foreach ITEM's result, its
         input, parameters and address are that item's, not whichever item
         dispatched last: parallel items settle out of order, so `failed w@1`
         can land after `dispatched w@2`, and the panel would otherwise pair
         w@1's failure with w@2's dispatch. With no item result on show, the
         latest dispatch stands. */
      ...(n.instanceId !== undefined
        ? {
            input: dispatchByRaw.get(n.instanceId)?.input,
            params: dispatchByRaw.get(n.instanceId)?.params,
            expressions: dispatchByRaw.get(n.instanceId)?.expressions,
            datasetSnapshots: dispatchByRaw.get(n.instanceId)?.datasetSnapshots,
            datasetAddresses: dispatchByRaw.get(n.instanceId)?.datasetAddresses,
            inputInstanceId: n.instanceId,
          }
        : {}),
    };
  });
}

/** #605 L9b — a captured field's text, or `undefined` when none was stored. */
function capturedText(
  field: { chars: number; text?: string; truncated?: true } | undefined,
): CapturedText | undefined {
  if (field?.text === undefined) return undefined;
  return { text: field.text, chars: field.chars, truncated: field.truncated === true };
}

/**
 * U25 — let the ENGINE settle the status of every node it has an opinion about,
 * and add the rows only it can know exist.
 *
 * `deriveNodeActivity` above folds a bare event log; `projectRun` folds the same
 * log through the reducer WITH the doc. Both were rendered on one page, in two
 * vocabularies, and nothing reconciled them — so the graph could paint a node
 * grey-`skipped` while the table two elements below simply had no row for it,
 * which reads as "never reached". This is the join.
 *
 * The split of authority is deliberate and narrow:
 *
 *  - **STATUS comes from the engine** wherever the engine has one. It is the
 *    same reducer the driver runs, and it sees routing, containers and the doc.
 *  - **Every other column stays the FOLD's.** `attempts`, the streamed-output
 *    count, the failure message/kind/code, the declared outputs and the
 *    instance attribution are things the log records and the projection either
 *    discards or never had. Overwriting them from `NodeRunState` would trade a
 *    rich row for a poorer one to buy a consistency nothing was violating.
 *
 * PARALLEL-FOREACH BODY NODES ARE THE CASE THAT MAKES THIS SUBTLE, and getting
 * it wrong makes the table worse rather than better. `seedState` deliberately
 * does NOT seed them (`reduce.ts` skips `parallelChildIds`); their state lives
 * only under transient per-item instance keys (`w@1`), which are DELETED as
 * each item completes. So for such a node `state.nodes['w']` is absent whether
 * it has never run, is running, or has long finished — while the fold, which
 * collapses `w@1`/`w@2` onto `w`, lit that row up correctly. Two rules follow,
 * and both are load-bearing:
 *
 *  1. The engine wins only where `state.nodes[nodeId]` EXISTS. Absent means
 *     "the projection has no opinion", never "pending" — treating it as pending
 *     would blank exactly the rows a parallel foreach is driving.
 *  2. Seeded rows come from bare keys of `state.nodes` only. An instance key is
 *     skipped rather than collapsed: `w@1` and `w@2` would collapse onto one
 *     row with no defensible rule for which item's status wins, and the fold
 *     has already made that row from the same events under its own stated
 *     last-write-wins.
 *
 * The caller is responsible for only calling this once the projection is
 * trustworthy — see `useRunProjection`, which withholds it until the replay is
 * complete. A projection of a partly-replayed log holds nodes the run has in
 * fact moved past, and letting THAT win over the fold would reintroduce the
 * same lie from the other direction.
 */
export function reconcileNodeActivity(rows: NodeActivity[], state: RunState): NodeActivity[] {
  const reconciled = rows.map((row) => {
    const engine = state.nodes[row.nodeId];
    if (engine === undefined) return row;
    /* #867 — an OPEN span cannot survive the engine calling the node terminal.
       The reducer can settle a node with no node event at all: `container.timedOut`
       flips a live child to `skipped` via `abandonLiveChildren`, so the fold is
       left holding a start whose close will never be appended. Keeping it would
       render "skipped" beside a span the UI describes as still in flight. The
       engine is the authority on the status, so it is the authority on whether
       an attempt is still running. */
    const open = row.startedAtMs !== undefined && row.endedAtMs === undefined;
    const settled = TERMINAL_NODE.has(engine.status);
    /* #1007 — and the same judgement has to reach `spans`, or the timeline would
       keep drawing the bar the scalars just retracted. Only a TRAILING OPEN entry
       is dropped: it is the same span the scalars describe, and the same
       reasoning applies to it (no close will ever arrive, so it measured
       nothing). Closed entries are completed measurements the engine's verdict on
       the node's CURRENT state says nothing about, and a node settled `skipped`
       after an attempt genuinely succeeded still ran that attempt.

       The `last` test below is redundant while the fold's invariants hold (an
       `open` row is tracked, and a tracked span is the array's last entry and is
       itself open), and is kept for its POLARITY: if that invariant were ever
       broken, this no-ops and retains a span, where trusting `open` alone would
       delete a completed measurement. Retaining too much is recoverable; a
       measurement dropped here is gone from the timeline with nothing to say so. */
    const last = row.spans[row.spans.length - 1];
    const spans =
      open && settled && last !== undefined && last.endedAtMs === undefined
        ? row.spans.slice(0, -1)
        : row.spans;
    /* #844 V7 — a write is shown only where the engine holds the node
       `success`, i.e. where it APPLIED one. The fold records every `variable.*`
       event, but the reducer drops a stale one (a write for a node a loop
       timeout abandoned folds as a no-op and the node settles `skipped`), and a
       loop round re-opens a writer with no event at all. Keeping the fold's
       write there would show a value the run's Variables section does not.

       Not reached for a PARALLEL foreach's body writer (only legal under
       `allowNondeterministicVars`): the engine holds no bare-id entry for it,
       so the early return above keeps the fold's row whole, write included.
       Its row already folds several items' writes onto one (last one wins),
       and the Variables section, read from the engine, stays the authority. */
    const variableWrite = engine.status === 'success' ? row.variableWrite : undefined;
    return open && settled
      ? { ...row, status: engine.status, startedAtMs: undefined, spans, variableWrite }
      : { ...row, status: engine.status, variableWrite };
  });

  const seen = new Set(reconciled.map((row) => row.nodeId));
  for (const [nodeId, engine] of Object.entries(state.nodes)) {
    if (seen.has(nodeId)) continue;
    if (parseInstanceKey(nodeId) !== null) continue;
    reconciled.push({
      ...blankNodeActivity(nodeId, engine.status),
      /* ZERO, and deliberately NOT `engine.attempts` — except for the one
         status where the engine is right and the zero would be the lie.

         The general rule first. The reducer mints an attempt id as a node
         becomes READY and bumps the counter then, so a node that has not run
         yet reports `attempts: 1` — measured, not assumed (the test pins it).
         This column means "how many times the node has been STARTED", so
         copying that across would print "1 attempt" beside `ready` and restate,
         in the attempts column, exactly the kind of falsehood this
         reconciliation exists to remove.

         The exception is `waiting`, and it is the one status whose absence from
         the fold does NOT imply "nothing started it". A `call_pipeline` node is
         parked by a `startChild` COMMAND with no event appended until
         `call.returned` (see the `NodeActivity` docblock above, and
         `reduce.ts`'s `waiting` park, which sets `attempts: attempts + 1`), so
         the node reaches this branch precisely BECAUSE the engine started it
         and told no one. Zero there would render "waiting (child run) · 0
         attempts" over a child run that is genuinely on its first attempt.
         ROUTINE since #796 landed real child execution — the claim this comment
         used to make, that the executor answers `startChild` with an immediate
         `call.returned{failure}`, was true only of the P3a stub and is now
         false. It is also the state a live tail passes through, and it FREEZES
         there if the server dies between the command and the append. */
      attempts: engine.status === 'waiting' ? engine.attempts : 0,
    });
  }
  return reconciled;
}

/**
 * #1484 OR35 M2 — a node with NO event: zero attempts and nothing recorded. The
 * engine-only rows `reconcileNodeActivity` adds start from it, and so does the
 * run drawer's record of a skip, which no event logs either.
 */
export function blankNodeActivity(nodeId: string, status: NodeRunStatus): NodeActivity {
  return {
    nodeId,
    status,
    warningCount: 0,
    attempts: 0,
    outputs: 0,
    lastOutputName: undefined,
    lastOutput: undefined,
    error: undefined,
    failureKind: undefined,
    failureCode: undefined,
    /* #1162 — NO event named this node, so no
       dispatch resolved a dataset and there is no address. The same refusal
       the fields below make: an absent fact is rendered absent, never
       manufactured. */
    datasetAddresses: undefined,
    input: undefined,
    params: undefined,
    expressions: undefined,
    datasetSnapshots: undefined,
    evaluation: undefined,
    errorDetail: undefined,
    waiting: undefined,
    callParams: undefined,
    inputInstanceId: undefined,
    outputValues: undefined,
    /* NO event named this node, and a copied frontier node is named by
       `run.reseeded`, so a blank record is by construction never a copied one,
       and claiming a source run here would be inventing provenance. Since #918
       a rerun's copied nodes arrive from the fold instead, which is what fixed
       them showing no Outputs. */
    copiedFromRunId: undefined,
    copiedChildRunId: undefined,
    inactive: undefined,
    variableWrite: undefined,
    instanceId: undefined,
    /* No event, so no stamp — the row exists BECAUSE the fold never saw one.
       Same rule as the fields above: an absent fact is rendered as absent,
       never manufactured (#867). */
    startedAtMs: undefined,
    endedAtMs: undefined,
    spans: [],
    /* #932 — empty for the same reason, and it is a REFUSAL rather than an
       omission. No event named the node, so no
       `call.started` announced a child; the id could technically be re-derived
       (`deterministicChildRunId` is pure), and must not be. Naming a child run
       the log never announced would assert a run exists — the same invented
       provenance the `copiedFromRunId` refusal above declines to make. */
    childRunIds: [],
    /* #866 — likewise. NO event named this node, so
       nothing billed under it and no tool ran: an empty cost and an empty list
       are the MEASURED answer here, not a placeholder standing in for one. */
    cost: emptyNodeCost(),
    costSpansInstances: false,
    toolCalls: [],
    captures: [],
  };
}

/**
 * #870 — the events that RESUME a parked run, DERIVED from the engine's own
 * `UNPARK_EVENTS` rather than hand-copied from it, so the two cannot drift and a
 * fifth engine unpark event is honoured here the day it lands.
 *
 * `run.resumed` is subtracted because this fold handles it unconditionally
 * above, preserving the deliberate resume-after-terminal live-VIEW rule pinned
 * in this module's tests. (If the engine ever drops it from the set, the
 * subtraction is a harmless no-op.)
 *
 * THE SET IS SHARED; THE PRECISION IS NOT, and the gap is stated because it is
 * real. In the reducer each of these reaches `unparkIfWaiting` only after its
 * handler's node-level guard — the parked node must still be at the attempt the
 * event names. A redelivered or superseded alarm (at-least-once delivery, a
 * back-edge reset, a child abandoned by a container timeout) no-ops there and
 * the run stays parked. This fold has no node state and cannot make that check,
 * so it un-parks on any of them. Measured: for
 * `run.waiting → timer.due{previousAttemptId: <stale>}` the reducer stays
 * `waiting` and this fold says `running`.
 *
 * That is the right trade for what this fold IS — the answer when no version doc
 * resolves, where the alternative (never un-parking without a `run.resumed`) is
 * wrong on every ordinary timer resume rather than on a rare redelivery. Where
 * a doc DOES resolve, `RunDetailPage` prefers the projection for exactly this
 * question; see its comment.
 */
const UNPARK_EVENTS = new Set<EngineEvent['type']>(
  [...ENGINE_UNPARK_EVENTS].filter((type) => type !== 'run.resumed'),
);

/** The run's lifecycle status and, when it is parked, WHY. */
export interface RunLifecycle {
  status: RunLifecycleStatus;
  /**
   * Non-null only while `status === 'waiting'`. The reducer nulls it on every
   * edge out of `waiting` (`unparkIfWaiting`) and this fold mirrors that, so a
   * stale reason cannot survive an unpark and be rendered over a running run.
   */
  waitingReason: WaitingReason | null;
  /**
   * CX4 (#1320) — whether a `run.cancelRequested` has been folded. The page
   * shows "Cancelling…" while this is true and the run is not yet terminal (the
   * cancel spec's D2: in-flight work drains before the run finishes). Never
   * cleared, like the reducer's `RunState.cancelRequested`: once the terminal
   * lands it is simply no longer read.
   */
  cancelRequested: boolean;
}

/**
 * The run's lifecycle status AS THE LOG SEES IT, or `null` if no lifecycle event
 * has landed yet (the caller then shows the run row's REST status). Later events
 * win, so a `run.finished` after `run.started` yields the terminal outcome.
 *
 * NOT checked here, unlike in the reducer: `e.runId`. The reducer guards it
 * (a foreign run's `run.waiting` cannot park this run); this fold is only ever
 * handed `useRunStream(runId)`'s rows, which are one run's by construction. It
 * is named rather than silently omitted, because "mirrors the reducer's S3
 * rules" would otherwise cover a rule that is not in fact mirrored.
 *
 * #870 — this is now the run detail page's FALLBACK, not its primary answer.
 * Where the version doc resolves, the page reads the run's status and park
 * reason off the ENGINE's projection instead, which is U25's settled split of
 * authority applied one level up: the reducer sees the whole run, this fold sees
 * only the run-level events. The fold is kept, and improved rather than
 * simplified, because it is what still renders for a run whose version no longer
 * resolves and while the stream is mid-replay — exactly the cases a broken run
 * most needs reading. See `RunDetailPage`.
 *
 * The terminal events map through `terminalStatusOf` — the engine's SSOT (#443),
 * shared with the reducer and the boot reconciler, so this page and `runs.status`
 * can never disagree about what a `run.finished` MEANS.
 *
 * Deliberately NOT the same rule as the server's `terminalFactFromLog`, which
 * takes the last TERMINAL event: this is a live VIEW, so a `run.resumed` tailing
 * in must show the run as running again. `terminalFactFromLog` answers a
 * different question — "what terminal fact does this log durably record" — where a
 * resume must never erase the terminal under it. Same mapping, different rule, by
 * intent.
 */
export function deriveRunLifecycle(events: RunEvent[]): RunLifecycle | null {
  let status: RunLifecycleStatus | null = null;
  let waitingReason: WaitingReason | null = null;
  let cancelRequested = false;
  for (const row of events) {
    const e = parseEngineEvent(row);
    if (e === null) continue;
    // Before the status arms: a cancel also un-parks (it is in UNPARK_EVENTS),
    // and that arm below must still run for it.
    if (e.type === 'run.cancelRequested') cancelRequested = true;
    const terminal = terminalStatusOf(e);
    if (terminal !== null) {
      status = terminal;
      waitingReason = null;
    } else if (e.type === 'run.started' || e.type === 'run.resumed') {
      // A resume/(re)start tailing in shows the run running again — and CLEARS a
      // prior `waiting` (the live-view reverse edge, mirroring the reducer's
      // waiting→running un-park, wired in #619 as `unparkIfWaiting`).
      status = 'running';
      waitingReason = null;
    } else if (e.type === 'run.waiting') {
      // #5 S3 — the run parked on an external event. Live VIEW: show it `waiting`
      // (not the stale `running`) until an unpark returns it.
      //
      // #870 — GUARDED ON `running`, mirroring the reducer's own S3 status guard
      // instead of taking the last `run.waiting` in the log. Three of the
      // reducer's pinned behaviours fall out of that one condition, and
      // last-wins would have broken the middle one: a `run.waiting` before
      // `run.started` is ignored; a SECOND `run.waiting` on an already-parked
      // run is ignored, so the FIRST reason stands; and a post-terminal one is
      // ignored.
      //
      // A second park cannot in fact occur today — the PRODUCER is itself
      // status-guarded (`parkRun` fires only on a `running` run), so no log
      // carries one. The guard is kept anyway, and is not defensive clutter:
      // it is what makes first-wins EXPLICIT, so a future producer cannot
      // silently flip a rendered reason from one confident noun to another.
      if (status === 'running') {
        status = 'waiting';
        waitingReason = e.reason;
      }
    } else if (UNPARK_EVENTS.has(e.type)) {
      // #870 — the REST of the reducer's unpark set. Without these the fold
      // stayed `waiting` forever on the common path: `run.resumed` is appended
      // only by boot-reconcile and lease-reclaim, so a run parked on a timer and
      // resumed by `timer.due` kept a stale `waiting` here while the row and the
      // reducer had both moved on. That was survivable while the word was bare;
      // with a reason attached it becomes a confident lie — "waiting (timer)"
      // over a running run — and the runs LIST, reading the row, would say
      // `running` for that same run. Precisely the cross-surface drift #870
      // exists to close.
      //
      // Conditional on `waiting`, exactly as `unparkIfWaiting` is: these are
      // node-level facts that no-op on a run which is not parked, and must never
      // resurrect a terminal one.
      if (status === 'waiting') {
        status = 'running';
        waitingReason = null;
      }
    }
  }
  return status === null ? null : { status, waitingReason, cancelRequested };
}

/* #870 — the RUN's status and, when it is parked, WHY.
   U25's split of authority one level up, but the line falls in a DIFFERENT
   place here, and the two halves are each measured rather than assumed.

   THE PARK GOES TO THE ENGINE. The reducer un-parks only after the parked
   NODE's own guard passes — the node must still be at the attempt the event
   names — so a redelivered or superseded alarm no-ops and the run stays
   parked. The doc-free fold has no node state and cannot make that check, so
   it un-parks on any `timer.due`/`externalWait.*`. Measured, for
   `run.waiting → timer.due{stale attempt}`: reducer `waiting/waiting_timer`,
   fold `running`. The row stays `waiting` too, so preferring the fold would
   put this header at odds with the runs list — the exact drift #870 closes.

   THE TERMINAL STAYS WITH THE FOLD, and NOT for the reason a first pass here
   claimed. The reducer does fold `run.finished` into `RunState.status`
   (measured: a valid `…node.succeeded → run.finished{success}` log projects
   `success`) — an earlier note said otherwise, generalising from a log the
   reducer had REJECTED as impossible. What is true is narrower and is exactly
   the case that matters: the top-level fold guard admits only unpark events on
   a non-`running` run, so a terminal arriving on a PARKED run is not folded at
   all. Measured, `run.waiting → run.finished{failure}`: projection `waiting`,
   while `terminalFactFromLog` and the row both say `failure`. This fold reads
   terminals through `terminalStatusOf` — the same SSOT the server reads — so
   it agrees with the row where the projection would not.

   Hence: a terminal wins outright; otherwise the projection settles parked vs
   running when it is ready; otherwise the fold; otherwise the REST row. The
   one direction not handled is projection-`running` over fold-`waiting`, which
   cannot arise: the fold un-parks on a superset of the events the reducer
   does, never a subset. */
export function runLifecycleView(
  lifecycle: RunLifecycle | null,
  overlay: Overlay,
): RunLifecycle | null {
  if (lifecycle !== null && TERMINAL_RUN_STATUS.has(lifecycle.status)) return lifecycle;
  if (overlay.ready && overlay.state.status === 'waiting') {
    return {
      status: 'waiting',
      waitingReason: overlay.state.waitingReason,
      cancelRequested: lifecycle?.cancelRequested ?? false,
    };
  }
  return lifecycle;
}

/**
 * #890 — whether a view of this run would still hear a node settle: the stream
 * live with its replay complete (`live` is set only after `replay_complete`, so
 * a truncated log never counts), and the run not yet terminal by the ROW set,
 * because a status can fall back to the REST row's `queued`/`skipped`. The run
 * page and the editor's run overlay (#1395) both read it.
 */
export function streamStillLive(phase: StreamPhase, status: RunStatus): boolean {
  return phase === 'live' && !TERMINAL_RUN_ROW_STATUS.has(status);
}
