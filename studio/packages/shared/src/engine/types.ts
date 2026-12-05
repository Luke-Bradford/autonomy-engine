import { z } from 'zod';
import {
  InactiveMarkAsSchema,
  InlineDatasetsSchema,
  MAX_RETRY_INTERVAL_SECONDS,
} from '../schemas/pipeline.js';
import { TriggerContextSchema } from '../schemas/trigger-context.js';
import { DatasetAddressSchema } from '../datamove/address.js';
import type {
  Param,
  Output,
  Node,
  Edge,
  EdgeOn,
  OperationalEdge,
  BranchEdge,
  Container,
  CallConfig,
  PipelineVersion,
} from '../schemas/pipeline.js';

// Re-export the P1 schema types so engine consumers have one import surface for
// the language's inputs. These are NOT redefined here — they are the single
// source of truth in `../schemas/pipeline.ts`.
export type {
  Param,
  Output,
  Node,
  Edge,
  EdgeOn,
  OperationalEdge,
  BranchEdge,
  Container,
  CallConfig,
  PipelineVersion,
};

/**
 * The read-only context a `${...}` expression resolves against. PURE input:
 * everything the language can see lives here, nothing is fetched.
 *
 * - `params`   — resolved run params by name. SECRET-typed params are STRIPPED
 *                before a context is built (see `resolveRunParams`), so a
 *                secret value can never enter substitution or an error message.
 * - `nodeOutputs` — a node's declared outputs, populated ONLY once that node has
 *                reached a terminal `node.succeeded` (partial outputs never feed
 *                substitution). Keyed by nodeId, then by output name.
 * - `nodeStatuses` — every node's CURRENT status, backing `${nodes.<id>.status}`
 *                (#6 E3 T6). Deliberately the whole `NodeRunStatus`, not just the
 *                terminal subset: the map reports what the run knows, and
 *                REFUSING a non-terminal read is the resolver's judgement, not a
 *                gap in the data. Equally deliberately a status-only projection
 *                rather than `RunState.nodes` itself — `attempts` /
 *                `currentAttemptId` are engine bookkeeping and must not become
 *                readable by the expression language.
 * - `run`      — a CLOSED field set describing the current run's identity (see
 *                `RUN_FIELDS`). `${run.<field>}` may read only these names.
 * - `trigger`  — the run's fire-time TRIGGER context (#5 S12), backing
 *                `${trigger.<field>}` over a CLOSED field set (see
 *                `TRIGGER_FIELDS`): `triggerId`, `scheduledTime` (the scheduled
 *                occurrence for a `schedule` fire; `null` otherwise), and `body`
 *                (the webhook/event/run-now payload; `json`, deep-addressable).
 *                Its values are the durable `run.triggerContext` seed FACT folded
 *                into `RunState.triggerContext` — never a fresh read — so every
 *                field is stable across the whole run and identical on replay.
 *                `windowStart`/`windowEnd` (#5 S11b, `TRIGGER_WINDOW_FIELDS`)
 *                also flatten here via `triggerRoot` but are always `null` in a
 *                REDUCER context: the seed event does not carry them (they are
 *                launcher-context/run-ROW facts, the `windowEpoch` discipline),
 *                and save-time context-scoping keeps them out of node configs —
 *                they are read only by a tumbling trigger's param bindings,
 *                resolved in the launcher at fire time.
 * - `variables` — the run's pipeline variables (#844 V2), backing
 *                `${vars.<name>}`: `RunState.variables`, seeded from the bound
 *                version's declared defaults. Folded state, so a read is
 *                replay-stable without being recorded.
 * - `globals`   — the workspace global parameters the run read (#844 GL3),
 *                backing `${global.<name>}`: `RunState.globals`, the snapshot
 *                logged on `run.started`, so a read is replay-stable.
 */
export interface SubstitutionContext {
  params: Record<string, unknown>;
  nodeOutputs: Record<string, Record<string, unknown>>;
  nodeStatuses: Record<string, NodeRunStatus>;
  run: Record<string, unknown>;
  trigger: Record<string, unknown>;
  variables: Record<string, unknown>;
  globals: Record<string, unknown>;
  /**
   * #450 E5b — what `utcNow()` returns: the node's first-dispatch stamp. ABSENT
   * everywhere but a connector-dispatched node's config (control, trigger and
   * call expressions), where `utcNow()` is refused; `null` for a log that
   * carries no stamp, where it fails rather than guess.
   */
  utcNow?: string | null;
}

/**
 * Raised by `substitute` for any malformed or unresolvable `${...}` at run time
 * (unknown ref, unterminated brace, unknown/arity-bad function, type-invalid
 * function result). Messages are client-safe: they never echo a resolved value,
 * so a secret that somehow reached a context could never leak through an error.
 */
export class SubstituteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SubstituteError';
  }
}

/**
 * Raised by `resolveRunParams` when a run's params cannot be resolved:
 * a required param left unset, an override for an undeclared param, or a value
 * that does not match / cannot coerce to its declared type. Client-safe: never
 * echoes a param's value (a misconfigured caller may have pasted a real
 * credential where a secret's label belongs).
 */
export class ParamResolveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ParamResolveError';
  }
}

// ===========================================================================
// P2b — the event-sourced run engine's state, events, and commands (Zod SSOT).
//
// The reducer (`engine/reduce.ts`) is PURE: `reduce(state, event) → { state,
// commands, diagnostics }`. `run_events` (P1a) is the append-only source of
// truth; `RunState` is a projection = fold `reduce` over the log. A COMMAND
// never mutates state — the DRIVER performs it and appends the resulting EVENT,
// and only folding that event changes state (so a crash between "command
// emitted" and "event appended" simply re-emits the command on replay).
// ===========================================================================

/**
 * A single node's execution state within a run.
 * - `pending`    — not yet ready (incoming edges unsatisfied).
 * - `ready`      — the reducer decided to dispatch it (a `dispatchNode` command
 *                  was emitted and its `currentAttemptId` minted) and is awaiting
 *                  the driver's `node.dispatched` event.
 * - `dispatched` — the driver accepted the dispatch (`node.dispatched` folded).
 * - `success` / `failure` — terminal, from `node.succeeded` / `node.failed`.
 * - `skipped`    — an incoming edge became impossible under the join rule.
 * - `waiting`    — a `call_pipeline` node that emitted `startChild` and is
 *                  awaiting its `call.returned` event (P2c), or its
 *                  `call.detached` for a `wait: false` node (#796 item 2).
 * - `retry_pending` — F2b/D4's **HOLD**: a `transient` failure the node's policy
 *                  still has budget for. NON-terminal, which is the whole design
 *                  (see below), and resolved only by a `node.retryDue`.
 * - `wait_pending` — #4 A5/A6's durable **PARK**: a `wait` control node paused on
 *                  S1's alarm. NON-terminal, resolved only by a `timer.due`. It
 *                  is entered by `timer.waitScheduled` — which the driver appends
 *                  AFTER arming the alarm — so a `wait_pending` node ALWAYS has a
 *                  live alarm row (unlike `retry_pending`, entered by `node.failed`
 *                  BEFORE the arm, which is why retry needs a boot re-arm and wait
 *                  does not). #1600 C8d — also a Get metadata *Wait until* parked
 *                  between checks (the node carries `recheck`): entered by
 *                  `node.recheckScheduled`, also appended after its arm, and
 *                  resolved by `node.recheckDue` (a new check), never `timer.due`.
 * - `external_wait_pending` — #4 A13's durable **external PARK**: a `webhook`
 *                  control node paused awaiting an inbound HTTP callback. NON-
 *                  terminal, resolved by `externalWait.completed` (→ `success`) or
 *                  `externalWait.expired` (→ `failure`). Entered by
 *                  `externalWait.created` — appended by the driver AFTER arming the
 *                  expiry alarm + correlation row — so it too ALWAYS has a live
 *                  alarm (the same arm-before-append discipline as `wait_pending`).
 *                  The twin of `wait_pending` with a DIFFERENT resume source (an
 *                  inbound callback, not a timer).
 *
 * `retry_pending`/`wait_pending`/`external_wait_pending` are deliberately ABSENT from
 * `TerminalNodeStatusSchema`, and that single fact is what implements the HOLD/PARK
 * — no new predicate anywhere:
 * `TERMINAL_NODE` excludes it, so `endpointOutcome` returns `null`, every
 * readiness/outcome path treats the node as live, `allTopLevelTerminal` is false
 * (so the run cannot finish while a node is held), a container's
 * `children.every(TERMINAL_NODE)` gate waits for it, and `${nodes.<id>.status}`
 * refuses to read it. See the joint F1b/F2b spec §A.1/§B.1.
 *
 * `attempts` is a monotonic counter minted-from, not random: every dispatch
 * takes `attemptId = \`${nodeId}#${attempts}\`` then increments. A result event
 * whose `attemptId` is not the node's `currentAttemptId` is stale and ignored.
 */
export const NodeRunStatusSchema = z.enum([
  'pending',
  'ready',
  'dispatched',
  'success',
  'failure',
  'skipped',
  'waiting',
  'retry_pending',
  'wait_pending',
  'external_wait_pending',
]);
export type NodeRunStatus = z.infer<typeof NodeRunStatusSchema>;

/**
 * The TERMINAL subset of `NodeRunStatus` — a node that will never change again.
 * This is one vocabulary serving three consumers, so it lives here rather than
 * in either of them: the reducer's edge/readiness model (`endpointOutcome`), a
 * container's exit gate, and the `${nodes.<id>.status}` expression handle
 * (#6 E3 T6), whose language-level vocabulary is EXACTLY this set.
 *
 * Declared in `types.ts` specifically so `params.ts` can read it: `reduce.ts`
 * already imports `params.ts` (`effectiveEdges`, `backEdgeResetBody`, …), so
 * owning it there and importing it back would be a cycle.
 */
export const TerminalNodeStatusSchema = z.enum(['success', 'failure', 'skipped']);
export type TerminalNodeStatus = z.infer<typeof TerminalNodeStatusSchema>;
// #1600 C0c — an inactive node's `onInactiveMarkAs` IS its terminal status, so the
// two vocabularies must stay equal: a drift in either direction fails to compile.
// Type-only, so it adds nothing to the runtime surface.
type SameUnion<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type MustHold<T extends true> = T;
export type InactiveMarkAsIsTerminal = MustHold<
  SameUnion<z.infer<typeof InactiveMarkAsSchema>, TerminalNodeStatus>
>;

/**
 * Runtime membership test for `TerminalNodeStatusSchema`. Derived from the
 * schema's own options rather than hand-listed, so the set and the type can
 * never drift apart.
 */
export const TERMINAL_NODE: ReadonlySet<NodeRunStatus> = new Set<NodeRunStatus>(
  // `satisfies` pins ONLY the subset direction (terminal ⊆ status) — which the
  // surrounding `new Set<NodeRunStatus>(...)` already pins anyway. It catches a
  // terminal option that is not a valid status; it CANNOT catch a valid status
  // that is terminal and was forgotten here.
  //
  // This comment used to claim the opposite ("adding an 8th NodeRunStatus that
  // is terminal, and forgetting it here, is a type error"). That was FALSE —
  // probed: adding a terminal status to `NodeRunStatusSchema` and omitting it
  // below compiles clean. Harmless for F2b's `retry_pending` (non-terminal, and
  // its omission is the DESIGN — see `NodeRunStatusSchema`), but a later fire
  // adding a genuinely terminal status would be trusting a guard that does not
  // exist. `terminalStatusOf` below shows what a real one looks like: an
  // exhaustive `switch` with no `default`. Joint F1b/F2b spec §A.1.
  TerminalNodeStatusSchema.options satisfies readonly NodeRunStatus[],
);

/**
 * #1484 M2 — WHY a node or container is `skipped`, recorded by the reducer at the
 * site that decides the skip, so a reader (the Monitor's activity runs) is told
 * the cause instead of re-deriving the walk.
 *
 * - `upstream`: a predecessor's outcome left every edge from it dead — it
 *   `failure`d on a success path, `success`ed on a failure-only path, or was
 *   itself `skipped` with no reason of its own to pass on.
 * - `branch`: an If/Switch recorded a different label (`taken`), or none.
 * - `timeout`: a loop's wall-clock timeout abandoned it mid-round.
 * - `doomed`: a parallel ForEach's failure stopped it; `blame` is the blamed
 *   INSTANCE key (`<docNodeId>@<i>`), as in `ContainerRunState.doomed`.
 *
 * A skip downstream of another skip INHERITS the predecessor's reason, so a
 * chain three deep still names the activity that failed.
 *
 * This is state, not an event: skips are derived by the fold and were never
 * logged, and state is never persisted (always re-folded from `run_events`), so
 * old logs gain reasons too. The one event it reaches is `run.reseeded`, whose
 * `copiedContainers` embeds this schema; the field is optional and the reseed
 * copies only `success` containers, so old payloads parse unchanged.
 */
export const SkipReasonSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('upstream'),
    from: z.string(),
    outcome: z.enum(['success', 'failure', 'skipped']),
  }),
  z.object({ kind: z.literal('branch'), from: z.string(), taken: z.string().nullable() }),
  z.object({ kind: z.literal('timeout'), containerId: z.string() }),
  z.object({ kind: z.literal('doomed'), containerId: z.string(), blame: z.string() }),
]);
export type SkipReason = z.infer<typeof SkipReasonSchema>;

export const NodeRunStateSchema = z.object({
  status: NodeRunStatusSchema,
  attempts: z.number().int().nonnegative(),
  currentAttemptId: z.string().optional(),
  /**
   * #450 E5b — the `lastEventAt` in force when this node FIRST dispatched: what
   * `utcNow()` resolves to in its config. Kept across retries (a retry reuses
   * the first attempt's stamp); removed when a loop round resets the node.
   */
  dispatchStamp: z.string().optional(),
  /**
   * RS4 — set ONLY on a `call_pipeline` node COPIED by `run.reseeded`: the child
   * run (in the source run's lineage) that produced its copied outputs. A copied
   * node has no `currentAttemptId` to derive its child from, so this is what lets
   * a rerun OF a rerun carry the link forward instead of losing it.
   * `reseedFrontier` reads a live `currentAttemptId` FIRST, so this can never
   * outrank a child the node spawned itself — which is why nothing clears it.
   */
  sourceChildRunId: z.string().optional(),
  /** #1484 M2 — why it is `skipped` (`SkipReasonSchema`); set only with that
   * status, and removed when a loop round resets the node. */
  skipReason: SkipReasonSchema.optional(),
  /**
   * #1600 OR41 C0c — `true` iff this node's terminal `status` was RECORDED by a
   * `node.inactive` placeholder (the node is switched off and never ran), not
   * produced by running it, or COPIED by a rerun's `run.reseeded` from a source
   * run where it was (`copiedInactive`, #1669). Set only with a terminal status;
   * removed when a loop round resets the node, like `skipReason`.
   */
  inactive: z.boolean().optional(),
  /**
   * #1600 OR41 C8d — set while a Get metadata *Wait until* is re-checking: by
   * `node.notReady` (`notReadyAttemptId` names the attempt that said "not yet"),
   * and `giveUpAt` by the first `node.recheckScheduled`, which fixes the deadline
   * for every later check and retry. Removed when the node settles or a loop
   * round resets it.
   */
  recheck: z
    .object({
      notReadyAttemptId: z.string(),
      reason: z.string(),
      afterSeconds: z.number().int().positive(),
      giveUpAfterSeconds: z.number().int().positive(),
      giveUpAt: z.number().int().optional(),
    })
    .optional(),
  /**
   * #1600 OR41 C11c — a Web *Wait for callback* whose request succeeded: set by
   * `node.awaitingCallback` with the request's outputs and the resolved callback
   * timeout. C11c-2: also set when a Web with no Request URL is prepared, with
   * null request outputs, since it sends nothing. Held while the driver parks
   * the node (`scheduleExternalWait`), and merged with the callback when it
   * arrives. Removed when the node settles or a loop round resets it. Its
   * presence on a `ready` node is what tells `resume` to re-park rather than
   * re-send (or, with no URL, first send) anything.
   */
  callback: z
    .object({
      attemptId: z.string(),
      request: z.record(z.string(), z.unknown()),
      timeoutSeconds: z.number().int().positive(),
    })
    .optional(),
  /**
   * F2b — POLICY retries taken for this node in the CURRENT loop round, and the
   * ONLY counter retry-eligibility reads (`retries < policy.retry`).
   *
   * Deliberately NOT `attempts`, which the joint spec's §A.3 rule
   * (`attempts < policy.retry`) named. Two independent defects made that wrong,
   * both probed — see the spec's §A.3 build-time correction:
   *
   *  1. **Off by one.** `attempts` is incremented at DISPATCH (`reduce.ts`
   *     mints `attemptId` from `attempts`, then increments), so it is already 1
   *     at the first `node.failed`. `attempts < retry` therefore delivers
   *     `retry: N` → N total attempts, where F2a's schema contract says
   *     "`retry: 2` = up to 3 attempts" — and makes an explicit `retry: 1`
   *     silently identical to `retry: 0`, the exact confusion §A.3's
   *     absent-vs-explicit-0 rule exists to prevent.
   *  2. **Loop rounds spend the budget.** `attempts` is kept MONOTONIC across a
   *     back-edge reset (§A.6, and correctly so — it is what makes a stale
   *     result from the prior round unfoldable). Keying eligibility on it makes
   *     the retry budget run-LIFETIME: a loop-body node with `retry: 2` retries
   *     in round 1 and, from round 3 on, has none — spent by BOUNCES, not by
   *     failures.
   *
   * A separate counter fixes both at once and keeps §A.6 intact: `attempts`
   * stays monotonic for attempt-id minting, `retries` counts policy retries and
   * is CLEARED by `resetNodes` so every round gets its own budget. It also keeps
   * the rule reading exactly like its English contract ("max retries after the
   * first attempt"), with no off-by-one to re-break.
   *
   * It is incremented ONLY by `node.retryDue`. Boot-recovery's
   * `node.retryRequested` does NOT touch it: re-running a node the crash lost is
   * not a policy retry, and must not consume the operator's budget. That
   * three-way conflation (policy retry / boot retry / loop round) is precisely
   * what `attempts` alone cannot express.
   */
  retries: z.number().int().nonnegative(),
});
export type NodeRunState = z.infer<typeof NodeRunStateSchema>;

/** The run-level lifecycle status (distinct from a node's finer-grained state). */
export const RunLifecycleStatusSchema = z.enum([
  'pending',
  'running',
  // #5 S3 — a whole-run PARKED sub-state: the run is bound to an external event
  // (a timer, a webhook, a capacity slot, a tumbling dependency) and is not
  // actively executing. Non-terminal — the run resumes to `running` when the
  // event lands. Carries a `RunState.waitingReason` (see `WaitingReasonSchema`).
  // NOTE the DB's `RunStatusSchema` (schemas/run.ts) has always listed `waiting`
  // (migration 0002's CHECK allows it), so this widening keeps the lifecycle set
  // a SUBSET of the DB set (`driver.ts` identity mapping) with NO migration.
  // The PRODUCER (running→waiting on park, and the waiting→running reverse edge)
  // is deferred to S4/S6 — see the S3 fold's doc in `reduce.ts`.
  'waiting',
  'success',
  'failure',
  'interrupted',
  // CX1 (#1320) — a TERMINAL status: the run was stopped on purpose (D1). Not
  // `failure` (nothing went wrong) and not `interrupted` (that means frozen,
  // needs attention). Reached only via `run.finished{outcome:'cancelled'}`.
  'cancelled',
]);
export type RunLifecycleStatus = z.infer<typeof RunLifecycleStatusSchema>;

/**
 * #5 S3 — WHY a run is `waiting`. The reasons are the run-level twins of the
 * node parked-states `awaitsExternalEvent` (`reduce.ts`) recognises:
 *   - `waiting_timer`       — a `wait` node parked `wait_pending` (#4 A6 timer),
 *                             or a Wait until between checks (#1600 C8d).
 *   - `waiting_external`    — a `webhook` node parked `external_wait_pending`
 *                             (#4 A13), or any inbound external-wait.
 *   - `waiting_concurrency` — admission held the run for a capacity slot. NO
 *                             producer until #5 S6 (admission); reserved here so
 *                             the vocabulary is settled when S6 wires it.
 *   - `waiting_dependency`  — a tumbling-window self-dependency blocked the run.
 *                             NO producer until #5 S9-S11 (tumbling); reserved.
 * Deliberately NOT a reason: a `retry_pending` node (#1 F2b) keeps the run
 * `running` — a transient failure being retried is still an in-flight run, not a
 * parked one. Widening this enum later is additive-safe (a durable log never
 * carried an unknown reason).
 */
export const WaitingReasonSchema = z.enum([
  'waiting_timer',
  'waiting_external',
  'waiting_concurrency',
  'waiting_dependency',
]);
export type WaitingReason = z.infer<typeof WaitingReasonSchema>;

/**
 * A container's lifecycle state within a run (P2c).
 * - `pending` — not yet entered (its incoming OUTER edges unsatisfied).
 * - `active`  — entered; its children are walking internally.
 * - `success` / `failure` — terminal (from its exit condition, or an unhandled
 *   child failure / a loop hitting `maxRounds` without `exitWhen`).
 * - `skipped` — an incoming OUTER edge became impossible under the join rule.
 *
 * `round` is the 0-based loop round index (a `stage` stays at 0). `outputs` is
 * the container's projected outputs at exit (child outputs merged, sorted).
 */
export const ContainerRunStatusSchema = z.enum([
  'pending',
  'active',
  'success',
  'failure',
  'skipped',
]);
export type ContainerRunStatus = z.infer<typeof ContainerRunStatusSchema>;

/** The terminal container statuses — a container that has STOPPED (mirrors
 * `TerminalNodeStatusSchema`). `pending`/`active` are non-terminal (still live). */
export const TerminalContainerStatusSchema = z.enum(['success', 'failure', 'skipped']);

/**
 * Runtime membership test for a terminal container status — derived from the
 * schema's own options (like `TERMINAL_NODE`) so the set and type can't drift.
 * Used by RS1's `run.reseeded` fold to REFUSE a non-terminal copied container
 * (which would leave a live container the settle walk cannot resolve).
 */
export const TERMINAL_CONTAINER: ReadonlySet<ContainerRunStatus> = new Set<ContainerRunStatus>(
  TerminalContainerStatusSchema.options satisfies readonly ContainerRunStatus[],
);

/** #1600 C0e — the `reason` an inactive container marked Failed records. */
export const INACTIVE_CONTAINER_REASON = 'inactive';

/**
 * #1600 OR41 C0d — one user property as a dispatch resolved it: `value` when
 * its `${}` evaluated, `error` (and no value) when it did not. Never both, and
 * never a manufactured value: a property that could not be resolved says so.
 * `truncated` is present only when the stored text was cut at
 * `USER_PROPERTY_VALUE_MAX_CHARS`. On a secure node both texts are the marker.
 */
export const ResolvedUserPropertySchema = z.object({
  name: z.string(),
  value: z.string().optional(),
  error: z.string().optional(),
  truncated: z.literal(true).optional(),
});
export type ResolvedUserProperty = z.infer<typeof ResolvedUserPropertySchema>;

export const ContainerRunStateSchema = z.object({
  status: ContainerRunStatusSchema,
  round: z.number().int().nonnegative(),
  outputs: z.record(z.string(), z.unknown()),
  /** Why a container terminated (`capped`, `child_failed`, `exitWhen_error`,
   * `no_progress`, `no_exit_condition`, `timeout`, and `inactive` for an
   * inactive container marked Failed, #1600 C0e) — observability only; unset
   * while active/pending or on a clean exit. */
  reason: z.string().optional(),
  /**
   * #1600 OR41 C0e — the container is switched off: it never entered, and its
   * status is its Mark as. Set only then; absent otherwise. The node's twin is
   * `NodeRunState.inactive`.
   */
  inactive: z.literal(true).optional(),
  /**
   * #4 A17 — LOOP only: the epoch-ms instant this loop's wall-clock `timeout`
   * fires, stamped by the `container.timeoutScheduled` fold once the driver armed
   * the alarm. Serves as an operator/audit fact AND the crash-recovery marker:
   * an `active` loop with a `timeout` configured but `timeoutDueAt` UNSET has not
   * yet had its alarm armed (the arm was lost in the enter→arm crash window), so
   * `onResumed` re-emits `scheduleContainerTimeout` for it (idempotent). Unset for
   * a loop with no `timeout`, and for stage/foreach.
   */
  timeoutDueAt: z.number().int().optional(),
  /**
   * #1673 — the container's user properties, resolved once as it entered (literals
   * only for an inactive one), so the activity runs grid shows them on its group
   * line. Pure state, like `inactive`: replay re-derives them from the pinned doc,
   * so no event records them, and a rerun's copied container carries them on.
   * Absent when the container has none, or never entered.
   */
  userProperties: z.array(ResolvedUserPropertySchema).optional(),
  /**
   * FOREACH only (#4 A4): the resolved `items` array, snapshotted at enter so the
   * per-item `${item}` binding and the `results` index are stable for the whole
   * container lifetime (re-derived deterministically on replay — see `reduce.ts`
   * enter path). `round` doubles as the 0-based item index. Unset for loop/stage.
   */
  items: z.array(z.unknown()).optional(),
  /**
   * FOREACH only (#4 A4): the order-stable per-item output accumulator — one
   * entry per COMPLETED item (its projected child outputs), index-aligned with
   * `items`. Projected as the container's `results` output at exit (partial on a
   * mid-iteration child failure). Unset for loop/stage.
   */
  results: z.array(z.unknown()).optional(),
  /**
   * FOREACH PARALLEL mode only (#4 A4b, `batchCount >= 2`): items `[0, nextItem)`
   * have been STARTED (their per-item instance entries seeded). An item i is
   * in flight while `i < nextItem && results[i] === null` — in parallel mode
   * `results` is seeded FULL-LENGTH with `null` holes at enter (a completed
   * item's merged child outputs are always an object, so `null` is unambiguous),
   * and `round` stays 0/unused. Unset for loop/stage and for a sequential
   * foreach (whose round machinery is byte-identical to A4a).
   */
  nextItem: z.number().int().min(0).optional(),
  /**
   * FOREACH PARALLEL mode only (#4 A4b): the fail-fast DRAIN marker. Set when an
   * item completes with a blamed failure: no new items start, non-in-flight
   * instance nodes are flipped to `skipped` (recorded in `flipped` — see below),
   * `retry_pending` holds are cancelled to terminal `failure` (no fresh billable
   * attempt whose result doom would discard), genuinely in-flight instances
   * drain to terminal, and once nothing is in flight the container exits
   * `failure{child_failed:<blame>}`. An item draining clean AFTER the doom
   * records its result ONLY if none of its children appear in `flipped` — a
   * flipped child means the body was TRUNCATED by the doom, and recording its
   * partial merge would be indistinguishable from a completed item; a truncated
   * item keeps its NULL results hole. `blame` is the blamed INSTANCE key
   * (`<docNodeId>@<i>`). Unset while healthy and in sequential mode.
   */
  doomed: z
    .object({
      blame: z.string(),
      /** Instance keys the doom flip turned to `skipped` (truncation record). */
      flipped: z.array(z.string()),
    })
    .optional(),
  /** #1484 M2 — why it is `skipped` (`SkipReasonSchema`). Containers are never
   * reset, so it is never cleared. */
  skipReason: SkipReasonSchema.optional(),
});
export type ContainerRunState = z.infer<typeof ContainerRunStateSchema>;

/**
 * The projection folded from a run's event log. `pending` is the pre-`run.started`
 * seed; `interrupted` is only reachable via the P2d boot reconciler (a
 * non-idempotent node that could not have survived a restart). `outputs` is
 * populated ONLY on `node.succeeded` (partial `node.output` observability events
 * never enter it — no unvalidated/partial data feeds `${}` substitution).
 * `bounces` (per back-edge, keyed by a STABLE `edgeKey`) counts back-edge
 * traversals (P2c); `containers` holds each container's lifecycle state (P2c);
 * `sessions` (agent-session correlation) is defined for P3. All stay `{}` under
 * P2b's acyclic, container-free walk.
 */
// `TriggerContextSchema` moved to `schemas/trigger-context.ts` (#5 S6a): a
// durably `queued` run persists it in a column, so the SSOT lives in `schemas/`
// where `schemas/run.ts` can reference it without inverting the layering. Still
// re-exported through the package barrel (`schemas/index.ts`), so every existing
// `import { TriggerContext } from '@autonomy-studio/shared'` keeps resolving.

/**
 * CX1 (#1320) — WHO asked a run to stop, from a closed, machine-set union (spec
 * D2). `operator` is the cancel route; the two `parent_*` kinds are the
 * `call_pipeline` propagation paths (D8, CX3). Deliberately no free-text reason:
 * an operator-typed string in the append-only log would be a stored-content
 * surface every viewer renders, and it tells the operator nothing the source
 * does not.
 */
export const CancelSourceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('operator') }),
  z.object({ kind: z.literal('parent_cancelled'), parentRunId: z.string() }),
  z.object({ kind: z.literal('parent_terminal'), parentRunId: z.string() }),
]);
export type CancelSource = z.infer<typeof CancelSourceSchema>;

/**
 * #450 E5b — the driver-stamped time an event was appended, ISO-8601 UTC. Spread
 * into every event variant. It lives in the PAYLOAD (not the envelope `ts`)
 * because `reduce` folds payloads only, exactly like `run.started.startedAt`.
 * The reducer folds it to `RunState.lastEventAt`; `utcNow()` binds a node's
 * first-dispatch stamp from it. OPTIONAL for durable back-compat: a row
 * appended before this field folds to `null`. Deliberately NOT `.datetime()`.
 */
export const EVENT_AT = { at: z.string().optional() } as const;

export const RunStateSchema = z.object({
  runId: z.string(),
  pipelineVersionId: z.string(),
  /**
   * When the run started, ISO-8601 UTC — the run-stable timestamp behind
   * `${run.startedAt}` (#6 E3). `null` for a log appended before the fact was
   * carried (see `run.started.startedAt`), and pre-seed.
   */
  startedAt: z.string().nullable(),
  /**
   * #450 E5b — the `at` of the latest event folded that carried one (`run.started`
   * falls back to its `startedAt`); `null` for a log that carries none. The fact
   * `utcNow()` binds for a node's first dispatch (`NodeRunState.dispatchStamp`).
   */
  lastEventAt: z.string().nullable(),
  params: z.record(z.string(), z.unknown()),
  status: RunLifecycleStatusSchema,
  /**
   * #5 S3 — WHY the run is `waiting`, or `null` when it is not. Meaningful ONLY
   * while `status === 'waiting'`; every non-waiting transition leaves it `null`
   * (the `run.waiting` fold is the sole writer). `null` (never absent) so a
   * projection over any log — including one that never reached `waiting` — is
   * deterministic on replay, exactly as `triggerContext` is.
   */
  waitingReason: WaitingReasonSchema.nullable(),
  nodes: z.record(z.string(), NodeRunStateSchema),
  outputs: z.record(z.string(), z.record(z.string(), z.unknown())),
  containers: z.record(z.string(), ContainerRunStateSchema),
  bounces: z.record(z.string(), z.number().int().nonnegative()),
  /**
   * #4 A0 — the business branch each `control` (`if`) node chose, `nodeId →
   * label`, folded from `condition.evaluated`. `edgeState` reads it to satisfy
   * exactly the taken branch edge. Empty for a run with no control node and for
   * a pre-A0 log (which carried no such event), so branch edges from an old doc
   * resolve `unsatisfied-terminal` (dead) deterministically on replay. NOT
   * cleared by `resetNodes` on a loop re-round — a re-skipped `if`'s branch
   * edges resolve `impossible` via the skipped-predecessor rule BEFORE this map
   * is read, so a stale label can never re-satisfy last round's arm.
   */
  branches: z.record(z.string(), z.string()),
  sessions: z.record(z.string(), z.unknown()),
  /**
   * The run's fire-time trigger context (#5 S12), seeded by `run.triggerContext`
   * before `run.started` and carried across the started transition. `null` for a
   * run with no trigger and for a pre-S12 log (which never carried the event), so
   * `${trigger.*}` reads fall back to `null` deterministically on replay.
   */
  triggerContext: TriggerContextSchema.nullable(),
  /**
   * CX1 (#1320) — set by the FIRST `run.cancelRequested` fold, `null` otherwise
   * (never absent, so every projection is deterministic on replay — the
   * `triggerContext` pattern). While set, `settle` starts no new work and
   * finishes the run once nothing is in flight (spec D2).
   *
   * `stoppedWork` answers D3's "did the cancel actually prevent work" for the
   * part the node map cannot: `NodeRunState` does not record a failure's KIND, so
   * a node that ended `failure{kind:'cancelled'}` (or a retry the cancel
   * refused, or a retry hold it cancelled) is indistinguishable from any other
   * failure once folded. It only ever goes false → true.
   */
  cancelRequested: z.object({ source: CancelSourceSchema, stoppedWork: z.boolean() }).nullable(),
  /**
   * #844 V2 — the run's pipeline variables, `name → value`, backing
   * `${vars.<name>}`. Seeded from the bound version's declared defaults (never
   * absent — `{}` for a version that declares none, so an old log folds
   * identically). Run-scoped: `resetNodes`/`resetContainerRound` never touch it,
   * which is the whole difference from `outputs` (spec V-D3).
   */
  variables: z.record(z.string(), z.unknown()),
  /**
   * #844 GL3 — the workspace global parameters this run read, `name → value`,
   * backing `${global.<name>}`. Folded from `run.started.globals` (`{}` when
   * absent, so an old log folds identically) and never changed during the run:
   * replay and boot reconcile read the log, never the live table (GL-D3).
   */
  globals: z.record(z.string(), z.unknown()),
});
export type RunState = z.infer<typeof RunStateSchema>;

/**
 * Terminal run outcome vocabulary. The outcome is binary; WHY carries in the
 * free-text `reason` beside it. The reasons in use, so a reader does not have to
 * grep for them (joint F1b/F2b spec §B):
 *   - `node_failed:<id>` — the blamed node, which may sit far upstream of the
 *     leaf that triggered evaluation.
 *   - `stalled`          — #491: the walk can never finish (no entity can become
 *                          ready, nothing awaits an event). Ids are deliberately
 *                          NOT interpolated: unlike a single blamed node the set
 *                          is unbounded in the doc's size, so it goes to the
 *                          diagnostic and the reason stays a constant — the same
 *                          call `capped` makes.
 *   - `capped`           — the driver's MAX_DRIVER_STEPS fail-safe.
 *   - `invalid_event`    — the reducer refused its own impossible event.
 */
// CX1 (#1320) — `cancelled`: the run finished under `run.cancelRequested` AND the
// cancel actually stopped work (spec D3). A run whose in-flight work all completed
// after the cancel finishes with its normal outcome instead.
export const RunOutcomeSchema = z.enum(['success', 'failure', 'cancelled']);
export type RunOutcome = z.infer<typeof RunOutcomeSchema>;

/**
 * #1 F0 — the engine's structured failure taxonomy: the RETRY-DECISION axis, and
 * the ONLY thing retry/routing may key off (never `error` TEXT).
 *
 * Deliberately 3-valued, and NOT the same set as the connector adapters'
 * richer 5-kind `ConnectorErrorKind` (`auth`/`rate_limit`/`transient`/
 * `permanent`/`cancelled`). Those are PROVIDER-facing; these are the reducer's
 * decision. The adapter set maps DOWN onto this at the executor seam
 * (`connectors/error-kind.ts`) with the dropped detail preserved losslessly in
 * `code` — e.g. `auth` → `{kind:'permanent', code:'auth'}`, `rate_limit` →
 * `{kind:'transient', code:'rate_limit'}`. Spec #2's error taxonomy fixes that
 * mapping (429 → transient, 401/403 → permanent, abort → cancelled).
 *
 * Keeping the engine set at 3 is what stops the reducer from having to answer a
 * policy question ("is `auth` retryable?") that F2a/F9a own.
 */
export const FailureKindSchema = z.enum(['transient', 'permanent', 'cancelled']);
export type FailureKind = z.infer<typeof FailureKindSchema>;

/**
 * #2 L2 — the completeness axis of a metered provider response. The SSOT for the
 * `activity.metered` event's status field AND the server-side `meterUsage`
 * normalizer, so the literal set is spelled ONCE (mirroring L1's "LLM machinery
 * from one module" decision) — both the shared event schema and the connector
 * layer import it.
 *
 * - `metered` — the provider reported a full, well-formed token count (both input
 *   and output), so the usage fact is complete.
 * - `unknown` — the provider omitted usage, or sent a malformed/partial count, so
 *   the run-cost projection (L6) cannot treat this response as fully accounted.
 *   Whatever partial count WAS present is still stamped (usage is a fact — never
 *   discard a captured token count); the status is what flags the gap.
 * - `unpriced` (#2 L14) — a CLI/subscription response that IS metered (provider,
 *   model, possibly tokens are known) but has NO per-response dollar price BY
 *   DESIGN: a subscription/flat-rate seat covers the call, so there is no unit
 *   price to resolve and the executor stamps NONE of the price fields. Crucially
 *   this is NOT a measurement gap like `unknown` — the cost IS known (there is no
 *   marginal charge) — so the L6 run-cost projection counts it in its OWN bucket
 *   (`unpricedResponseCount`) and does NOT flag the run cost as incomplete.
 *
 * Additive extension — no reshape of a stored `metered`/`unknown` event.
 */
export const MeteringStatusSchema = z.enum(['metered', 'unknown', 'unpriced']);
export type MeteringStatus = z.infer<typeof MeteringStatusSchema>;

/**
 * The `node.failed.code` values the ENGINE itself mints or keys off — one source
 * of truth, so no producer hand-spells a durable identifier.
 *
 * `code` stays an OPEN `z.string()` in the schema on purpose: it is a durable
 * event field, so an enum would be a back-compat trap (an old event carrying a
 * retired code must still parse, and an activity may mint its own provider
 * code). These are just the ones we own.
 */
export const FAILURE_CODES = {
  /** Provider throttled the call (connector `rate_limit`) — a backoff candidate. */
  RATE_LIMIT: 'rate_limit',
  /** Bad/expired credentials (connector `auth`) — permanent until reconfigured. */
  AUTH: 'auth',
  /**
   * #1 D4/F3 (#1600 C0a): the POLICY timeout — `policy.timeoutSeconds` expired
   * and the executor ended the attempt as `node.failed{kind:'transient',
   * code:'timeout'}` (`server/src/run/timeout.ts`), or `kind:'permanent'` where
   * the adapter reported work a retry would repeat (#1804). NOT an adapter's own
   * internal timeout — that arrives as a plain connector `transient`.
   */
  TIMEOUT: 'timeout',
  /**
   * #1600 OR41 C8d — a Get metadata *Wait until* was still not satisfied at its
   * *Give up after* deadline. Minted by the driver's `armRecheck`; permanent.
   */
  WAIT_UNTIL_TIMEOUT: 'wait_until_timeout',
  /**
   * #1600 OR41 C5a — a Copy with Load Incremental and Watermark from Automatic
   * found another attempt copying the same source, which would read the same old
   * watermark and copy the same rows. Transient: a retry, or the next run,
   * copies once that attempt has ended.
   */
  COPY_WATERMARK_BUSY: 'copy_watermark_busy',
  /** The adapter's stream ended with no terminal event (contract violation). */
  ADAPTER_NO_TERMINAL: 'adapter_no_terminal',
  /** The adapter threw instead of yielding a terminal `failed` (a bug). */
  ADAPTER_THREW: 'adapter_threw',
  /**
   * CX2 (#1320) — the run was cancelled, and this attempt is what the cancel
   * stopped: it was aborted in flight, or it had not started when the cancel
   * folded. Always paired with `kind: 'cancelled'`. The server mints it; an
   * adapter aborting on its own signal reports its own code.
   */
  RUN_CANCELLED: 'run_cancelled',
  /** The run's doc has no node with the dispatched id. */
  NODE_NOT_FOUND: 'node_not_found',
  /** The node's activity type is absent from the catalog. */
  UNKNOWN_ACTIVITY: 'unknown_activity',
  /** The activity needs a runner the executor does not have. */
  NO_EXECUTOR: 'no_executor',
  /**
   * A CONTROL activity (#1 D6) reached the executor. Control activities are
   * engine-evaluated pure transitions the reducer handles natively, so this is
   * an ENGINE-INVARIANT violation, not a missing runner — categorically
   * different from `NO_EXECUTOR` ("this execution activity has no connector
   * yet"), and kept distinct so an operator can tell a framework bug from an
   * unbuilt feature without string-matching the message.
   */
  CONTROL_NOT_DISPATCHABLE: 'control_not_dispatchable',
  /** The activity requires a connection but the node names none. */
  CONNECTION_MISSING: 'connection_missing',
  /** The node's `connectionId` resolves to no row. */
  CONNECTION_NOT_FOUND: 'connection_not_found',
  /** The bound connection's kind is not one the activity accepts. */
  CONNECTION_KIND_INVALID: 'connection_kind_invalid',
  /** No adapter is registered for the bound connection's kind. */
  NO_ADAPTER: 'no_adapter',
  /**
   * #2 L13b — a node's resolved `connectionParams` binds a key the connection's
   * `parameters` allowlist does not declare. The allowlist is the connection
   * OWNER's opt-in (a shared connection's borrower must not override e.g.
   * `baseUrl` and redirect the decrypted credential), so an undeclared key is
   * refused, never silently dropped or merged. `permanent` — the doc or the
   * connection must change.
   */
  CONNECTION_PARAM_UNDECLARED: 'connection_param_undeclared',
  /**
   * #1119 M4 — a resolved `connectionParams` key is a SECURITY-BOUNDARY config
   * key that no per-dispatch override may set, whatever the connection's
   * `parameters` allowlist says (`CONNECTION_NON_OVERRIDABLE_CONFIG_KEYS`).
   *
   * Distinct from `CONNECTION_PARAM_UNDECLARED` on purpose, and the difference
   * is the whole point: that code means "the owner did not opt this key in",
   * which the owner can fix by adding it. This one means "the owner CANNOT opt
   * this key in" — `fs`/`sqlite` `roots` is the path-confinement allowlist and
   * `sqlite` `path` is the store's address, and an allowlist the confined party
   * can rewrite is not an allowlist. `permanent`.
   */
  CONNECTION_PARAM_NON_OVERRIDABLE: 'connection_param_non_overridable',
  /**
   * #2 L13b — a resolved `connectionParams` VALUE is (or embeds) a
   * `{ "$secret": … }` marker. Parameters are non-secret by design, and a `${}`
   * binding can resolve run-supplied json — so a marker can be INJECTED at run
   * time past the save gate; this judges the RESOLVED value. Fail-closed:
   * nothing resolves markers in connection config today, but a smuggled marker
   * would lie in wait for the first mechanism that does (A11/S4).
   */
  CONNECTION_PARAM_SECRET_MARKER: 'connection_param_secret_marker',
  /**
   * #1306 — a resolved `connectionParams` key is not a setting the connection's
   * kind has, or the connection config AFTER the override merge is not a valid
   * config for its kind (a `timeoutMs` that resolved to a string). The dataset
   * pair's `DATASET_PARAM_INVALID` argument: the kind schemas strip unknown keys,
   * so an unknown key would otherwise be merged in and then do nothing, silently,
   * and a wrongly-typed value would fail inside the connector instead of at the
   * gate. A key outside the schema that is read raw (`priceTable`) is refused
   * too — no override editor offers it, and a per-node price table would let a
   * borrower rewrite the connection's cost accounting. `permanent`.
   */
  CONNECTION_PARAM_INVALID: 'connection_param_invalid',
  /**
   * #3 G8a — the bound connection is NOT ready to dispatch: it is operator-
   * `enabled:false`, or its secret-readiness is `needs_secret` (a required
   * connection credential is absent). Refused at DISPATCH, BEFORE any secret
   * decrypt or adapter call — the gate is at fire time, not just enable time, so
   * a secret removed after a trigger was enabled cannot fire a secretless run
   * (git-publish spec 742-745). `permanent`: a missing secret / disabled
   * connection does not self-heal on retry — the operator must supply the secret
   * or re-enable the connection. Distinct from `SECRET_NOT_FOUND`
   * (`secretStatus:'ready'` but the row vanished — defence in depth) so an
   * operator can tell "never provisioned" from "provisioned then lost".
   */
  CONNECTION_NOT_READY: 'connection_not_ready',
  /** The connection's `secretRef` resolves to no row. */
  SECRET_NOT_FOUND: 'secret_not_found',
  /** The connection's secret exists but could not be decrypted. */
  SECRET_UNDECRYPTABLE: 'secret_undecryptable',
  /**
   * A `{ "$secret": "<name>" }` config-sink marker (item 7 / S3) names a
   * standalone secret that resolves to no row for the run's owner. Distinct from
   * `SECRET_NOT_FOUND` (a CONNECTION credential), so an operator can tell a
   * dangling node-config secret from a dangling connection secret without
   * string-matching. `permanent` — a config typo does not self-heal on retry.
   */
  CONFIG_SECRET_NOT_FOUND: 'config_secret_not_found',
  /**
   * A config-sink secret exists but could not be decrypted (key rotated /
   * ciphertext corrupt). Distinct from `SECRET_UNDECRYPTABLE` for the same
   * connection-vs-config reason. `permanent`; the message NEVER echoes the
   * decrypt error (could leak ciphertext/key detail).
   */
  CONFIG_SECRET_UNDECRYPTABLE: 'config_secret_undecryptable',
  /**
   * M5 slice 4a (#1130) — the activity's catalog entry declares a DATASET
   * binding (`datasetKinds`) but the node names no dataset for that side.
   *
   * The ladder below deliberately mirrors `CONNECTION_*` for the three refusals
   * the two refs SHARE — named nothing, resolves to nothing, wrong kind — so an
   * operator does not have to learn two vocabularies for one shape of mistake.
   * The remaining two have no connection counterpart and are not claimed to:
   * `DATASET_CONNECTION_MISMATCH` exists only because a dataset names a store of
   * its own, and `DATASET_SELF_COPY` only because a pair can name one address
   * twice. All five are `permanent`: an address that does not exist, is not
   * theirs, is the wrong kind, contradicts its own store, or is its own
   * destination does not self-heal on retry.
   */
  DATASET_MISSING: 'dataset_missing',
  /**
   * The node's resolved dataset id names no row the run may read. A row that
   * exists but belongs to ANOTHER owner folds in here rather than into a
   * distinct "forbidden" — `resolveConnection` gives the reason verbatim: a
   * separate code would confirm that the id names a real dataset
   * (enumeration-resistant, fail-closed).
   *
   * Distinct from `DATASET_MISSING`, which means the node named nothing at all.
   * A `${}` ref that resolved to `''` is BOUND-but-empty and lands here, not
   * there — the same split `CONNECTION_NOT_FOUND` documents.
   */
  DATASET_NOT_FOUND: 'dataset_not_found',
  /** The bound dataset's `kind` is not one this activity accepts on that side. */
  DATASET_KIND_INVALID: 'dataset_kind_invalid',
  /**
   * The bound dataset's `connectionId` (the STORE it lives in) is not the
   * connection the node bound for that side.
   *
   * This is the refusal that keeps a dataset an ADDRESS rather than a guess. A
   * node carries both refs — the connection pair (M1) and the dataset pair (M3)
   * — and nothing until this code made them agree, so a dataset declaring
   * `users` in store X, bound on a node pointing at store Y, would have read
   * `users` from Y: the right shape, the wrong data, and nothing thrown. Silent
   * and wrong is the one outcome this codebase refuses everywhere else.
   */
  DATASET_CONNECTION_MISMATCH: 'dataset_connection_mismatch',
  /**
   * #1144 — a node's resolved `datasetParams` key is one no per-dispatch
   * override may set, whatever the dataset's `parameters` allowlist says
   * (`DATASET_NON_OVERRIDABLE_CONFIG_KEYS`): a `table`'s `schema`/`table`
   * identifiers and a `query`'s `sql` text. §8 of the data-movement spec keeps
   * both literal at save because the adapter cannot tell an interpolated name
   * from an authored one; an override is the same `${}` one layer down.
   * Distinct from `DATASET_PARAM_UNDECLARED` exactly as the connection pair is:
   * the owner CANNOT opt this key in. `permanent`.
   */
  DATASET_PARAM_NON_OVERRIDABLE: 'dataset_param_non_overridable',
  /**
   * #1144 — a resolved `datasetParams` key the dataset's `parameters`
   * allowlist does not declare. The allowlist is the dataset OWNER's opt-in, so
   * an undeclared key is refused, never silently dropped or merged. `permanent`.
   */
  DATASET_PARAM_UNDECLARED: 'dataset_param_undeclared',
  /**
   * #1144 — a resolved `datasetParams` VALUE is (or embeds) a `{$secret}`
   * marker. Parameters are non-secret by design; the connection pair's
   * `CONNECTION_PARAM_SECRET_MARKER` argument verbatim. `permanent`.
   */
  DATASET_PARAM_SECRET_MARKER: 'dataset_param_secret_marker',
  /**
   * #1144 — the dataset config AFTER the override merge is not a valid config
   * for its kind (a `delimited` `delimiter` of two characters, an `excel`
   * `sheet` override on a dataset addressed by `sheetIndex`), or an override
   * names a key the kind's config does not have. The stored config was
   * validated at write; a per-dispatch value was not, so it is judged here, at
   * the one point both halves exist. An unknown key is refused rather than let
   * through, because the kind's schema strips unknown keys and the override
   * would otherwise do nothing, silently. `permanent`.
   */
  DATASET_PARAM_INVALID: 'dataset_param_invalid',
  /**
   * The node's source and sink name the SAME dataset.
   *
   * A data-loss guard, not tidiness. The sink's `overwrite` mode DELETEs inside
   * the write transaction while the reader is still streaming the same table
   * (`connectors/sqlite.ts`), so a self-copy destroys precisely the rows it was
   * asked to move; `append` merely duplicates them. Neither is ever what was
   * meant, so it is refused before the first row moves rather than left to the
   * store to survive by luck.
   *
   * M6 slice B (#1149) CLOSED the residual this doc used to state. It caught
   * the ID-identical case only; two DIFFERENT dataset rows naming one physical
   * table went through, which the atomic-swap sink turns into deletion of the
   * rows being read. The same code now also fires when the two ends RESOLVE to
   * one physical address (`sameDatasetAddress`, spec §2.1's dispatch record) —
   * one code, because it is one fault: the pair names a single address twice,
   * and an operator fixes it the same way whichever spelling produced it.
   *
   * ONE residual survives and is stated rather than implied: a `query` source
   * names no single object, so a query reading the very table its sink
   * overwrites is not detectable. Deciding it means parsing the operator's SQL,
   * and the gate refuses to guess (`datamove/address.ts`).
   */
  DATASET_SELF_COPY: 'dataset_self_copy',
  /**
   * #1600 OR41 C1q — a node names a saved source dataset AND an inline source
   * (`inlineDatasets`), so which one it reads is undecidable. `validateDoc`
   * refuses it at save; this is the dispatch-time refusal for a doc that
   * bypassed that gate. Refused rather than letting one win.
   */
  DATASET_SOURCE_CONFLICT: 'dataset_source_conflict',
  /**
   * M6 slice B (#1149) — the store this dataset lives in cannot say WHERE the
   * dispatch would land, so the run refuses to make it.
   *
   * The seam (`ConnectorAdapter.resolveDatasetAddress`) is optional on the
   * interface, because six of the seven adapters are not stores and a dataset
   * means nothing to them, but it is REQUIRED AT THE POINT OF USE: §7's
   * `describeSource` polarity, applied one layer up. A gate a store can decline
   * is not a gate — an adapter with no address resolves nothing, records
   * nothing, and would copy with the physical self-copy refusal silently
   * switched off while reading exactly like one that passed.
   *
   * `permanent`: a missing implementation does not self-heal. It is reachable
   * only by binding a dataset-declaring activity to a store kind that has not
   * implemented the seam — M7's `fs`-backed `delimited` owes it before its
   * first copy can dispatch.
   */
  DATASET_ADDRESS_UNSUPPORTED: 'dataset_address_unsupported',
  /**
   * M6 slice B (#1149) — the store COULD resolve an address and the attempt
   * failed: an unconfinable path, an unreadable parent directory, a dataset
   * config the store rejects.
   *
   * Distinct from `DATASET_ADDRESS_UNSUPPORTED`, which is a fact about the
   * BUILD, where this is a fact about this address right now. The `kind` is
   * whatever the store classified it as (`toEngineFailure`), so an unreachable
   * store stays `transient` and is not reported as a configuration error the
   * operator has to go and fix.
   */
  DATASET_ADDRESS_UNRESOLVABLE: 'dataset_address_unresolvable',
  /**
   * #4 A7 — a `fail` control activity FORCE-FAILED the node with its authored
   * `${}` message. Always `permanent` (a deliberate fail is deterministic, so
   * retrying re-fails identically — `retryEligible` never fires on it). A stable
   * marker so the monitor can tell an intentional fail from a connector error
   * without string-matching the message; the node's `type` (`fail`) in the log
   * says the same, so this is a convenience, not the sole signal.
   */
  FORCED_FAIL: 'forced_fail',
  /**
   * #844 V5 (spec V-D4) — a `set_variable` value did not have its variable's
   * declared type: a whole-value `${}` of another type (no silent conversion), a
   * literal the param coercion refuses, or text for a non-`string` variable.
   * Always `permanent` (re-evaluating over the same state re-fails), and a node
   * failure rather than a run failure, so the graph's failure edges can handle it.
   */
  VARIABLE_TYPE_MISMATCH: 'variable_type_mismatch',
  /**
   * #844 V5 (spec V-D4) — the variable's value after this write would not fit
   * `VARIABLE_MAX_BYTES`. The write is NOT made (never truncated: a truncated
   * value is a silently wrong one). Always `permanent`.
   */
  VARIABLE_TOO_LARGE: 'variable_too_large',
  /**
   * #844 V5 (spec V-D4) — the value to write holds a non-finite number, which
   * `JSON.stringify` renders as `null`, so the logged write would replay as a
   * different value (#547). Always `permanent`.
   */
  VARIABLE_NOT_REPLAY_SAFE: 'variable_not_replay_safe',
} as const;

/**
 * #844 V5 (spec V-D4) — the most a pipeline variable's value may weigh, as the
 * UTF-8 bytes of its JSON. `RunState.variables` is held in memory and carried
 * into every later dispatch's scope, so this is the denial-of-service bound on
 * run state (V-D8). A write that would exceed it fails the node rather than
 * truncating. 256 KiB is a judgement, not a measurement (spec open question 2).
 */
export const VARIABLE_MAX_BYTES = 256 * 1024;

/**
 * #844 V5 (spec V-D7) — one variable write, as a rerun carries it in
 * `run.reseeded.copiedVariableWrites`: the SOURCE run's `nodeId` (instance key
 * included), the operation, the variable and the value the write recorded — for
 * an `append`, the ELEMENT appended, never the whole array.
 */
export const VariableWriteSchema = z.object({
  nodeId: z.string(),
  op: z.enum(['set', 'append']),
  name: z.string(),
  value: z.unknown(),
});
export type VariableWrite = z.infer<typeof VariableWriteSchema>;

/**
 * The `activity.warned.code` values the engine mints — the ADVISORY twin of
 * `FAILURE_CODES`, and open for exactly the same reason: `code` stays an OPEN
 * `z.string()` in the schema because it is a DURABLE event field, so an enum
 * would be a back-compat trap. `EngineEventSchema.parse` runs on every READ of
 * the log (`appendEngineEvent`, `loadEngineEvents`), and a payload it rejects
 * raises `RunLogUnparseableError` — so one day retiring a warning code would
 * make every run that ever emitted it permanently unreplayable.
 *
 * The "no producer hand-spells a durable identifier" property is therefore
 * enforced on the PRODUCER side (the executor types its emission against this
 * const, and a test pins the emitted value), never as a parse gate.
 */
export const WARNING_CODES = {
  /**
   * #750 — the node SUCCEEDED with an empty `text` output because the provider
   * truncated the response at the token budget (`stopReason` `length` /
   * `max_tokens`). Not a failure: #461 settled that a present-but-empty
   * completion is a real result. The warning exists because nothing in the
   * product branches on `stopReason` yet, so the empty string otherwise flows
   * downstream with the run reading green and no trace of the cause.
   */
  EMPTY_TRUNCATED_COMPLETION: 'empty_truncated_completion',
  /**
   * #1101 — an `agent_cli` child's output collection hit the supervisor's byte
   * cap (`config.maxOutputBytes`, default 10 MiB), so the transcript the harness
   * kept is a PREFIX of what the process wrote. The supervisor already computed
   * the fact; nothing consumed it, so a clipped transcript reached
   * `${nodes.x.output.output}` reading exactly like a complete one — the
   * silent-truncation class `limits.ts` and `fs.ts`'s `file_read` already refuse
   * (a `file_read` truncates only when asked, and then marks and warns).
   *
   * Advisory rather than a failure BY SHAPE: an over-long agent transcript is a
   * normal outcome (unlike a partial FILE, which is useless), so the honest move
   * is to state the clipping, not to fail work that succeeded.
   *
   * The cap is on stdout and stderr COMBINED and is one shared budget, so this
   * says "collection stopped at the cap", NOT "the `output` value was cut" — a
   * chatty stderr can exhaust the budget while stdout is complete. Emitted on
   * FAILED attempts too (the fact is known before the terminal is decided), which
   * is why the event's own doc below no longer ties a warning to a success.
   */
  OUTPUT_TRUNCATED: 'output_truncated',
  /**
   * #996 M5 (#1134) — a `copy` dropped rows: one or more values failed to coerce
   * under `onError: 'fail'`, so those rows were not written.
   *
   * Emitted on BOTH terminals, not just success. Dropped rows are a fact about
   * the copy, and a copy that dropped 400 rows and THEN hit a store failure has
   * two things worth saying, not one — suppressing the tally on the failure path
   * would lose it exactly where the outputs cannot carry it either.
   *
   * Advisory rather than a failure, and deliberately: §5 declares `rowsFailed`
   * as an OUTPUT a pipeline may branch on, which settles that a partial copy is
   * a real result rather than an error. The warning carries what the output
   * cannot — slice 1's bounded `CoercionFailureCode` tally ("410 not_integral, 2
   * unparseable_date") and the first offending row. Without it `rowsFailed: 412`
   * reaches an operator with no way to learn why, and the dropped rows are
   * exactly the ones nothing else records.
   */
  COPY_ROWS_FAILED: 'copy_rows_failed',
  /**
   * #1148 M6 (data-movement spec §7 row 4) — the source carries columns the
   * node's mapping does not mention. ALLOWED, and deliberately so: additive
   * drift must never break a working pipeline, which is why this row of §7's
   * table is the only one whose verdict is a warning rather than `permanent`.
   *
   * It is still said out loud, because silent additive drift is how a mapping
   * quietly stops covering its source — a column added upstream months ago that
   * no copy has ever carried reads, from the run log, exactly like a source that
   * never had it. Distinct from §7 row 5 (an UNMAPPED column that DISAPPEARED),
   * which stays silent because it was never read and nothing can observe it go.
   */
  COPY_SOURCE_COLUMNS_UNMAPPED: 'copy_source_columns_unmapped',
  /**
   * #1273 — a copy SUCCEEDED and the store's own count of rows kept differs
   * from the rows the copy sent it (`rowsRead - rowsFailed`).
   *
   * #1270 made `rowsWritten` the store's count rather than the pump's, so the
   * counters are already honest — a sqlite `raise(ignore)`, a postgres BEFORE
   * trigger returning NULL, `ON CONFLICT IGNORE` or a `DO INSTEAD NOTHING` rule
   * all show up as a shortfall. But only as arithmetic: `rowsRead 5, rowsWritten
   * 3, rowsFailed 0` leaves the operator to notice two rows vanished and to work
   * out that the sink, not the mapping, dropped them. This says it.
   *
   * The count can also EXCEED the rows sent — a postgres `DO INSTEAD` rule that
   * redirects the INSERT reports the rule's own count — so the `reason` words the
   * two directions separately and only the shortfall is called a discard.
   *
   * Success path only. On a failed copy `rowsWritten` is either a proven 0 (the
   * transaction rolled back) or an uncommitted running total, and a gap there is
   * the failure, not the store quietly discarding rows.
   */
  COPY_STORE_COUNT_DIFFERS: 'copy_store_count_differs',
  /**
   * #1600 OR41 C6c-2 — a Copy whose *Log mode* is Best effort finished, but its
   * folder log could not be written to the end: the file at `logPath` is missing
   * lines, possibly for sources After copy deleted or moved. Reliable fails the
   * copy instead (and a rows Copy rolls back), so it never emits this.
   */
  COPY_SESSION_LOG_INCOMPLETE: 'copy_session_log_incomplete',
  /**
   * #996 M12 slice 2 (#1221, spec §5) — a `lookup` returned a PREFIX of its
   * source: `LOOKUP_ROW_CAP` or `LOOKUP_BYTE_CAP` bound before the source ran
   * out of rows.
   *
   * #1600 C7a — or the node's Max rows (C7d: or the workspace's Lookup max
   * rows, when lower). This is the default, Truncate and warn;
   * When over the limit = Fail fails instead and emits no warning.
   *
   * #1600 C7c — or Lookup · Whole file as text (`file_read`) kept the first
   * `maxBytes` bytes of a larger file, under an explicit Truncate and warn (its
   * default is Fail). The `reason` gives the file's size, the limit, and its
   * remedy: the connection's Largest file read.
   *
   * §5 settles the behaviour this pairs with — "truncate and mark, never fail. A
   * lookup is a read for a decision, and a bounded answer is usable where an
   * error is not" — and it settles that the marking is TWO-CHANNEL: `truncated:
   * true` reaches the declared outputs so a pipeline can branch on it, and this
   * warning reaches the log "so no consumer can mistake a prefix for the whole".
   * The counterexample §5 names is `process-supervisor.ts`'s `truncated`, which
   * `connectors/agent.ts` never read (#1101): a computed fact nothing consumed
   * is the same as no fact at all.
   *
   * The `reason` names WHICH bound bound and the figure it bound at, because the
   * two have different remedies — a row cap says narrow the query, a byte cap
   * says select fewer columns. It also carries the one case the outputs cannot
   * express on their own: a FIRST row that alone exceeded the byte cap, where
   * `rows` is empty for a reason that is not an empty source.
   */
  LOOKUP_TRUNCATED: 'lookup_truncated',
  /**
   * #1600 OR41 C11a — a Web response was longer than its Max size and *When over
   * the limit* is Truncate: the node succeeds with the first Max size bytes and
   * `truncated: true`. The `reason` gives the limit only, never the body.
   */
  WEB_RESPONSE_TRUNCATED: 'web_response_truncated',
  /**
   * #1600 OR41 C10a — a Script's result sets kept fewer rows than its Query
   * blocks returned: a result set reached its 1000 rows, or the script reached
   * the 1 MiB it may keep across them. The node succeeds with `truncated: true`
   * and every `rowCount` still counts every row. The `reason` names the bound,
   * never a row value.
   */
  SCRIPT_RESULT_TRUNCATED: 'script_result_truncated',
  /**
   * #1600 OR41 C10b-2b — a Script under *Capture messages* received more server
   * messages than the 1 MiB `outputLogs` may keep. The node succeeds with
   * `truncated: true` and `outputLogs` holding the messages that came first,
   * each whole. The `reason` names the bound, never a message.
   */
  SCRIPT_MESSAGES_TRUNCATED: 'script_messages_truncated',
  /**
   * #1761 — a Web *Wait for callback* sent a `callBackUri` on a loopback host
   * (`127.0.0.0/8`, `::1`, `localhost`). That is the default when
   * `AUTONOMY_PUBLIC_URL` is unset, and a remote endpoint can never reach it, so
   * the node would wait out its callback timeout with no trace of why. Emitted
   * at dispatch, before the request, so it rides a failing attempt too. A local
   * endpoint can reach the URL, which is why it warns rather than fails. The
   * `reason` names the origin only, never the token.
   */
  CALLBACK_URL_LOOPBACK: 'callback_url_loopback',
} as const;

/** The warning codes the engine itself mints — see `WARNING_CODES`. */
export type WarningCode = (typeof WARNING_CODES)[keyof typeof WARNING_CODES];

/**
 * #605 L9b — one captured prompt/completion field on `activity.captured`: its
 * length and fingerprint always, its `text` only in `capture: 'full'` mode.
 * `truncated` is present only when the capture budget cut `text` short.
 */
export const CapturedContentSchema = z.object({
  chars: z.number().int().nonnegative(),
  contentHash: z.string(),
  text: z.string().optional(),
  truncated: z.literal(true).optional(),
});
export type CapturedContent = z.infer<typeof CapturedContentSchema>;

/**
 * #605 — which half of an earlier tool round-trip a captured turn records:
 * `calls` is the assistant's calls as JSON `[{name, args}]`, `result`/`error`
 * one executed call's tool_result text (`error` for an error result).
 */
export const CaptureToolTurnSchema = z.enum(['calls', 'result', 'error']);
export type CaptureToolTurn = z.infer<typeof CaptureToolTurnSchema>;

/**
 * #890 — the input a node was dispatched with, as JSON text
 * (`captureDispatchInput`): `chars` is the whole length, `truncated` is present
 * only when the stored `text` was cut. On a secure node `text` is the marker.
 */
export const DispatchInputSchema = z.object({
  text: z.string(),
  chars: z.number().int().nonnegative(),
  truncated: z.literal(true).optional(),
});
export type DispatchInput = z.infer<typeof DispatchInputSchema>;

/** #1567 OR36 A5 — `node.failed.detail` (`error-detail.ts` builds it). */
export const ErrorDetailSchema = z.object({
  causes: z.array(z.object({ message: z.string(), code: z.string().optional() })),
  stack: z.array(z.string()).optional(),
});
export type ErrorDetail = z.infer<typeof ErrorDetailSchema>;

/**
 * #1567 OR36 A2 — the record of a control activity's decision, unbounded, on
 * the command that carries it to the driver (`expression-trace.ts`).
 */
export const EvaluationRecordSchema = z.object({
  field: z.string(),
  expression: z.string(),
  operands: z.record(z.string(), z.unknown()),
  result: z.unknown(),
});

/**
 * #1567 OR36 A2 — the same record as the event stores it: bounded JSON text of
 * `{ field, expression, operands, result }`, cut at the workspace's
 * `runCapture.inputMaxChars`. Absent when the field held no `${}`, and on every
 * event written before this field. The reducer never reads it.
 */
const RecordedEvaluationSchema = DispatchInputSchema.optional();

/**
 * #1567 OR36 A2 — a dispatch's `${}` record before it is bounded: per field
 * path, the template, the value and each reference's value
 * (`expression-trace.ts`). Rides on `dispatchNode`, ephemeral like every
 * command field; the executor stores it bounded as `node.dispatched.expressions`.
 */
export const ExpressionTraceSchema = z.record(
  z.string(),
  z.object({
    template: z.string(),
    value: z.unknown(),
    operands: z.record(z.string(), z.unknown()),
  }),
);

/**
 * #1673 — the user properties an attempt recorded, on whichever event is its
 * record: `node.dispatched` (or the `node.failed` of one that never dispatched)
 * for an activity the executor runs; for one the engine evaluates, the event
 * its command appends (`condition.evaluated`, `switch.evaluated`,
 * `variable.set`, `variable.append`, `node.succeeded`, `node.failed`,
 * `timer.waitScheduled`, `externalWait.created`); for an inactive activity,
 * its placeholder `node.inactive`; for a pipeline call, its
 * attempt's first event (`call.started`, or the `call.returned`,
 * `call.detached` or `node.failed` that came first, as for a call that never
 * started). On a command (`resolvedUserProperties`), what
 * the reducer resolved for the driver or executor to record. Absent when the
 * node has none. Additive and optional, so an older build reading a newer log
 * strips it, and the reducer never reads it.
 */
export const RecordedUserPropertiesSchema = z.array(ResolvedUserPropertySchema).optional();

/**
 * The durable facts the driver/reconciler append to `run_events`; folding them
 * through `reduce` is the ONLY way state changes. Every attempt-bearing event
 * carries its `attemptId` for stale-rejection. `run.resumed` /
 * `node.retryRequested` are the ENGINE-decision (retry) variants the P2d boot
 * reconciler will emit — the reducer HANDLES them here (a fresh dispatch with a
 * new attempt), kept distinct from the driver-accepted `node.dispatched`.
 * `call.returned` (P2c) resolves a `waiting` `call_pipeline` node, and
 * `call.detached` (#796 item 2) resolves a `wait: false` one.
 *
 * #1 F4 — ADDING A VARIANT that carries a node's values, free text an adapter
 * builds, or a content hash? Give it a case in `engine/secure.ts`
 * (`redactSecureEvent` + `secureEventNodeId`), or a secure node's plaintext
 * reaches the log through it. Nothing type-level can tell a value-carrying
 * field from a structural one, so this note is the enforcement.
 */
export const EngineEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('run.started'),
    ...EVENT_AT,
    runId: z.string(),
    pipelineVersionId: z.string(),
    /**
     * When the run started, ISO-8601 UTC — the LOGGED FACT behind
     * `${run.startedAt}` (#6 E3). It lives in the PAYLOAD, not the envelope's
     * `ts` column, because `reduce` folds payloads only: reading the envelope
     * would mean widening the reducer's contract, and the CP1 invariant is that
     * a pure fold of the payload log IS the state. Stamped by the driver from
     * the run ROW (`runs.started_at`), never from a fresh clock — one named fact
     * must not have two durable answers, and the reducer must stay clock-free
     * so replay is deterministic.
     *
     * OPTIONAL for durable back-compat: `run.started` rows appended before E3
     * carry no stamp and MUST still parse on replay (they fold to `null`).
     * Deliberately NOT `.datetime()` — a durable field with a format enum is a
     * back-compat trap, the same reasoning `node.failed.code` records below.
     */
    startedAt: z.string().optional(),
    /** Already-resolved run params (post `resolveRunParams`, secrets stripped). */
    params: z.record(z.string(), z.unknown()),
    /**
     * #844 GL3 — the snapshot of the workspace global parameters this run reads:
     * the live values of exactly the reads its version recorded
     * (`pipeline_versions.global_reads`), taken at start before any other
     * append (spec GL-D3). A rerun-from-failed copies its source run's snapshot
     * verbatim. OPTIONAL: absent on a log that predates GL3 and on a run whose
     * version reads no global, and both fold to `{}`.
     */
    globals: z.record(z.string(), z.unknown()).optional(),
    /**
     * RS1 — rerun-from-failed lineage: the source run `R1` this run resumes.
     * Its PRESENCE also DEFERS the start-time dispatch (`onRunStarted` returns
     * no commands), so the immediately-following `run.reseeded` can mark the
     * copied frontier terminal-success BEFORE any node is dispatched — otherwise
     * the settle here would dispatch the very nodes the reseed copies (double
     * execution). OPTIONAL for durable back-compat: an ordinary (non-rerun) run
     * carries none and starts + settles normally.
     *
     * CRASH-SAFETY: a `run.started{rerunOf}` deferred half-state is `running`,
     * NOT the `pending` half the reconciler resyncs harmlessly, so RS2's
     * producer MUST append `run.started{rerunOf}` + `run.reseeded` (and any
     * `run.triggerContext`) in ONE transaction — no crash window may expose the
     * deferred-`running`-without-reseed state (it would re-dispatch on resume).
     */
    rerunOf: z.string().optional(),
  }),
  // #5 S12 — the durable fire-time TRIGGER context. Appended by the driver
  // BEFORE `run.started` (it folds into the `pending` seed, so a root node's
  // config can read `${trigger.*}` on the very first dispatch), and ONLY for a
  // trigger-launched run — a child `call_pipeline` run carries none, so
  // `RunState.triggerContext` stays `null` and `${trigger.*}` resolves `null`.
  // `scheduledTime`/`body` are OPTIONAL (a manual fire carries neither) and fold
  // to `null`; deliberately NOT `.datetime()` on `scheduledTime` for the same
  // durable-back-compat reason as `run.started.startedAt`.
  z.object({
    type: z.literal('run.triggerContext'),
    ...EVENT_AT,
    runId: z.string(),
    // Non-nullable: the driver appends this ONLY for a trigger-launched run and
    // always with `trigger.id`. A run with no trigger emits no event at all, so a
    // null id is unreachable — the schema states that rather than admitting a
    // dead branch.
    triggerId: z.string(),
    scheduledTime: z.string().optional(),
    body: z.unknown().optional(),
  }),
  // RS1 — the rerun-from-failed RESEED manifest. Appended immediately AFTER
  // `run.started{rerunOf}` (which deferred dispatch), it marks the `frontier`
  // nodes terminal-`success` with their `copiedOutputs`, seeds `copiedContainers`
  // as terminal units, then the fold settles ONCE so dispatch proceeds from the
  // ready set BEYOND the frontier — the same walk as a normal run. Failed /
  // downstream / non-frontier nodes re-run. The event is the DURABLE carrier of
  // the copy (CP1: a run's state = fold(its own log)), so replay/boot-reconcile
  // reproduces the reseeded state without re-reading R1.
  //
  // SCOPE (RS1 = mechanism only): the `frontier` list is computed by RS2 and
  // MUST reference only TOP-LEVEL node ids — container internals are copied via
  // `copiedContainers` (a mid-flight container re-runs whole; RS3). `copiedOutputs`
  // MUST be sourced from R1's projected `state.outputs` (already `storeOutputs`-
  // normalized: undeclared keys filtered, optional→present-null), so this fold
  // trusts them raw — an internal engine event, Zod-shape-validated on replay,
  // pinning the same immutable `pipelineVersionId` (hence the same output
  // contract) as R1. `${trigger.*}` reuse is handled by REPLAYING R1's
  // `run.triggerContext` before `run.started` (single SSOT), not a field here.
  // `childLinks` (RS4) is `call_pipeline` provenance, optional so an older log
  // parses unchanged.
  z.object({
    type: z.literal('run.reseeded'),
    ...EVENT_AT,
    runId: z.string(),
    /** The source run `R1` this reseed copies from (provenance). */
    sourceRunId: z.string(),
    /** Top-level node ids copied as terminal-`success` (the successful prefix). */
    frontier: z.array(z.string()),
    /** Per-frontier-node stored outputs (`nodeId → {name → value}`). Variables
     * are a separate store (#844): the copied nodes' writes travel in
     * `copiedVariableWrites` below (spec V-D7). */
    copiedOutputs: z.record(z.string(), z.record(z.string(), z.unknown())),
    /** Fully-completed containers copied as terminal units (`containerId → state`);
     * RS3 decides which containers are copiable, this fold applies them. */
    copiedContainers: z.record(z.string(), ContainerRunStateSchema),
    /**
     * RS4 — for each COPIED `call_pipeline` frontier node, the child run whose
     * result it carries. Provenance only: the child is never re-spawned (a
     * copied node is terminal and never dispatches), and a call node OFF the
     * frontier re-runs and gets a fresh child id minted from this run's id.
     * Absent on older logs and on a reseed that copied no call node.
     */
    childLinks: z
      .array(z.object({ callNodeId: z.string(), sourceChildRunId: z.string() }))
      .optional(),
    /**
     * #844 V5 (spec V-D7) — the COPIED nodes' variable writes, in the source
     * run's log order; the fold starts from the version defaults and applies
     * them in turn. A list, not a final map, because a rerun of THIS run must be
     * able to filter it again (`copiedVariableWritesOf`). Optional for OLD logs
     * only: those were written against versions with no variables, so "absent"
     * is literally "no copied writes". Every new reseed writes it (`reseed.ts`).
     */
    copiedVariableWrites: z.array(VariableWriteSchema).optional(),
    /**
     * #1600 C0c / #1669 — the frontier nodes that are INACTIVE in the pinned
     * version: their `success` was recorded by Mark as, not by running, so the
     * rerun says `inactive · succeeded` for them as the source run did. A subset
     * of `frontier`. Absent on older logs and on a reseed that copied none.
     */
    copiedInactive: z.array(z.string()).optional(),
    /**
     * #1673 — for each copied node, the user properties the source run recorded
     * for the attempt it copies (or carried, for one it had itself copied), so
     * a reused row shows what that work ran with. Already redacted, as the
     * source logged them under the same version. Read only by the activity runs
     * grid, never the reducer. Absent on older logs and when none recorded any.
     */
    copiedUserProperties: z.record(z.string(), z.array(ResolvedUserPropertySchema)).optional(),
  }),
  z.object({
    type: z.literal('node.dispatched'),
    ...EVENT_AT,
    runId: z.string(),
    nodeId: z.string(),
    attemptId: z.string(),
    /** Decided at dispatch time from the P3 catalog and PERSISTED here; the boot
     * reconciler reads this flag from the event log, never recomputes it. */
    idempotent: z.boolean(),
    /**
     * #996 M6 slice B (#1149, data-movement spec §2.1) — WHERE this dispatch
     * actually resolved to, for a DATASET-BOUND activity (`copy`).
     *
     * The node holds a dataset *ref*, and a dataset is a MUTABLE row: a rerun
     * pinned to the same `pipelineVersionId` writes wherever that dataset points
     * TODAY. §2.1 names the compensating control and this is it — the run log
     * says where it wrote, not merely which dataset it named, so a run can
     * answer "where did this data go" from its own log.
     *
     * ADDITIVE and OPTIONAL, which is the durability contract every field on a
     * persisted event obeys here: `EngineEventSchema.parse` runs on every READ
     * of `run_events` (`server/src/run/events.ts`), so a required field would
     * reject every `node.dispatched` written before this slice. Absent means
     * "not recorded" — for a non-dataset activity there IS no address, and for
     * a pre-M6 log there is no fact to invent.
     *
     * The REDUCER never reads it. It is an audit fact on `node.failed
     * .connectionId`'s exact posture, so replay stays deterministic and no
     * already-bound run log re-folds differently.
     */
    datasetAddresses: z
      .object({ source: DatasetAddressSchema, sink: DatasetAddressSchema.optional() })
      .optional(),
    /**
     * #890 — the node's config as dispatched: after `${}` substitution, before
     * any `{$secret}` marker is resolved (`dispatch-input.ts` says why no secret
     * reaches it). Bounded, and withheld as the marker on a secure node
     * (`secure.ts`). ADDITIVE and OPTIONAL on the same contract as
     * `datasetAddresses` above: absent means "not recorded" — a log written
     * before this field, a value JSON cannot represent, or an `llm_call` whose
     * `capture` is not `full`. The reducer never reads it.
     */
    input: DispatchInputSchema.optional(),
    /**
     * #890 — the connection and dataset PARAMETERS this dispatch applied over
     * the stored config (`captureDispatchParams`): what `input` cannot show,
     * because it is the node's config only. The same contract as `input` in
     * every respect — bounded, scrubbed, the marker on a secure node, withheld
     * from an `llm_call` whose `capture` is not `full` — and absent when the
     * node bound no parameters. The reducer never reads it.
     */
    params: DispatchInputSchema.optional(),
    /**
     * #1600 OR41 C0d — the activity's user properties as this dispatch resolved
     * them, which the activity-runs grid shows as columns. Recorded whatever
     * the `llm_call` capture level, because the author chose each one to be
     * shown. On a secure node every value and error is the marker (names
     * stay). Absent when the node has none, so such a dispatch is
     * byte-identical to a pre-C0d one. The reducer never reads it.
     */
    userProperties: RecordedUserPropertiesSchema,
    /**
     * #1567 OR36 A2 — how each `${}` field became its value: JSON text of
     * `{ <field path>: { template, value, operands } }` (`expression-trace.ts`),
     * bounded, scrubbed and withheld exactly as `input` is. Absent when no
     * field held a `${}`. The reducer never reads it.
     */
    expressions: DispatchInputSchema.optional(),
    /**
     * #1567 OR36 A1 — each dataset end as it was at dispatch: JSON text of
     * `{ source, sink? }`, each `{ datasetId, name, rowHash, kind, config }`
     * (or `{ inline: true, kind, config }`), the config after parameters, so a
     * query's SQL is the text that ran. Bounded and withheld as `input` is.
     * `datasetAddresses` says WHERE; this says WHAT. The reducer never reads it.
     */
    datasetSnapshots: DispatchInputSchema.optional(),
  }),
  z.object({
    type: z.literal('node.succeeded'),
    ...EVENT_AT,
    runId: z.string(),
    nodeId: z.string(),
    attemptId: z.string(),
    outputs: z.record(z.string(), z.unknown()),
    userProperties: RecordedUserPropertiesSchema,
    /** #1567 OR36 A2 — a Filter's evaluation (`RecordedEvaluationSchema`). */
    evaluation: RecordedEvaluationSchema,
  }),
  z.object({
    /**
     * #1600 OR41 C0c — an INACTIVE node's placeholder run (ADF "deactivate an
     * activity"). The node never ran: no adapter, no outputs, no error. `markAs`
     * is the node's `onInactiveMarkAs` at the time the walk reached it, and it
     * becomes the node's terminal status, so its outgoing edges evaluate exactly
     * as for an activity that ended that way. Recorded, not derived, so the
     * monitor has a timestamped row and a doc-free fold can tell it apart.
     */
    type: z.literal('node.inactive'),
    ...EVENT_AT,
    runId: z.string(),
    nodeId: z.string(),
    attemptId: z.string(),
    markAs: InactiveMarkAsSchema,
    userProperties: RecordedUserPropertiesSchema,
  }),
  z.object({
    type: z.literal('node.failed'),
    ...EVENT_AT,
    runId: z.string(),
    nodeId: z.string(),
    attemptId: z.string(),
    /** Human-readable detail. NEVER parsed for control flow — that is `kind`. */
    error: z.string(),
    /**
     * #1 F0 — the machine-readable failure class. `.default('permanent')` is
     * the parse boundary for events stored BEFORE this field existed: safe,
     * because `permanent` never retries. Note `EngineEvent` is the z.infer
     * OUTPUT type, so the default does NOT let a new producer omit `kind` —
     * every construction site must state it, which is the point.
     */
    kind: FailureKindSchema.default('permanent'),
    /** Optional machine detail (see `FAILURE_CODES`); an open vocabulary. */
    code: z.string().optional(),
    /**
     * #2 L7 — a provider-instructed backoff (whole seconds), parsed from a
     * `Retry-After` header on a retryable LLM failure (429/503). When present on a
     * `transient` failure the reducer copies it onto the `scheduleRetry` command,
     * and the driver arms the retry alarm at `now + retryAfterSeconds` INSTEAD of
     * `policy.retryIntervalSeconds` — the provider knows its own reset window. A
     * durable, event-frozen fact (captured once, impurely, in the adapter): the
     * reducer only reads it, so replay is deterministic. `.max` mirrors the policy
     * `retryIntervalSeconds` ceiling as defence-in-depth — the adapter already
     * clamps (`MAX_RETRY_AFTER_SECONDS`), this rejects a hand-forged event too.
     * Ignored on any non-`transient` failure (which never retries).
     */
    retryAfterSeconds: z.number().int().positive().max(MAX_RETRY_INTERVAL_SECONDS).optional(),
    /**
     * #2 L14c — the RESOLVED connection this attempt dispatched to (the L13a
     * `${}`-substituted id, a frozen fact — NOT the node's template string). The
     * executor stamps it only on a POST-DISPATCH adapter failure, so the driver's
     * quota-window writer can key the per-connection reset window off the exact
     * connection an `agent_cli` `rate_limit` came from. Absent on any pre-dispatch
     * failure (a bad secret, or the admission gate's OWN short-circuit — which
     * must not re-record the window it is reacting to). The REDUCER never reads it
     * (a driver-side derivation hint, like an audit fact); additive + optional, so
     * every pre-L14c `node.failed` in a durable log stays valid.
     */
    connectionId: z.string().optional(),
    /**
     * #1673 — the user properties this attempt's dispatch resolved, stamped ONLY
     * on the failure of an attempt that never reached `node.dispatched` (a
     * pre-flight refusal, or a cancel that folded while it was queued), so its
     * activity-runs row is not blank. A dispatched attempt keeps them on
     * `node.dispatched` alone. Redacted on a secure node as there. NOT scrubbed
     * against the attempt's held secrets as `node.dispatched`'s copy is (the
     * stamp is the driver's, which holds none): the save refuses a secret ref or
     * a secure-output read in a value, so only a plaintext the author typed into
     * the doc could appear, and the version already stores that. The reducer
     * never reads it; additive + optional, so an older build reading a newer log
     * strips it.
     */
    userProperties: RecordedUserPropertiesSchema,
    /**
     * M1 (#1104) — WHICH END of a PAIRED activity's source/sink pair this
     * failure came from. A `copy` is heterogeneous by definition, so a failure
     * that cannot say which end failed is a support problem: "connection not
     * found" on a node bound to two connections names neither.
     *
     * M5 slice 4a (#1130) — it labels the DATASET pair on the identical
     * argument, which is why this doc no longer says "connection pair". A node
     * binds two connections AND two datasets, so both refs have two ends and
     * both mint side-labelled refusals; the field's meaning is "which end",
     * never "which KIND of ref". The failure `code` already carries that
     * (`connection_*` vs `dataset_*`), so encoding it here as well would be the
     * same doubling the paragraph below refuses.
     *
     * A structured FIELD, not a message prefix, for the reason
     * `resolveConnection`'s own docblock gives for `code`: an operator (and
     * F9a's `errorMap`) must be able to tell the causes apart WITHOUT
     * string-matching the message. The side is orthogonal to the cause, so it
     * sits BESIDE `code` rather than doubling the `FAILURE_CODES` vocabulary
     * with a SINK_ variant of all ten causes. The human message names the side
     * too — that duplication is deliberate, so the existing run-log surface is
     * honest before a UI ticket renders the field.
     *
     * Absent on every single-connection failure (which is all of them at M1 —
     * no catalog entry declares a sink). The REDUCER never reads it: additive +
     * optional, exactly like `connectionId` above, so every pre-M1
     * `node.failed` in a durable log stays valid.
     */
    side: z.enum(['source', 'sink']).optional(),
    /** #1567 OR36 A2 — a Fail's message, or an unwritable variable's value, as evaluated. */
    evaluation: RecordedEvaluationSchema,
    /**
     * #1567 OR36 A5 — for an error an adapter THREW: its cause chain (the
     * error first, then each `cause`) and its stack, server frames only, paths
     * trimmed, both capped (`error-detail.ts`). Never parsed for control flow.
     * Withheld on a secure node, as `error` is. The reducer never reads it.
     */
    detail: ErrorDetailSchema.optional(),
  }),
  z.object({
    /**
     * #4 A0/A1 — a `control` activity (`if`) evaluated its `${}` condition and
     * chose a business `branch`. The DURABLE fact `edgeState` reads to satisfy
     * exactly the taken branch edge (`state.branches[nodeId] === edge.branch`);
     * the other arms fall `unsatisfied-terminal` and skip. This is the codex-
     * hardened "the decision is a fact in the LOG before the downstream walk
     * depends on it" rule (#4 spec) — the reducer never re-evaluates the
     * condition against (possibly drifted) state, it reads the logged label, so
     * replay is deterministic.
     *
     * Appended by the DRIVER (`pump`) in response to the reducer's own
     * `evaluateControl` command — the same driver-own, no-executor,
     * append-then-fold shape as `scheduleRetry` → `node.retryScheduled`. NOT
     * emitted by any connector; a control activity is engine-evaluated and never
     * dispatched (the executor refuses one, `CONTROL_NOT_DISPATCHABLE`).
     *
     * `branch` is the STRING label (`'true'`/`'false'` for `if`), matching
     * `BranchEdgeSchema.branch` (`z.string()`) — never a raw boolean, so the
     * `===` against the edge's declared label holds. `attemptId` is the if
     * node's current attempt, so a stale event (a pre-restart evaluation) is
     * ignored exactly as `node.succeeded` is.
     */
    type: z.literal('condition.evaluated'),
    ...EVENT_AT,
    runId: z.string(),
    nodeId: z.string(),
    attemptId: z.string(),
    branch: z.string(),
    userProperties: RecordedUserPropertiesSchema,
    /** #1567 OR36 A2 — how the decision was reached (`RecordedEvaluationSchema`). */
    evaluation: RecordedEvaluationSchema,
  }),
  z.object({
    /**
     * #4 A2 — a `control` `switch` matched its `${}` `on` value against the
     * declared `cases` and chose a named-case (or `default`) `branch`. IDENTICAL
     * durable-fact role + shape to `condition.evaluated` (an `if`), and folded by
     * the same handler; a DISTINCT event type only so the log/monitor can tell a
     * value-match decision from a boolean one (spec #4's codex-hardened block
     * lists `switch.evaluated` separately from `condition.evaluated`). Appended by
     * the DRIVER (`pump`) in response to the reducer's `evaluateControl` command,
     * whose `event` discriminant names exactly this type. `branch` is the matched
     * case label or `'default'`; `attemptId` is the switch node's current attempt,
     * so a stale event (a pre-restart evaluation) is ignored.
     */
    type: z.literal('switch.evaluated'),
    ...EVENT_AT,
    runId: z.string(),
    nodeId: z.string(),
    attemptId: z.string(),
    branch: z.string(),
    userProperties: RecordedUserPropertiesSchema,
    /** #1567 OR36 A2 — how the decision was reached (`RecordedEvaluationSchema`). */
    evaluation: RecordedEvaluationSchema,
  }),
  z.object({
    /**
     * #844 V5 (spec V-D4) — a `set_variable` node REPLACED a pipeline variable's
     * value. The write and the node's success are ONE event because they are one
     * decision: two events would admit a log where the node succeeded and the
     * write is missing. Appended by the DRIVER (`pump`) in response to the
     * reducer's `writeVariable` command, whose value the reducer evaluated and
     * checked (type, replay safety, `VARIABLE_MAX_BYTES`) at dispatch. The fold
     * TRUSTS `value` and never evaluates again, so replay cannot diverge even if a
     * function's behaviour later changes. `attemptId` is the node's current
     * attempt, so a stale re-append folds as a no-op. Never secure: a `set` node
     * cannot carry `policy.secureInput`/`secureOutput` (`validateSecurePolicy`).
     */
    type: z.literal('variable.set'),
    ...EVENT_AT,
    runId: z.string(),
    nodeId: z.string(),
    attemptId: z.string(),
    name: z.string(),
    value: z.unknown(),
    userProperties: RecordedUserPropertiesSchema,
    /** #1567 OR36 A2 — how the decision was reached (`RecordedEvaluationSchema`). */
    evaluation: RecordedEvaluationSchema,
  }),
  z.object({
    /**
     * #844 V5 (spec V-D4) — an `append_variable` node appended ONE element to an
     * `array` variable. Carries the element, not the array, so an append log grows
     * by one element per write; the fold appends it to the CURRENT array. Same
     * driver-own handshake, trust and staleness rules as `variable.set`.
     */
    type: z.literal('variable.append'),
    ...EVENT_AT,
    runId: z.string(),
    nodeId: z.string(),
    attemptId: z.string(),
    name: z.string(),
    value: z.unknown(),
    userProperties: RecordedUserPropertiesSchema,
    /** #1567 OR36 A2 — how the decision was reached (`RecordedEvaluationSchema`). */
    evaluation: RecordedEvaluationSchema,
  }),
  z.object({
    /**
     * #796 (P3b, carrying #735) — a `call_pipeline` child run has been SPAWNED
     * and is in flight. The durable half of the `startChild` handshake, appended
     * by the executor AFTER the child's `runs` row exists and BEFORE the child is
     * driven — the same arm-before-append discipline `timer.waitScheduled` and
     * `externalWait.created` keep, so a crash can leave a spawned child with no
     * announcement but never an announcement with no child.
     *
     * INERT in the fold (like `node.retryScheduled`): the call node was already
     * moved to `waiting` by the `startChild` emission, and this event adds no
     * state the walk reads. Its consumer is the MONITOR — before it existed a
     * call node's only event was `call.returned`, so the node had no row at all
     * for the entire time its child was running (#735's blind spot). It carries
     * `childRunId` so the parent's log names the child while that child is still
     * in flight, which is also what lets the child-return reactor find the call
     * node a terminal child belongs to.
     *
     * NOT once-per-child: a restart re-emits `startChild` for a still-`waiting`
     * call node, and the executor re-announces only when the parent's log does
     * not already carry this event for the same `childRunId`.
     */
    type: z.literal('call.started'),
    ...EVENT_AT,
    runId: z.string(),
    callNodeId: z.string(),
    attemptId: z.string(),
    childRunId: z.string(),
    userProperties: RecordedUserPropertiesSchema,
    /**
     * #1567 OR36 A3 — the version the child runs, as the call resolved it, and
     * the parameters passed to it: bounded JSON text, cut at the workspace's
     * `runCapture.inputMaxChars`. Absent on a log written before this field;
     * `params` also when none were passed. The reducer never reads either.
     */
    childPipelineVersionId: z.string().optional(),
    params: DispatchInputSchema.optional(),
  }),
  z.object({
    /**
     * #796 item 2 — a `wait: false` call node STOPPED WAITING: its child run
     * exists and has been kicked, and the parent will never receive the child's
     * outcome or outputs. Appended by the executor after `call.started` and the
     * kick, never by the child-return reactor. The fold resolves a detached call
     * node `success` with EMPTY outputs; on a call node that waits, it is
     * refused with a diagnostic, because the only thing that may resolve a
     * waiting call is its child's own result.
     *
     * A spawn REFUSAL on a detached node is still `call.returned{failure}`: the
     * node's claim is "the child was started", and a refusal falsifies it.
     */
    type: z.literal('call.detached'),
    ...EVENT_AT,
    runId: z.string(),
    callNodeId: z.string(),
    attemptId: z.string(),
    childRunId: z.string(),
    userProperties: RecordedUserPropertiesSchema,
  }),
  z.object({
    // A spawned `call_pipeline` child returned. `childOutcome` may be `failure`
    // and STILL carry projected `outputs` (the findings loop). Stale-rejected
    // like any attempt-bearing result: an `attemptId` that is not the call
    // node's current attempt is ignored (a pre-restart child result).
    type: z.literal('call.returned'),
    ...EVENT_AT,
    runId: z.string(),
    callNodeId: z.string(),
    attemptId: z.string(),
    childRunId: z.string(),
    childOutcome: RunOutcomeSchema,
    outputs: z.record(z.string(), z.unknown()),
    // #796 — WHY a child could not be spawned, present only on a refusal (no
    // child run exists to explain itself). Operator-facing, server-authored
    // text: never an arbitrary thrown message (only the replay-safety check's,
    // which is path-only by contract), and never distinguishes a cross-owner
    // version from a missing one (`child.ts`). Observability only —
    // the reducer does not read it. Optional, so pre-#796 logs replay unchanged.
    reason: z.string().optional(),
    userProperties: RecordedUserPropertiesSchema,
  }),
  z.object({
    type: z.literal('run.finished'),
    ...EVENT_AT,
    runId: z.string(),
    outcome: RunOutcomeSchema,
    reason: z.string().optional(),
    /**
     * #1483 — the values of the pipeline's declared outputs that carry a `value`
     * expression, evaluated against the run's final state when it finished
     * (success, or failure blamed on a node). What an Execute Pipeline parent
     * reads as `${nodes.<call>.output.outputs.<name>}`. Absent on a run whose
     * pipeline gives no output a value, and on every log written before #1483.
     * The reducer never reads it.
     */
    outputs: z.record(z.string(), z.unknown()).optional(),
    /**
     * #1483 — an output whose expression could not be evaluated, with why. Such
     * an output is absent from `outputs`, so a parent that reads it fails its own
     * expression rather than reading a made-up value.
     */
    outputErrors: z.record(z.string(), z.string()).optional(),
  }),
  z.object({
    // Observability/streaming ONLY — never enters `outputs` or substitution.
    type: z.literal('node.output'),
    ...EVENT_AT,
    runId: z.string(),
    nodeId: z.string(),
    name: z.string(),
    value: z.unknown(),
  }),
  z.object({
    /**
     * #2 L2 — a metering FACT captured PER provider response: the token usage of
     * one `llm_call` (anthropic/openai/ollama) dispatch, stamped into the log at
     * dispatch time and NEVER recomputed (replay folds the fact, it does not re-
     * call the model — spec #2's replay invariant). Reaches the log by TWO doors,
     * both mapped by the executor and both ordered BEFORE the terminal
     * (`node.succeeded` or `node.failed`):
     *   1. the adapter's own non-terminal `metered` ActivityEvent (mirroring
     *      `node.output`) — the completed-response door;
     *   2. #725 — a terminal `failed.spendFact`, for an exchange the provider
     *      billed but the adapter had to discard (a 2xx that parsed with no usable
     *      completion, carrying its REAL counts; or an unparseable 2xx, `unknown`).
     * So this event counts BILLED EXCHANGES, not successful responses.
     *
     * OBSERVABILITY ONLY — the reducer folds it INERT (like `node.output`): usage
     * is telemetry, not a typed `${}`-addressable output, so it never enters
     * `outputs` and cannot change run semantics. It is NOT ridden on
     * `node.succeeded` deliberately: that event carries the node's declared typed
     * outputs (`validateOutputs`), and metering is per-RESPONSE, not per-node — a
     * granularity L4c's repair sub-call (two billed responses, one node) and L7's
     * failed-but-billed response both need. A dedicated event is the shape those
     * extend; overloading `node.succeeded` would force a migration later.
     *
     * The L2/L5 SPLIT: L2 introduced this carrier PRICE-LESS (`provider`/`model`/
     * token counts/`meteringStatus`); L5 EXTENDS it ADDITIVELY with the PRICE
     * fields below (`inUnitPrice`/`outUnitPrice`/`costEstimate`/
     * `priceTableVersion`) + the price table, and L6 SUMS the stamped
     * `costEstimate` for the run-cost projection. Introducing the carrier at L2
     * (not L5) was correct sequencing: run_events are immutable, so an L2-era
     * run's usage had to land in the summable shape then or be stranded forever —
     * and the price fields being OPTIONAL keeps those L2-era events valid.
     * `providerRequestId` (a usage fact for crash-window reconciliation, not a
     * price) remains a conscious deferral — the event extends to it additively too.
     */
    type: z.literal('activity.metered'),
    ...EVENT_AT,
    runId: z.string(),
    nodeId: z.string(),
    attemptId: z.string(),
    /** The provider that billed — the Connection kind (`anthropic_api`/…). */
    provider: z.string(),
    /** The resolved model this response was produced by. */
    model: z.string(),
    /**
     * Input/prompt + output/completion token counts. OPTIONAL: a provider (or an
     * OpenAI-compatible gateway) may omit `usage`, or send a partial/malformed
     * count — then the present count (if any) is stamped and `meteringStatus` is
     * `unknown`. A well-formed pair sets `meteringStatus:'metered'`.
     */
    inputTokens: z.number().int().nonnegative().optional(),
    outputTokens: z.number().int().nonnegative().optional(),
    meteringStatus: MeteringStatusSchema,
    /**
     * #2 L5 — the PRICE fields, stamped from the model price table AT capture
     * time (immutable: a later price change never edits a past run's cost). All
     * OPTIONAL and FAIL-CLOSED:
     * - `inUnitPrice`/`outUnitPrice` (USD per 1M tokens) + `priceTableVersion`
     *   are stamped IFF a price was resolved for `(provider, model)`; a model
     *   with no known price leaves ALL FOUR absent (never a zero — an absent
     *   price stays visible so L6 can flag run-cost incompleteness, the #473/F13a
     *   fail-open lesson).
     * - `costEstimate` (USD, raw/unrounded — L6 owns display) is stamped IFF a
     *   price was resolved AND both token counts are present (equivalently
     *   `meteringStatus === 'metered'` under `meterUsage`, which sets that status
     *   iff both counts are valid). So `costEstimate` present ⟺ a trustworthy full
     *   cost; its absence (unpriced model OR incomplete usage) is the run-cost
     *   completeness signal.
     */
    inUnitPrice: z.number().nonnegative().optional(),
    outUnitPrice: z.number().nonnegative().optional(),
    costEstimate: z.number().nonnegative().optional(),
    priceTableVersion: z.string().optional(),
  }),
  z.object({
    /**
     * #2 L9a — a debugging CAPTURE FACT for ONE `llm_call` provider response: the
     * prompt/completion SHAPE + the provider-call latency, stamped into the log at
     * dispatch time and NEVER recomputed (replay folds the fact, it does not re-
     * call the model — spec #2's replay invariant). Emitted by the adapter as a
     * non-terminal `captured` ActivityEvent (mirroring `metered`) which the
     * executor maps here, ordered BEFORE the terminal `node.succeeded`/`node.failed`.
     * ONE per provider response — a text call emits one; a structured call emits
     * one per response, so a repaired attempt emits two; a tool loop emits one per
     * round, each recording the calls and results of the rounds before it (#605).
     *
     * OBSERVABILITY ONLY — the reducer folds it INERT (like `activity.metered` /
     * `node.output`): capture is telemetry, not a typed `${}`-addressable output,
     * so it never enters `outputs` and cannot change run semantics. NOT in
     * `TERMINAL_RUN_EVENT_TYPES`.
     *
     * CONTENT — the default (`capture` absent or `metadata`) is the spec's
     * telemetry-vs-content "log hash/length/token-count, not text": each field is
     * `{chars, contentHash}`. `chars` is the LENGTH half; the TOKEN-COUNT half
     * lives on `activity.metered`. `contentHash` is an unsalted `sha256`
     * FINGERPRINT for drift/reproducibility, NOT a redaction guarantee.
     *
     * #605 L9b — `capture: 'full'` adds each field's `text`, bounded by the
     * adapter's capture budget; a field cut short carries `truncated: true`, and
     * `chars`/`contentHash` still describe the WHOLE text. An ABSENT `text` means
     * "not captured" (metadata mode), never "empty".
     *
     * SECURE (F4) — on a node with `secureInput` or `secureOutput`, the emit-time
     * seam (`engine/secure.ts`) replaces every hash AND every text with
     * `SECURE_REDACTED` before the event is stored. The keyed-HMAC hash the spec
     * names is DEFERRED (#605): the unsalted hash is a guessing oracle only for
     * content the author marked secret, and on exactly those nodes it is already
     * scrubbed.
     *
     * #605 — `reasoning`, the model's reasoning SUMMARY, on a node that opted
     * in with `captureReasoning` (which needs `capture: 'full'`).
     */
    type: z.literal('activity.captured'),
    ...EVENT_AT,
    runId: z.string(),
    nodeId: z.string(),
    attemptId: z.string(),
    /** The provider that produced this response — the Connection kind. */
    provider: z.string(),
    /** The resolved model this response was produced by. */
    model: z.string(),
    /** Provider-call wall time in ms (the spec's always-on `latency` telemetry). */
    latencyMs: z.number().int().nonnegative(),
    /** The prompt: fingerprints + lengths, plus the text in `full` mode. */
    request: z.object({
      /** Number of turns, tool turns included (the `system` instruction is separate). */
      messageCount: z.number().int().nonnegative(),
      /** Present IFF a system instruction was sent. */
      system: CapturedContentSchema.optional(),
      messages: z.array(
        CapturedContentSchema.extend({
          role: z.enum(['user', 'assistant']),
          /**
           * #605 — present on a turn that records one half of an earlier tool
           * round-trip (`CaptureToolTurnSchema`), ABSENT on an author turn. A
           * MARKER, not a new `role`, so an older build still parses the event:
           * this object is not strict and drops the key, where a new enum member
           * would fail its parse of the whole run log.
           */
          toolTurn: CaptureToolTurnSchema.optional(),
        }),
      ),
    }),
    /**
     * The completion SHAPE. ABSENT when no completion text was extracted (a
     * transport/HTTP/no-completion failure) — fail-closed: an absent completion is
     * absent, NEVER a hash of `''` (which would manufacture a benign fact, the
     * `#473`/fail-open lesson).
     */
    completion: CapturedContentSchema.optional(),
    /**
     * #605 — the model's reasoning summary for THIS response: Anthropic's
     * summarized thinking blocks, or Ollama's `message.thinking`. Present only
     * on a `captureReasoning` node whose response carried non-empty reasoning
     * text; ABSENT otherwise, never a hash of `''` (an omitted Anthropic summary
     * is an empty string, and that means "not shown", not "did not think").
     * Budgeted in its OWN per-field slot, outside the prompt/completion budget,
     * so opting in never displaces what the capture already kept. An older build
     * drops the key (this object is not strict), so it still parses the log.
     */
    reasoning: CapturedContentSchema.optional(),
  }),
  z.object({
    /**
     * #2 L11a — a subprocess TELEMETRY fact for ONE `agent_task` attempt: the
     * agent-CLI child's `exitCode`, a `summary` outcome classification, its
     * wall-clock `latencyMs`, and the stdout SHAPE (chars + fingerprint). The
     * `agent_task` twin of `activity.captured`: emitted by the adapter as a
     * non-terminal `agentTelemetry` ActivityEvent (mirroring `metered`/`captured`)
     * which the executor maps here, ordered BEFORE the terminal
     * `node.succeeded`/`node.failed`. ONE per subprocess run.
     *
     * OBSERVABILITY ONLY — the reducer folds it INERT (like `activity.metered` /
     * `activity.captured` / `node.output`): telemetry, not a typed `${}`-
     * addressable output, so it never enters `outputs` and cannot change run
     * semantics. NOT in `TERMINAL_RUN_EVENT_TYPES`. Captured once at dispatch and
     * NEVER recomputed on replay (the subprocess is not re-run — a fact in the log).
     *
     * WHY IT EXISTS: on SUCCESS the stdout already lands durably as
     * `node.succeeded outputs.output`, so the value-add is the FAILURE path —
     * today a timed-out / signalled `agent_task` yields only `node.failed{error}`
     * and its partial output, exit code, and latency are LOST. This event makes
     * them observable regardless of outcome, without duplicating (potentially
     * large) text into a second place.
     *
     * TELEMETRY-vs-CONTENT / F4 SPLIT — carries the stdout SHAPE (`outputChars` +
     * `outputHash`), NOT raw text, exactly like `activity.captured`. `outputHash`
     * is a `sha256` FINGERPRINT for drift/reproducibility, NOT a redaction
     * guarantee (a short/low-entropy stdout is a brute-forceable oracle) — safe
     * here only because `agent_task`'s `output` is not a D8-secure field and is
     * already stored plaintext. RAW partial-output capture (an agent CLI can echo
     * an injected secret into stdout — the same leak the L14b `llm_call` CLI path
     * REDACTS) requires F4's field-secure model and is DEFERRED to the L9b-style
     * "full" capture; `summary` is therefore the structured outcome, never a text
     * excerpt. stderr shape is not captured here (the ticket's telemetry is
     * output/exitCode/summary; stdout is what maps to the `output` field).
     */
    type: z.literal('activity.agentTelemetry'),
    ...EVENT_AT,
    runId: z.string(),
    nodeId: z.string(),
    attemptId: z.string(),
    /** Subprocess wall time in ms (the spec's always-on `latency` telemetry). */
    latencyMs: z.number().int().nonnegative(),
    /**
     * The child's exit code, passed through VERBATIM from the supervisor —
     * `null` whenever the process produced none (a spawn failure, a timeout/abort
     * tree-kill, or an external signal). Never asserted by this layer.
     */
    exitCode: z.number().int().nullable(),
    /**
     * The `summary` — a structured outcome classification derived from the SAME
     * `classifyCliOutcome` partition that decides the terminal, so `summary` and
     * the `node.succeeded`/`node.failed` it precedes can never disagree.
     * `completed` = the child exited on its own (ANY code — exit code is data the
     * pipeline branches on); the rest are failures-to-complete.
     */
    summary: z.enum(['completed', 'timedOut', 'aborted', 'killed', 'signalled', 'spawnFailed']),
    /** Present IFF the child was terminated by a signal (verbatim from the result). */
    signal: z.string().optional(),
    /** stdout length in chars (the shape's LENGTH half; no text). */
    outputChars: z.number().int().nonnegative(),
    /**
     * `sha256` fingerprint of stdout. ABSENT when `outputChars === 0` — fail-
     * closed: no output is absent, NEVER `hash('')` (which would manufacture a
     * benign fact — the `#473`/fail-open lesson, as on `activity.captured`).
     */
    outputHash: z.string().optional(),
  }),
  z.object({
    /**
     * #2 L10b — one EXECUTED local tool call inside an `llm_call` tool loop
     * (the spec's "non-state observability events (`tool.called` etc.)"). The
     * adapter's loop emits a non-terminal `toolCalled` ActivityEvent per call
     * it answers (mirroring `metered`/`captured`), which the executor maps
     * here, ordered BEFORE the terminal. A response with parallel calls emits
     * one event per call, all sharing a `round`.
     *
     * OBSERVABILITY ONLY — the reducer folds it INERT (like `activity.metered`
     * / `activity.captured` / `activity.agentTelemetry`): telemetry, not a
     * typed `${}`-addressable output, so it never enters `outputs` and cannot
     * change run semantics. Captured at dispatch and NEVER recomputed on replay
     * (the tool loop is not re-run — a fact in the log).
     *
     * TELEMETRY-vs-CONTENT — carries the args/result SHAPE (chars + `sha256`),
     * NOT raw text. The hashes are FINGERPRINTS for drift/correlation, NOT a
     * redaction guarantee (a short/low-entropy value is a brute-forceable
     * oracle) — safe here only because tool args/results are model-visible,
     * non-D8-secure content already bounded by `MAX_TOOL_RESULT_CHARS`. The
     * L9b (#605) keyed-HMAC hardening covers these hashes when it lands, as it
     * does `activity.captured`/`agentTelemetry`.
     */
    type: z.literal('activity.toolCalled'),
    ...EVENT_AT,
    runId: z.string(),
    nodeId: z.string(),
    attemptId: z.string(),
    /**
     * The 0-based provider-EXCHANGE index that REQUESTED this call (the loop's
     * `firstExchange` axis: 0 = the author's turns) — correlates parallel calls
     * per exchange without counting `activity.metered` events in log order.
     */
    round: z.number().int().nonnegative(),
    /**
     * The EXECUTED tool name — `''` for a structurally nameless (malformed)
     * call, which is answered with an error tool_result, never asserted.
     */
    toolName: z.string(),
    /** The provider's call id. ABSENT where the provider has none (Ollama). */
    callId: z.string().optional(),
    /** Model-supplied args: JSON-serialized length (0 when unserializable). */
    argsChars: z.number().int().nonnegative(),
    /** ABSENT when `argsChars === 0` — fail-closed, never `hash('')`. */
    argsHash: z.string().optional(),
    /** The tool_result text length (error results included — the model sees them). */
    resultChars: z.number().int().nonnegative(),
    /** ABSENT when `resultChars === 0` — fail-closed, never `hash('')`. */
    resultHash: z.string().optional(),
    /** Whether the result fed back was an ERROR tool_result (tool-level defect). */
    isError: z.boolean(),
  }),
  z.object({
    /**
     * #750 — a NON-FATAL advisory about an attempt, which may go on to SUCCEED
     * or to FAIL. The engine's first advisory channel; before it, every attempt
     * fact was binary (`node.succeeded` or `node.failed`), so a result that was
     * technically a success but practically useless had nowhere to be said.
     *
     * #1101 WIDENED THAT: the original producer derived the warning from a
     * SUCCEEDED payload, so every warning rode a success and the doc said so.
     * An adapter may now yield a `warned` ActivityEvent directly, and the fact it
     * reports (an `agent_cli` transcript clipped at the byte cap) is known BEFORE
     * the outcome is — a clipped transcript on a timed-out attempt is precisely
     * when an operator most wants to be told. "Non-fatal" is unchanged and is the
     * real invariant: the warning never DECIDES the outcome, it only observes.
     *
     * INERT in the reducer, like the rest of the `activity.*` family
     * (`metered`/`captured`/`agentTelemetry`/`toolCalled`) and ordered BEFORE the
     * terminal event. It changes NO state, NO outcome and NO `outputs` — a
     * warning that could alter a run would be a failure wearing a softer word.
     * It is `activity.*` and not `node.warning` precisely because that family is
     * defined as node-bearing observability folded inert; `node.*` implies node
     * state.
     *
     * NOT re-derived on RS1 rerun-from-failed: a reseed copies frontier OUTPUTS
     * via `run.reseeded` and appends no `node.succeeded`, so a copied
     * truncated-empty output carries no warning in the new run's log. That is
     * correct and deliberate — the warning is an ATTEMPT-time observation, and
     * minting one at reseed would manufacture a fresh claim out of copied data.
     */
    type: z.literal('activity.warned'),
    ...EVENT_AT,
    runId: z.string(),
    nodeId: z.string(),
    attemptId: z.string(),
    /**
     * The machine-readable cause. An OPEN string by durability contract — see
     * `WARNING_CODES`, which is the SSOT for the values the engine mints.
     */
    code: z.string(),
    /**
     * The human sentence, for the run-detail feed. Named `reason` deliberately:
     * the web `eventGloss` already surfaces a `reason` payload key generically,
     * so this reads in the event trail with no rendering change.
     *
     * MUST NOT carry model text, prompt content or any secret — no redaction
     * pass inspects this field (`redactEventPlaintexts` passes the variant
     * through untouched), so the producer is the only guard.
     */
    reason: z.string(),
  }),
  z.object({
    type: z.literal('run.resumed'),
    ...EVENT_AT,
    runId: z.string(),
    /**
     * WHICH recovery mechanism resumed the run — the two sanctioned callers of
     * the reconcile policy (`reconcile.ts`'s lock contract): the boot scan, and
     * #5 S7's lease-expiry reclaim. Closed on purpose (unlike
     * `node.retryRequested.reason`): each value names a code path, and an
     * unknown one would mean an unsanctioned resumer.
     */
    reason: z.enum(['boot_reconcile', 'lease_reclaim']),
  }),
  z.object({
    /**
     * #5 S3 — the durable fact that a RUNNING run parked on an external event and
     * became `waiting`. NON-terminal: the run resumes to `running` when the event
     * lands. FORWARD-ONLY in the reducer this fire: the fold sets
     * `status → 'waiting'` + `waitingReason`; the reverse edge (waiting→running)
     * lives in `onResumed`/re-dispatch and ships with the PRODUCER (#5 S4/S6).
     *
     * Whole-run scoped (no `nodeId`): the run — not one node — is what a worker/
     * slot is freed from. The spec leaves "whole-run or node-scoped" defined "per
     * case"; S3 commits whole-run for the run-lifecycle status. Extensible: an
     * optional `nodeId` can be added later without breaking a durable log.
     */
    type: z.literal('run.waiting'),
    ...EVENT_AT,
    runId: z.string(),
    reason: WaitingReasonSchema,
  }),
  z.object({
    type: z.literal('node.retryRequested'),
    ...EVENT_AT,
    runId: z.string(),
    nodeId: z.string(),
    previousAttemptId: z.string(),
    reason: z.string(),
  }),
  z.object({
    /**
     * F2b/F2c (D4) — the durable fact that a held node's retry has been ARMED.
     * Appended by the DRIVER once S1's alarm row exists, so the log records
     * WHEN the next attempt is due rather than leaving it in an ephemeral timer.
     *
     * Folding it is an inert no-op: the node is already `retry_pending` and the
     * reducer must not read a clock. It exists for the LOG — the durable, audit-
     * able answer to "when is this retry due" — and because §A.2 forbids shipping
     * a partial triple. NOT to drive state.
     *
     * Nothing reads `nextAttemptAt` back today, and that is worth saying plainly
     * rather than implying a consumer: the driver WRITES it (`armRetry`), the boot
     * reconciler WRITES another when it re-arms a hold whose row was lost, and the
     * run's raw event feed renders it. The alarm row — not this event — is what
     * actually fires the retry and what the reconciler checks. So this is an
     * operator/audit fact; if it ever disagrees with the row, the ROW is right.
     * (The monitor's per-node activity summary DOES fold it since #483, but only
     * for the status — `web/…/runSummary.ts` paints the node `retrying` for the
     * hold and still does not read `nextAttemptAt`. Nothing does.)
     *
     * `nextAttemptAt` is a STORED fact (epoch ms), never recomputed at fold
     * time — that is what keeps replay deterministic (spec #5's spike block).
     * The driver stamps it from the ARMED ROW's `dueAt`, not from a fresh
     * computation, so a replayed arm logs the ORIGINAL due time.
     */
    type: z.literal('node.retryScheduled'),
    ...EVENT_AT,
    runId: z.string(),
    nodeId: z.string(),
    /** The FAILED attempt this retry answers (the alarm's freshness handle). */
    attemptId: z.string(),
    nextAttemptAt: z.number().int(),
  }),
  z.object({
    /**
     * F2b/F2c (D4) — the held node's retry is DUE. Appended by the alarm clock's
     * `node_retry` handler when S1's row comes due; folding it re-dispatches the
     * node under a NEW attempt.
     *
     * DISTINCT from `node.retryRequested` (D4 says so explicitly): that one is
     * the BOOT reconciler's crash-recovery decision and is guarded on
     * `LIVE_NODE`; this one is the POLICY retry and is guarded on
     * `retry_pending`. Only this one consumes the policy's retry budget.
     */
    type: z.literal('node.retryDue'),
    ...EVENT_AT,
    runId: z.string(),
    nodeId: z.string(),
    previousAttemptId: z.string(),
  }),
  z.object({
    /**
     * #4 A5/A6 — the durable fact that a `wait` control node has PARKED on S1's
     * alarm. Appended by the DRIVER once the alarm row exists (`armWait`), so the
     * log records WHEN the wait is due rather than leaving it in an ephemeral
     * timer. Named per the spec's `timer.*` family (A5). The reusable A5 PRIMITIVE
     * is the durable alarm + arm-before-append ordering, which A17's `until`-timeout
     * also consumes (spec line 77) — but its FOLD here is wait-specific (`ready` →
     * `wait_pending`), so A17 arms the same alarm with its own due event/fold rather
     * than reusing `timer.due`'s wait-node transition.
     *
     * Folding it TRANSITIONS the node `ready` → `wait_pending` (unlike
     * `node.retryScheduled`, which is inert because `node.failed` already entered
     * the hold). That ordering is load-bearing: the arm precedes this append, so a
     * `wait_pending` node always has a live alarm and needs no boot re-arm.
     *
     * `dueAt` is a STORED fact (epoch ms), stamped from the ARMED ROW's `dueAt`,
     * never recomputed at fold time — replay-deterministic (spec #5's spike block),
     * exactly as `node.retryScheduled.nextAttemptAt` is. The reducer does not read
     * it back (the alarm ROW fires the timer); it is the operator/audit fact for
     * "when does this wait end".
     */
    type: z.literal('timer.waitScheduled'),
    ...EVENT_AT,
    runId: z.string(),
    nodeId: z.string(),
    /** The attempt this timer parks (the alarm's freshness handle). */
    attemptId: z.string(),
    dueAt: z.number().int(),
    userProperties: RecordedUserPropertiesSchema,
  }),
  z.object({
    /**
     * #4 A5/A6 — the parked WAIT node's timer is DUE. Appended by the alarm clock's
     * `node_wait` handler when S1's row comes due; folding it completes the wait
     * (`wait_pending` → `success`, empty outputs). The `timer.*` twin of
     * `node.retryDue` — but where `retryDue` re-dispatches, `timer.due` SUCCEEDS
     * (a wait has nothing to re-run). Guarded on `wait_pending` at the parked
     * attempt, so an at-least-once redelivery — or a `timer.due` for anything that
     * is NOT a parked wait node — folds as a no-op. That guard is why this event is
     * WAIT-specific despite the generic name: a future timer consumer (A17's
     * `until`-timeout, on a container) does not reuse this fold — it arms the same
     * A5 alarm but appends its own due event with its own transition.
     */
    type: z.literal('timer.due'),
    ...EVENT_AT,
    runId: z.string(),
    nodeId: z.string(),
    previousAttemptId: z.string(),
  }),
  z.object({
    /**
     * #1600 OR41 C8d — a Get metadata *Wait until* checked and the condition is
     * not met yet. Mapped by the executor from the adapter's `notReady`, and the
     * attempt's terminal, like `node.succeeded`/`node.failed`. Its fold holds the
     * node `ready` and asks the driver to re-check later (`scheduleRecheck`).
     * The two numbers are the dispatch's resolved settings, frozen here so the
     * reducer stays clock- and config-free.
     */
    type: z.literal('node.notReady'),
    ...EVENT_AT,
    runId: z.string(),
    nodeId: z.string(),
    attemptId: z.string(),
    /** What is not satisfied yet, e.g. "/in/a.csv does not exist yet". */
    reason: z.string(),
    recheckAfterSeconds: z.number().int().positive(),
    giveUpAfterSeconds: z.number().int().positive(),
  }),
  z.object({
    /**
     * #1600 OR41 C11c — a Web *Wait for callback* sent its request (with
     * `callBackUri`) and it succeeded. Mapped by the executor from the adapter's
     * `awaitCallback`, and the attempt's terminal, like `node.notReady`. Its fold
     * holds the node `ready` with the request's outputs and asks the driver to
     * park it (`scheduleExternalWait`, the `webhook` path). `outputs` are the
     * request's, without `callback`; the timeout is the dispatch's resolved
     * setting, frozen here so the reducer stays config-free.
     */
    type: z.literal('node.awaitingCallback'),
    ...EVENT_AT,
    runId: z.string(),
    nodeId: z.string(),
    attemptId: z.string(),
    outputs: z.record(z.string(), z.unknown()),
    timeoutSeconds: z.number().int().positive(),
  }),
  z.object({
    /**
     * #1600 OR41 C8d — the re-check alarm is armed. Appended by the DRIVER after
     * the arm (`armRecheck`), so, as for `timer.waitScheduled`, a parked node
     * always has a live alarm. Its fold parks the node `wait_pending` and stamps
     * the deadline. Both times are STORED facts from the armed row and the first
     * check, never recomputed at fold time.
     */
    type: z.literal('node.recheckScheduled'),
    ...EVENT_AT,
    runId: z.string(),
    nodeId: z.string(),
    /** The not-ready attempt this alarm answers (its freshness handle). */
    attemptId: z.string(),
    nextCheckAt: z.number().int(),
    giveUpAt: z.number().int(),
  }),
  z.object({
    /**
     * #1600 OR41 C8d — the re-check is due. Appended by the alarm clock's
     * `node_recheck` handler; its fold re-dispatches the node under a NEW
     * attempt that does not spend the retry budget.
     */
    type: z.literal('node.recheckDue'),
    ...EVENT_AT,
    runId: z.string(),
    nodeId: z.string(),
    previousAttemptId: z.string(),
  }),
  z.object({
    /**
     * #4 A13 — the durable fact that a `webhook` control node has PARKED awaiting
     * an inbound HTTP callback. Appended by the DRIVER once the expiry alarm row +
     * the correlation row exist (`armExternalWait`), so the log records WHEN the
     * wait expires. The external-wait twin of `timer.waitScheduled`, and like it
     * NOT inert: its fold TRANSITIONS the node `ready` → `external_wait_pending`.
     *
     * The correlation TOKEN is DELIBERATELY NOT carried here. `run_events` is
     * served raw (`GET /api/runs/:id/events`), streamed over the P6 WS feed and
     * fanned out on the bus — a bearer capability in that log would be a plaintext
     * credential exposed for the life of the run and forever after. The token is
     * instead DERIVED deterministically server-side (`HMAC(masterKey,
     * runId|nodeId|attemptId)`, the `deterministicChildRunId` pattern) so it is
     * re-derivable on demand from an owner-scoped endpoint and never persisted raw
     * (only its `sha256` hash, in the correlation row, for the inbound lookup).
     *
     * `dueAt` is a STORED fact (epoch ms), stamped from the ARMED ROW's `dueAt`,
     * never recomputed at fold time — replay-deterministic, exactly as
     * `timer.waitScheduled.dueAt` is. The arm precedes this append, so an
     * `external_wait_pending` node always has a live expiry alarm.
     */
    type: z.literal('externalWait.created'),
    ...EVENT_AT,
    runId: z.string(),
    nodeId: z.string(),
    /** The attempt this external wait parks (the alarm/correlation freshness handle). */
    attemptId: z.string(),
    dueAt: z.number().int(),
    /**
     * #1600 OR41 C11c — a Web *Wait for callback* whose callback ARRIVED before
     * the node parked (the endpoint called back before it answered the request).
     * The completer kept it on the correlation row; the driver's arm reads it and
     * carries it here, and the fold settles the node straight away instead of
     * parking it. No expiry alarm is armed then, and `dueAt` is the arm time.
     * `reportedError` is set as on `externalWait.completed`.
     */
    arrived: z.object({ callback: z.unknown(), reportedError: z.string().optional() }).optional(),
    userProperties: RecordedUserPropertiesSchema,
  }),
  z.object({
    /**
     * #4 A13 — the parked `webhook` node's inbound callback ARRIVED. Appended by
     * the `POST /api/external-wait/:token` route once it has authenticated the
     * capability token and correlated it to this parked (runId, nodeId, attemptId).
     * Folding it completes the wait (`external_wait_pending` → `success`). The
     * external-wait twin of `timer.due`: where `timer.due` fires from an alarm,
     * this fires from an HTTP request. Guarded on `external_wait_pending` at the
     * parked attempt, so an at-least-once / replayed callback folds as a no-op (the
     * second layer behind the route's own row-status guard).
     *
     * #4 A16 — `outputs` carries the inbound callback body's TYPED, declared-key
     * FILTERED payload (ADF `reportStatusOnCallBack`). It is validated + filtered
     * at the HTTP BOUNDARY (`checkInboundOutputs`) against the webhook's
     * `config.outputs` contract BEFORE this event is appended, so only declared,
     * correctly-typed keys ever enter the raw-served run_events log — never the
     * correlation token (still absent, see `externalWait.created`) and never an
     * undeclared external key. `optional` for back-compat: a pre-A16 completion
     * event carries none, and the fold defaults it to `{}` (empty outputs, the A13
     * behaviour). The fold re-filters through `storeOutputs` against the immutable
     * version so a hand-crafted event cannot inject an undeclared refable key.
     */
    type: z.literal('externalWait.completed'),
    ...EVENT_AT,
    runId: z.string(),
    nodeId: z.string(),
    previousAttemptId: z.string(),
    outputs: z.record(z.string(), z.unknown()).optional(),
    /**
     * #1600 OR41 C11c — a Web *Wait for callback* with *Report status on
     * callback* whose callback reported a StatusCode of 400 or above
     * (`callbackReportedError`). The fold then FAILS the node, permanently, as an
     * expiry does. Computed at append so every reader shows one message. For a
     * Web node `outputs` is `{ callback }`; the fold merges the held request
     * outputs.
     */
    reportedError: z.string().optional(),
  }),
  z.object({
    /**
     * #4 A13 — the parked `webhook` node's expiry alarm fired before any callback
     * arrived. Appended by the alarm clock's `node_external_wait` handler when S1's
     * expiry row comes due; folding it FAILS the node (`external_wait_pending` →
     * `failure`) then `settle`s, so the node's `failure` edge routes the timeout /
     * default path (or the run fails blaming it). Distinct from
     * `externalWait.completed` for observability (the spec names it) and because a
     * parked node is NOT `LIVE_NODE`, so `onFailed` (which guards on `LIVE_NODE`)
     * cannot reach it — this fold is the external-wait's own terminal transition.
     * A timeout is a PERMANENT failure (never policy-retried): the `failure` edge is
     * the configurable escape hatch, matching A7 `fail`'s permanence. Guarded on
     * `external_wait_pending` at the parked attempt (at-least-once redelivery, or an
     * alarm for a node that already completed / reset, folds as a no-op).
     */
    type: z.literal('externalWait.expired'),
    ...EVENT_AT,
    runId: z.string(),
    nodeId: z.string(),
    previousAttemptId: z.string(),
  }),
  z.object({
    /**
     * #4 A17 — the durable fact that a `loop` container's WALL-CLOCK timeout has
     * been armed on S1's alarm. Appended by the DRIVER once the alarm row exists
     * (`armContainerTimeout`), so the log records WHEN the loop times out. The
     * CONTAINER twin of `timer.waitScheduled`: it consumes the same A5 primitive
     * (durable alarm + arm-before-append), but where a wait PARKS a node, this
     * one parks NOTHING — the loop stays `active` and its children keep running.
     * Its fold only STAMPS `timeoutDueAt` onto the container's run-state, which
     * serves two purposes: an operator/audit fact ("when does this loop time
     * out"), and the crash-recovery marker `onResumed` reads to tell an
     * already-armed loop from one whose arm was lost in the enter→arm window.
     *
     * `dueAt` is a STORED fact (epoch ms), stamped from the ARMED ROW's `dueAt`,
     * never recomputed at fold time — replay-deterministic, exactly as
     * `timer.waitScheduled.dueAt` is. The arm precedes this append, so a loop that
     * records this event always has a live alarm.
     */
    type: z.literal('container.timeoutScheduled'),
    ...EVENT_AT,
    runId: z.string(),
    containerId: z.string(),
    dueAt: z.number().int(),
  }),
  z.object({
    /**
     * #4 A17 — a `loop` container's wall-clock timeout ELAPSED while it was still
     * `active`. Appended by the alarm clock's `container_timeout` handler when S1's
     * row comes due; folding it NEUTRALIZES the loop's still-live children (so a
     * late child result cannot re-animate a node under an exited container) then
     * FAILS the container (`active` → `failure`, reason `timeout`) and `settle`s,
     * so the container's outer failure edge routes. The CONTAINER twin of
     * `timer.due`, but where `timer.due` SUCCEEDS a wait node, this FAILS a
     * container — a timeout is the loop's safety net, not a happy path. Guarded on
     * the container being `active`, so an at-least-once redelivery, or a timeout
     * for a loop that already exited via `exitWhen`/`maxRounds`/a child failure,
     * folds as a no-op (the second layer behind the handler's own `active` guard).
     */
    type: z.literal('container.timedOut'),
    ...EVENT_AT,
    runId: z.string(),
    containerId: z.string(),
  }),
  z.object({
    // CX1 (#1320) — "stop this run". NOT terminal: the run stays live until its
    // in-flight work drains, and `settle` then emits `finishRun` (spec D2). The
    // SOURCE is machine-set from a closed union — no free-text reason is ever
    // accepted into the append-only log (spec D2 + Security model). Legal on a
    // `pending`, `running` or `waiting` run (it un-parks, see `UNPARK_EVENTS`); a
    // second one, or one on a terminal run, folds to a no-op.
    type: z.literal('run.cancelRequested'),
    ...EVENT_AT,
    runId: z.string(),
    source: CancelSourceSchema,
  }),
  z.object({
    // The event-sourced representation of the boot reconciler's "this run
    // cannot be safely resumed" verdict (P2d). Appended when a run had a
    // NON-idempotent activity in flight at crash time (an LLM call that may
    // already be billed, an `agent_cli` subprocess) — re-running it could
    // double-execute a side effect, so the run is frozen `interrupted` /
    // needs-attention rather than silently resumed. Folding it is the ONLY way
    // `RunState.status` becomes `interrupted`, so the projection and the
    // durable log never disagree (the projection is never patched out-of-band).
    type: z.literal('run.interrupted'),
    ...EVENT_AT,
    runId: z.string(),
    reason: z.string(),
  }),
]);
export type EngineEvent = z.infer<typeof EngineEventSchema>;

/**
 * The event types that record a run's TERMINAL fact — the SSOT, declared as one
 * list so the set and the mapping below cannot drift apart.
 *
 * #443 makes this load-bearing: the LOG is authoritative over the projection for
 * terminality, so "which events are terminal" decides whether a crash survivor is
 * re-driven (re-executing side effects) or merely re-synced. Before this it was
 * hard-coded in four separate places.
 */
const TERMINAL_RUN_EVENT_TYPES = ['run.finished', 'run.interrupted'] as const;

/** The terminal-run-event variants of `EngineEvent`, derived from the one list. */
type TerminalRunEvent = Extract<EngineEvent, { type: (typeof TERMINAL_RUN_EVENT_TYPES)[number] }>;

/**
 * Runtime membership test for "this event type records a terminal run fact".
 * Typed over `EngineEvent['type']`; widen to `ReadonlySet<string>` to test a
 * durable envelope's `type` column (as `TERMINAL_RUN`'s callers already do).
 */
export const TERMINAL_RUN_EVENT: ReadonlySet<EngineEvent['type']> = new Set(
  TERMINAL_RUN_EVENT_TYPES,
);

/**
 * The lifecycle STATUSES that are terminal — the run stops advancing. The twin
 * of `TERMINAL_RUN_EVENT` above, which answers the same question about an
 * EVENT.
 *
 * Lifted here (#870) from a private copy in the server's `driver.ts`, which was
 * the only holder, so the web's run monitor could ask the question without
 * minting a third list. Exhaustive by construction against
 * `RunLifecycleStatus`: `pending`/`running`/`waiting` are the non-terminal
 * three, and a new lifecycle status has to be classified deliberately rather
 * than defaulting to non-terminal by omission.
 */
export const TERMINAL_RUN_STATUS: ReadonlySet<RunLifecycleStatus> = new Set<RunLifecycleStatus>(
  RunLifecycleStatusSchema.options.filter(
    (status) => status !== 'pending' && status !== 'running' && status !== 'waiting',
  ),
);

/**
 * The lifecycle status an event RECORDS as a durable fact, or `null` if it is not
 * a terminal run event.
 *
 * This is the SSOT for the terminal-event SET and for the LOG's reading of it —
 * NOT for `reduce.ts`'s `run.finished` transition, which sits behind an
 * impossibility check and so is deliberately conditional where this is not. The
 * distinction is the point of #443: this answers "what fact does the log record",
 * the reducer answers "what does the CURRENT semantics make of it", and when they
 * disagree on an old log the log wins.
 *
 * Guards, and EXACTLY what each covers — the two drift directions are not equally
 * protected, so do not read one as the other:
 *   - Adding a type to `TERMINAL_RUN_EVENT_TYPES` and not mapping it below is a
 *     COMPILE error (the `switch` is exhaustive over `TerminalRunEvent` with no
 *     default). A real guard, unlike `TERMINAL_NODE`'s `satisfies` above, which
 *     only pins the subset direction — see the joint F1b/F2b spec §A.1.
 *   - Adding a terminal variant to `EngineEventSchema` and FORGETTING this list is
 *     NOT a compile error — it silently reads as non-terminal, which is #443's own
 *     failure mode. That direction is caught only by the count assertion in
 *     `__tests__/terminal-run-event.test.ts`; keep it.
 */
export function terminalStatusOf(event: EngineEvent): RunLifecycleStatus | null {
  if (!(TERMINAL_RUN_EVENT as ReadonlySet<string>).has(event.type)) return null;
  const terminal = event as TerminalRunEvent;
  switch (terminal.type) {
    case 'run.finished':
      // Returned directly, NOT via a `success ? : failure` ternary: `RunOutcome`
      // is a subset of `RunLifecycleStatus`, so if it ever gains a third member
      // this is a compile error, where the ternary would silently map it to
      // `failure`. (`reduce.ts`'s own transition does the same.)
      return terminal.outcome;
    case 'run.interrupted':
      return 'interrupted';
  }
}

/**
 * Requests from the reducer to the driver. A command NEVER changes state — the
 * driver performs it and appends the resulting event. `startChild` (P2c) asks
 * the driver to spawn a `call_pipeline` child; the reducer awaits a
 * `call.returned` event before the call node leaves `waiting` — or, for a
 * `wait: false` node (#796 item 2), a `call.detached`.
 */
export const EngineCommandSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('dispatchNode'),
    nodeId: z.string(),
    attemptId: z.string(),
    preparedInput: z.record(z.string(), z.unknown()),
    /**
     * #1567 OR36 A2 — how each `${}` in this dispatch became its value, from
     * the same evaluation that produced `preparedInput` and the resolved ids
     * and parameters below. Absent when no field held a `${}`.
     */
    expressions: ExpressionTraceSchema.optional(),
    /**
     * #1600 OR41 C0d — the node's user properties as this dispatch resolved them
     * (each a value or its error), for the executor to record on
     * `node.dispatched`. Absent when the node has none. Ephemeral, like every
     * command field.
     */
    resolvedUserProperties: RecordedUserPropertiesSchema,
    /**
     * #2 L13a — the node's `connectionId` after the reducer resolved its `${}`
     * expression against the run env (a literal id passes through unchanged;
     * `undefined` when the node carries no `connectionId`). The executor consumes
     * THIS, never `node.connectionId` — the raw field may be a `${}` template the
     * executor has no run env to resolve. Like every field of a command, it is
     * EPHEMERAL (re-derived on each reduce, never persisted in `run_events`), so
     * adding it carries no replay/migration concern.
     */
    resolvedConnectionId: z.string().optional(),
    /**
     * #2 L13b — the node's `connectionParams` after the reducer resolved each
     * value's `${}` expressions against the run env (type-PRESERVING: a
     * whole-value ref keeps the referenced value's runtime type, unlike the
     * `String()`-coerced id above; literals pass through untouched). The
     * EXECUTOR gates these against the resolved connection's declared
     * `parameters` allowlist and shallow-merges them over its static `config`
     * — the reducer is pure and never sees connection rows, so declaration
     * enforcement cannot live here. Ephemeral like `resolvedConnectionId`:
     * commands are re-derived on each reduce, never persisted, so no
     * replay/migration concern.
     */
    resolvedConnectionParams: z.record(z.string(), z.unknown()).optional(),
    /**
     * M1 (#1104) — the node's PAIRED `connectionIds` after the reducer resolved
     * each end's `${}` expression against the run env, exactly as
     * `resolvedConnectionId` above resolves the singular one (same `buildCtx`
     * env, same `String()` coercion), so a paired route that reads
     * `${params.env}` sees what the config sees. `undefined` when the node
     * carries no pair.
     *
     * The executor consumes THIS for a PAIRED activity (one the catalog declares
     * `sinkConnectionKinds` for) and never `node.connectionIds`, for the same
     * reason as the singular: the raw field may be a `${}` template it has no run
     * env to resolve. Ephemeral like its two neighbours — commands are re-derived
     * on each reduce and never persisted, so no replay/migration concern.
     */
    resolvedConnectionIds: z
      .object({ source: z.string(), sink: z.string(), log: z.string().optional() })
      .optional(),
    /**
     * M5 slice 4a (#1130) — the node's `datasetIds` after the reducer resolved
     * each end's `${}` expression against the run env, on the IDENTICAL contract
     * as `resolvedConnectionIds` above (same `buildCtx` env, same `String()`
     * coercion), because spec §3.1 settles that a dataset ref follows
     * `connectionId`'s rules rather than growing its own.
     *
     * The executor consumes THIS and never `node.datasetIds`: the raw field may
     * be a `${}` template it has no run env to resolve. `undefined` when the node
     * carries no pair. Ephemeral like its three neighbours — commands are
     * re-derived on each reduce and never persisted in `run_events`, so adding
     * it carries no replay or migration concern.
     *
     * M12 slice 1 (#1220) — `sink` is OPTIONAL, matching the doc field. A
     * source-only binding omits the key entirely rather than carrying the string
     * `"undefined"`; the reducer's `resolveDatasetIds` states why. This widening
     * has no replay consequence beyond the one already stated: commands are
     * never persisted, and this schema has no `.parse()` call site — it types the
     * command union rather than validating a stored artifact.
     */
    resolvedDatasetIds: z
      .object({ source: z.string().optional(), sink: z.string().optional() })
      .optional(),
    /**
     * #1144 — the node's per-end `datasetParams` after the reducer resolved each
     * value's `${}` against the run env (type-PRESERVING, exactly as
     * `resolvedConnectionParams`). The EXECUTOR gates each end against its
     * resolved dataset's `parameters` allowlist and merges it over that
     * dataset's stored `config`. Ephemeral like the fields above.
     */
    resolvedDatasetParams: z
      .object({
        source: z.record(z.string(), z.unknown()).optional(),
        sink: z.record(z.string(), z.unknown()).optional(),
      })
      .optional(),
    /**
     * #1600 OR41 C1q — the node's `inlineDatasets` with `${}` resolved in
     * `config.parameters` VALUES only; `sql`, `table` and `schema` are the
     * authored literals, never evaluated (`resolveInlineDatasets`). The executor
     * builds the source `ResolvedDataset` from THIS. Ephemeral like the fields
     * above.
     */
    resolvedInlineDatasets: InlineDatasetsSchema.optional(),
  }),
  z.object({
    // Spawn a `call_pipeline` child. `childRunId` is DETERMINISTIC from
    // (parent runId + callNodeId + attempt) so a crash-replay re-emits the SAME
    // command and the driver's child creation is idempotent (CP1 Q1).
    type: z.literal('startChild'),
    callNodeId: z.string(),
    attemptId: z.string(),
    childRunId: z.string(),
    /** Resolved literal id (a `${}` ref in the call config is substituted first). */
    pipelineVersionId: z.string(),
    /**
     * #1483 — the call's `binding`, when it is not `pin`. `pipelineVersionId` is
     * then the anchor, and the child-run seam resolves the version to run.
     * Absent = `pin`.
     */
    binding: z.enum(['latest', 'live']).optional(),
    params: z.record(z.string(), z.unknown()),
    /**
     * #796 item 2 — `false` for a `call.wait: false` node: the executor appends
     * `call.detached` once the child is kicked instead of leaving the node for
     * the child-return reactor. `true` for an absent `wait`, which is every
     * version authored before this field was read. The executor has no doc, so
     * the flag rides on the command.
     */
    wait: z.boolean(),
    resolvedUserProperties: RecordedUserPropertiesSchema,
  }),
  z.object({
    /**
     * F2b (D4) — "this node's `transient` failure is retry-eligible; arm its
     * alarm." The reducer's half of the pure/impure split: it decides ELIGIBLE
     * (a pure read of the bound version's `policy` + the node's `retries`), the
     * DRIVER decides WHEN (against a real clock) and appends
     * `node.retryScheduled` → later `node.retryDue`.
     *
     * Shape is spec-verbatim (#1 D4 and joint spec §A.2). The STATIC interval is
     * NOT carried: the driver reads `policy.retryIntervalSeconds` from the same
     * IMMUTABLE bound version the reducer read, so the two cannot disagree and the
     * reducer stays clock-free.
     *
     * #2 L7 — `retryAfterSeconds` IS carried when present: it is a PROVIDER hint
     * frozen on the durable `node.failed` event (a `Retry-After` header), not a
     * doc field, so — exactly like `scheduleWait.seconds` (a `${}`-resolved
     * duration the reducer must compute) — only the value threaded through the
     * command carries it to the driver, which prefers it over the policy interval.
     * The reducer stays clock-free: it copies an already-frozen number, reads no
     * clock. Absent → the driver falls back to the policy interval.
     */
    type: z.literal('scheduleRetry'),
    nodeId: z.string(),
    failedAttemptId: z.string(),
    retryAfterSeconds: z.number().int().positive().max(MAX_RETRY_INTERVAL_SECONDS).optional(),
  }),
  z.object({
    /**
     * #4 A0/A1/A2 — "this `control` node (an `if` or a `switch`) evaluated to
     * `branch`; make the fact durable." The reducer computes the branch PURELY
     * (it holds the node's config + a clock-free eval of the `${}` condition/`on`
     * over run state, exactly as `call_pipeline` resolves its `${}`
     * pipelineVersionId), then hands the driver this command; the driver appends
     * the event named by `event` (`condition.evaluated` for an `if`,
     * `switch.evaluated` for a `switch`) and folds it.
     *
     * `event` is a REQUIRED discriminant (no `.default()` — a silent default here
     * would let a producer emit the wrong event type): both construction sites
     * (dispatch-prep + crash-recovery re-emit) must state which durable event the
     * control node's evaluation makes. The two event types fold identically
     * (`onControlBranchEvaluated`); the discriminant only tells the driver's pump
     * which `type` to append and preserves the log's if-vs-switch distinction.
     *
     * A driver-OWN command like `scheduleRetry` — it needs no executor and no
     * connector (the driver's `pump` routes it to a synchronous single-event
     * append, NOT `executor.perform`). `ExecutorCommand` deliberately excludes
     * it, so forgetting the pump branch is a COMPILE error.
     */
    type: z.literal('evaluateControl'),
    /** #1567 OR36 A2 — the evaluation that decided this; absent for a literal. */
    evaluation: EvaluationRecordSchema.optional(),
    nodeId: z.string(),
    attemptId: z.string(),
    branch: z.string(),
    event: z.enum(['condition.evaluated', 'switch.evaluated']),
    resolvedUserProperties: RecordedUserPropertiesSchema,
  }),
  z.object({
    /**
     * #4 A7 — "this `control` `fail` node force-fails; make its failure durable."
     * A driver-OWN command like `evaluateControl` (no executor, no connector — the
     * driver's `pump` routes it to a synchronous single-event append). The reducer
     * resolves the `${}` `message` PURELY (clock-free over run state, exactly as
     * `evaluateControl` resolves its branch) into `error`, holds the node `ready`,
     * and hands the driver this command; the driver appends `node.failed` with
     * this `error`, `kind:'permanent'` and `code:'forced_fail'` (both fixed — a
     * deliberate fail is deterministic and never retry-eligible) and folds it via
     * the SAME `onFailed` handler a connector failure reaches.
     *
     * `ExecutorCommand` deliberately excludes it (it is not `dispatchNode`/
     * `startChild`), so forgetting the pump branch is a COMPILE error. The
     * `attemptId` is the fail node's current attempt, so a stale re-emit (a
     * pre-restart evaluation) folds as a stale/terminal no-op.
     */
    type: z.literal('failNode'),
    /** #1567 OR36 A2 — the evaluation that decided this; absent for a literal. */
    evaluation: EvaluationRecordSchema.optional(),
    nodeId: z.string(),
    attemptId: z.string(),
    error: z.string(),
    /**
     * #844 V5 — the `node.failed.code` to record; absent means
     * `FAILURE_CODES.FORCED_FAIL`, so every pre-V5 emitter (`fail`) is unchanged.
     * A `set_variable`/`append_variable` whose checked value cannot be written
     * sends its `VARIABLE_*` code here. `kind` stays `permanent` either way.
     */
    code: z.string().optional(),
    resolvedUserProperties: RecordedUserPropertiesSchema,
  }),
  z.object({
    /**
     * #844 V5 (spec V-D4) — "this `set_variable`/`append_variable` node writes
     * this value; make the write durable." A driver-OWN command like `failNode`
     * (no executor, no connector): the driver appends `variable.set` or
     * `variable.append` carrying exactly these fields, and the fold applies it.
     * The reducer evaluated `value` over the scoped run state and checked it
     * before emitting this, so an unwritable value never reaches the log — it
     * becomes a `failNode` instead. For `append`, `value` is the element.
     *
     * `ExecutorCommand` deliberately excludes it, so forgetting the pump branch
     * is a COMPILE error. The `attemptId` is the node's current attempt, so a
     * stale re-emit folds as a stale/terminal no-op.
     */
    type: z.literal('writeVariable'),
    /** #1567 OR36 A2 — the evaluation that decided this; absent for a literal. */
    evaluation: EvaluationRecordSchema.optional(),
    nodeId: z.string(),
    attemptId: z.string(),
    op: z.enum(['set', 'append']),
    name: z.string(),
    value: z.unknown(),
    resolvedUserProperties: RecordedUserPropertiesSchema,
  }),
  z.object({
    /**
     * #4 A8 — "this `control` `filter` node succeeds; make its output durable." A
     * driver-OWN command like `evaluateControl`/`failNode` (no executor, no
     * connector — the driver's `pump` routes it to a synchronous single-event
     * append). The reducer resolves `items`+`predicate` PURELY (composing them into
     * the inert `filter(items, predicate)` closed-fn over run state, exactly as
     * `evaluateControl` resolves its branch) into the filtered `outputs`, holds the
     * node `ready`, and hands the driver this command; the driver appends
     * `node.succeeded` with these `outputs` and folds it via the SAME `onSucceeded`
     * handler a dispatched node's success reaches (a `ready` node IS `LIVE_NODE`),
     * so the declared-output contract (`validateOutputs`/`storeOutputs`) applies
     * unchanged.
     *
     * `ExecutorCommand` deliberately excludes it (it is not `dispatchNode`/
     * `startChild`), so forgetting the pump branch is a COMPILE error. The
     * `attemptId` is the filter node's current attempt, so a stale re-emit (a
     * pre-restart evaluation) folds as a stale/terminal no-op.
     */
    type: z.literal('succeedControl'),
    /** #1567 OR36 A2 — the evaluation that decided this; absent for a literal. */
    evaluation: EvaluationRecordSchema.optional(),
    nodeId: z.string(),
    attemptId: z.string(),
    outputs: z.record(z.string(), z.unknown()),
    resolvedUserProperties: RecordedUserPropertiesSchema,
  }),
  z.object({
    /**
     * #1600 OR41 C0c — "this INACTIVE node records its placeholder run." A
     * driver-OWN command like `failNode` (no executor, no connector): the driver
     * appends `node.inactive` with this `markAs`. The reducer holds the node
     * `ready` until then, and boot recovery re-emits THIS for a `ready` inactive
     * node, never `dispatchNode`, so a crash cannot run a switched-off activity.
     *
     * `ExecutorCommand` excludes it, so forgetting the pump branch is a COMPILE
     * error. The `attemptId` is the node's current attempt, so a stale re-emit
     * folds as a no-op.
     */
    type: z.literal('inactivateNode'),
    nodeId: z.string(),
    attemptId: z.string(),
    markAs: InactiveMarkAsSchema,
    resolvedUserProperties: RecordedUserPropertiesSchema,
  }),
  z.object({
    /**
     * #4 A6 — "this `control` `wait` node should PARK on a durable timer." A
     * driver-OWN command like `scheduleRetry` (no executor, no connector — the
     * driver's `pump` routes it to `armWait`, which arms S1's alarm THEN appends
     * `timer.waitScheduled`). Mirrors the F2b/F2c pure/impure split: the reducer
     * resolves the DURATION PURELY (the `${}` `seconds` over run state, exactly as
     * `evaluateControl`/`filter` resolve their expressions) and hands the driver
     * the resolved `seconds`; the driver decides WHEN (`now + seconds*1000` against
     * a real clock) and stays the SOLE clock reader.
     *
     * Unlike `scheduleRetry` (whose interval is a static doc field the driver reads
     * back from the immutable version), `seconds` IS carried here: a wait duration
     * may be a `${}` expression over run state, which only the pure reducer's
     * `substitute` can evaluate — so it is resolved reducer-side and passed, not
     * re-read from the doc.
     *
     * `ExecutorCommand` deliberately excludes it (not `dispatchNode`/`startChild`),
     * so forgetting the pump branch is a COMPILE error. The `attemptId` is the wait
     * node's current attempt, the alarm's freshness handle.
     */
    type: z.literal('scheduleWait'),
    nodeId: z.string(),
    attemptId: z.string(),
    /** Resolved, non-negative, finite duration in seconds (the reducer's pure half). */
    seconds: z.number(),
    resolvedUserProperties: RecordedUserPropertiesSchema,
  }),
  z.object({
    /**
     * #1600 OR41 C8d — "this Get metadata is not ready: check again later." A
     * driver-OWN command like `scheduleWait`: `armRecheck` fixes the deadline
     * (`giveUpAt`, or now + `giveUpAfterSeconds` on the first check), and either
     * arms the `node_recheck` alarm and appends `node.recheckScheduled`, or, once
     * the deadline has passed, appends `node.failed{wait_until_timeout}`.
     */
    type: z.literal('scheduleRecheck'),
    nodeId: z.string(),
    attemptId: z.string(),
    reason: z.string(),
    afterSeconds: z.number().int().positive(),
    giveUpAfterSeconds: z.number().int().positive(),
    giveUpAt: z.number().int().nullable(),
  }),
  z.object({
    /**
     * #4 A13 — "this `control` `webhook` node should PARK awaiting an inbound
     * callback, with a timeout." A driver-OWN command like `scheduleWait` (no
     * executor — the driver's `pump` routes it to `armExternalWait`, which derives
     * the correlation token, upserts the correlation row + arms S1's EXPIRY alarm,
     * THEN appends `externalWait.created`). Same pure/impure split as `scheduleWait`:
     * the reducer resolves the `${}` `timeoutSeconds` PURELY over run state and
     * hands the driver the resolved number; the driver decides WHEN the expiry is
     * (`now + timeoutSeconds*1000`) and mints/stores the token (needs the master
     * key + randomness the pure reducer cannot). `ExecutorCommand` excludes it, so
     * forgetting the pump branch is a COMPILE error. `attemptId` is the webhook
     * node's current attempt — the alarm + correlation freshness handle, and the
     * replay-stable input the deterministic token derivation keys off.
     */
    type: z.literal('scheduleExternalWait'),
    nodeId: z.string(),
    attemptId: z.string(),
    /** Resolved, non-negative, finite timeout in seconds (the reducer's pure half). */
    timeoutSeconds: z.number(),
    resolvedUserProperties: RecordedUserPropertiesSchema,
  }),
  z.object({
    /**
     * #4 A17 — "this `loop` container has just gone `active` with a wall-clock
     * `timeout`, so ARM its durable timeout alarm." A driver-OWN command like
     * `scheduleWait` (no executor — the driver's `pump` routes it to
     * `armContainerTimeout`, which arms S1's alarm THEN appends
     * `container.timeoutScheduled`). Emitted ONCE at container-enter (and re-emitted
     * idempotently by `onResumed` if the arm was lost pre-append), so it bounds the
     * loop's TOTAL wall-clock. Unlike `scheduleWait`, `seconds` is a STATIC doc
     * field (the driver could read it back off the immutable version) — it is still
     * carried here for symmetry with the durable-alarm family and to keep the arm
     * side effect-free of the doc. `ExecutorCommand` excludes it, so forgetting the
     * pump branch is a COMPILE error. `containerId` is the loop; there is no attempt
     * handle because a container timeout is armed once per run, not per attempt.
     */
    type: z.literal('scheduleContainerTimeout'),
    containerId: z.string(),
    /** Resolved, positive, finite whole-loop timeout in seconds (bounded at arm). */
    seconds: z.number(),
  }),
  z.object({
    type: z.literal('finishRun'),
    outcome: RunOutcomeSchema,
    reason: z.string().optional(),
    /** #1483 — the pipeline's output values; see `run.finished.outputs`. */
    outputs: z.record(z.string(), z.unknown()).optional(),
    outputErrors: z.record(z.string(), z.string()).optional(),
  }),
  z.object({
    /**
     * #5 S3 (#619) — "this run has PARKED on an external event, so record it
     * `waiting`." A driver-OWN command like `finishRun` (no executor — the pump
     * appends the durable `run.waiting{reason}` and folds it, running→waiting).
     * Emitted by `settle` when the walk reaches a fixpoint with the run
     * non-terminal, at least one node awaiting an external event, and NOTHING in
     * flight (no `ready`/`dispatched`/call-`waiting`/`retry_pending` node). The
     * reverse edge (waiting→running) rides the durable resolving event's own fold
     * (`timer.due`/`externalWait.*`/`run.resumed`), so it needs no counterpart
     * command. `ExecutorCommand` excludes it (Extract dispatchNode|startChild), so
     * forgetting the pump branch is a COMPILE error.
     */
    type: z.literal('parkRun'),
    reason: WaitingReasonSchema,
  }),
]);
export type EngineCommand = z.infer<typeof EngineCommandSchema>;

/** The pure reducer's return: the new state, commands to run, and diagnostics. */
export interface ReduceResult {
  state: RunState;
  commands: EngineCommand[];
  diagnostics: string[];
  /**
   * #1546 — the reasons on every skipped node this reduce reset or deleted,
   * keyed by state node id (a doc id, or a ForEach item's instance key). A loop
   * round or ForEach item that ends in the reduce that skipped one of its nodes
   * resets or deletes that node before the state is returned, so its reason
   * survives only here. A node skipped in an EARLIER reduce is included too; its
   * reason was readable then. One id reset twice in one reduce keeps the later
   * reason. Present only when non-empty. Not state: nothing persists or
   * re-folds it.
   */
  resetSkips?: Record<string, SkipReason>;
}
