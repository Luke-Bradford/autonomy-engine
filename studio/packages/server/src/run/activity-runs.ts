import {
  boundedJson,
  catalog,
  DEFAULT_RUN_CAPTURE,
  parseInstanceKey,
  TERMINAL_CONTAINER,
  TERMINAL_NODE,
  type ActivityRun,
  type ActivityRunGroup,
  type ActivityRunIteration,
  type ActivityRunIterationGroup,
  type ActivityRunsTruncated,
  type ContainerRunState,
  type ContainerRunStatus,
  type EngineEvent,
  type NodeRunStatus,
  type PipelineVersion,
  type ResolvedUserProperty,
  type RunState,
  webCallbackOutcome,
} from '@autonomy-studio/shared';
import type { Engine, SkipReason } from '@autonomy-studio/shared';
import { loggedCount, reusedIds } from './activity-counts.js';
import type { LoggedEngineEvent } from './events.js';

/**
 * #1484 OR35 M2/M3 — the run's ACTIVITY RUNS: one row per attempt of each
 * activity, per iteration of its container, as a pure projection of the event
 * log. `GET /api/runs/:id/activity-runs` serves it, adding the child runs' names.
 *
 * WHY THE REDUCER IS STEPPED, rather than the log read on its own. Three facts
 * live only in reducer state: which iteration a body node is in (a sequential
 * ForEach's `round`), whether an attempt ended without a result event of its own
 * (an abandoned or doomed attempt is flipped to `skipped`), and every skip (no
 * event records one). So this folds the log through the engine one event at a
 * time and reads the state on either side of each event.
 *
 * WHAT MAKES A ROW.
 * - An ATTEMPT is a row from the first event that names its `attemptId`. That is
 *   not always `node.dispatched`: If, Switch, Set variable and Fail are settled
 *   by the engine, Execute pipeline starts at `call.started`, a Wait at
 *   `timer.waitScheduled`, and a preflight failure is a bare `node.failed`. An
 *   attempt the reducer minted but nothing ever logged is not a row: it never ran.
 * - A SKIP is a row when a node turns `skipped` without an attempt in flight,
 *   seen as it happens and given the item it happened in. A skip the SAME reduce
 *   also resets (the event that ends a ForEach item or loop round resets the
 *   body) or deletes (a parallel item's instances) cannot be seen in any state,
 *   so it is inferred: when an item ends, every body node is terminal, and one
 *   with no row in that item was skipped. Its reason is the one the reducer
 *   returns beside the state, in `resetSkips` (#1546).
 * - What a rerun REUSED from the run it reran is a row, marked `reused`, with no
 *   times: it did not run here.
 * Containers are not rows. Each one the run reached is a GROUP (`projectGroups`
 * below), and every row says which container it sits in.
 *
 * HOW AN ATTEMPT SETTLES:
 * 1. An event about the attempt counts only if the attempt was the node's live
 *    one going in: the reducer ignores a stale result, and so does this.
 * 2. While the node's state still holds the attempt, the STATE is its status, so
 *    a success whose outputs broke the contract reads as the failure the engine
 *    made it. `retry_pending` reads as the `failure` it is.
 * 3. When the same reduce reset the node for the next item or deleted a parallel
 *    item's state, the result EVENT is the only record left, and it decides
 *    (`resultOf`).
 * 4. An attempt the engine abandoned with no event of its own (a loop's timeout,
 *    a doomed ForEach) is settled `skipped` when its node turns `skipped`, or
 *    when the reduce that skipped it also deleted its item (#1548).
 * 5. Anything else stays at the last status it had. On a cancelled run the page
 *    names that with the run's status.
 *
 * `attempt` counts POLICY retries within the item (`NodeRunState.retries`). An
 * operator's retry does not spend the policy, so its attempt keeps the number.
 */
export type ProjectedActivityRun = Omit<ActivityRun, 'childRun'>;

export interface ProjectedActivityRuns {
  rows: ProjectedActivityRun[];
  groups: ActivityRunGroup[];
}

/** #1600 C0c — the error an inactive activity marked Failed shows: why it failed. */
export const INACTIVE_FAILED_MESSAGE =
  'The activity is inactive and marked as Failed, so it did not run.';

/** How many runs' projections one server remembers (`routes/runs.ts`). */
export const ACTIVITY_RUNS_MEMO_LIMIT = 200;

type Doc = Pick<PipelineVersion, 'nodes' | 'containers'>;
type Container = Doc['containers'][number];

/** The node an event is about and the attempt it names, if it names one. */
function attemptOf(e: EngineEvent): { nodeId: string; attemptId: string } | null {
  switch (e.type) {
    case 'node.dispatched':
    case 'node.succeeded':
    case 'node.failed':
    case 'node.inactive':
    case 'condition.evaluated':
    case 'switch.evaluated':
    case 'variable.set':
    case 'variable.append':
    case 'timer.waitScheduled':
    case 'externalWait.created':
    case 'node.notReady':
    case 'node.recheckScheduled':
    case 'node.awaitingCallback':
      return { nodeId: e.nodeId, attemptId: e.attemptId };
    case 'call.started':
    case 'call.detached':
    case 'call.returned':
      return { nodeId: e.callNodeId, attemptId: e.attemptId };
    default:
      return null;
  }
}

/** The attempt an event SETTLES, and how, for when the state no longer says. */
function resultOf(
  e: EngineEvent,
): { attemptId: string; status: NodeRunStatus; error?: string } | null {
  switch (e.type) {
    // The engine settles If, Switch and Set variable on their own events, with
    // no `node.succeeded` after them.
    case 'node.succeeded':
    case 'call.detached':
    case 'condition.evaluated':
    case 'switch.evaluated':
    case 'variable.set':
    case 'variable.append':
      return { attemptId: e.attemptId, status: 'success' };
    case 'node.failed':
      return { attemptId: e.attemptId, status: 'failure' };
    case 'node.inactive':
      // #1600 C0c — a switched-off node settles on its recorded *Mark as*.
      return { attemptId: e.attemptId, status: e.markAs };
    case 'call.returned':
      return e.childOutcome === 'success'
        ? { attemptId: e.attemptId, status: 'success' }
        : {
            attemptId: e.attemptId,
            status: 'failure',
            // A refused spawn says why here, and has no child run to look at.
            error: e.reason ?? `the called pipeline's run ended ${e.childOutcome}`,
          };
    case 'timer.due':
      return { attemptId: e.previousAttemptId, status: 'success' };
    // #1600 C11c — a Web callback that reported a failure fails the attempt.
    case 'externalWait.completed':
      return callbackResult(e.previousAttemptId, e.reportedError);
    // #1600 C11c — a Web callback that came before the park settles on the arm.
    case 'externalWait.created':
      return e.arrived === undefined ? null : callbackResult(e.attemptId, e.arrived.reportedError);
    case 'externalWait.expired':
      return {
        attemptId: e.previousAttemptId,
        status: 'failure',
        error: 'the wait expired before it was completed',
      };
    case 'node.retryRequested':
      // An operator retried an attempt that had not finished; it ends here.
      return { attemptId: e.previousAttemptId, status: 'failure', error: e.reason };
    default:
      return null;
  }
}

/** #1600 C11c — a callback's attempt result, by the reducer's rule (`webCallbackOutcome`). */
function callbackResult(
  attemptId: string,
  reportedError: string | undefined,
): { attemptId: string; status: NodeRunStatus; error?: string } {
  const outcome = webCallbackOutcome({}, null, reportedError);
  return outcome.status === 'failure'
    ? { attemptId, status: 'failure', error: outcome.error }
    : { attemptId, status: 'success' };
}

/** A short label for a ForEach item: a scalar as text, or an object's `name`. */
function itemLabel(item: unknown): string | null {
  const MAX = 120;
  const cut = (s: string) => (s.length > MAX ? `${s.slice(0, MAX)}…` : s);
  if (typeof item === 'string') return cut(item);
  if (typeof item === 'number' || typeof item === 'boolean') return String(item);
  if (typeof item === 'object' && item !== null && !Array.isArray(item)) {
    const name = (item as Record<string, unknown>).name;
    if (typeof name === 'string') return cut(name);
  }
  return null;
}

function statedKind(payload: unknown): boolean {
  return typeof payload === 'object' && payload !== null && 'kind' in payload;
}

/** A row with nothing known yet but its key, node and status. */
function emptyRow(
  key: string,
  nodeId: string,
  status: NodeRunStatus,
  iteration: ActivityRunIteration | null,
): ProjectedActivityRun {
  return {
    key,
    nodeId,
    activityId: nodeId,
    containerId: null,
    attemptId: null,
    attempt: null,
    status,
    reused: false,
    inactive: false,
    startedAt: null,
    finishedAt: null,
    durationMs: null,
    iteration,
    branch: null,
    rowsRead: null,
    rowsWritten: null,
    bytesRead: null,
    bytesWritten: null,
    childRunId: null,
    error: null,
    skipReason: null,
    userProperties: null,
    waiting: null,
  };
}

/** Settles a row at `ts`. `timed` is false for a row the same event opened: an
 * If, a `fail` or a variable write has a time but no measured span, and #867's
 * "nothing timed it" is no duration, never a zero. */
function settleRow(row: ProjectedActivityRun, status: NodeRunStatus, ts: number, timed: boolean) {
  row.status = status;
  row.waiting = null;
  row.finishedAt = ts;
  row.durationMs =
    timed && row.startedAt !== null && ts >= row.startedAt ? ts - row.startedAt : null;
}

/** #1600 OR41 C7d — the Rows read column's outputs when the type declares none,
 * or is unknown (a log-basis row has no doc to name it): Copy's `rowsRead`. */
const DEFAULT_ROWS_READ_OUTPUTS: readonly string[] = ['rowsRead'];

/** The Rows read outputs of a doc node's type (`ActivityCatalogEntry.rowsReadOutputs`). */
function rowsReadOutputsOf(type: string | undefined): readonly string[] {
  return (
    (type === undefined ? undefined : catalog.get(type)?.rowsReadOutputs) ??
    DEFAULT_ROWS_READ_OUTPUTS
  );
}

/** The first of `names` that logged a count, or `null`. */
function firstLoggedCount(
  outputs: Readonly<Record<string, unknown>>,
  names: readonly string[],
): number | null {
  for (const name of names) {
    const count = loggedCount(outputs[name]);
    if (count !== null) return count;
  }
  return null;
}

/** What an event says about its attempt's row: the user properties a dispatch
 * resolved (on its failure, when it never dispatched), or an engine-evaluated
 * activity, a call or an inactive activity recorded on its own event (#1673), the branch an If or
 * Switch took, the child a call started, the counts a success logged, the error
 * a failure gave. The caller decides whether the row may still take it (rule 1). */
function fillDetail(
  row: ProjectedActivityRun,
  e: EngineEvent,
  payload: unknown,
  rowsReadOutputs: readonly string[] = DEFAULT_ROWS_READ_OUTPUTS,
): void {
  // #1673 — a row's first record is kept: a dispatched Web's later park and
  // success carry none and must not blank it, and a restart that re-emits a
  // call already started records a later resolution it must not replace.
  if ('userProperties' in e && e.userProperties !== undefined) {
    row.userProperties ??= e.userProperties;
  }
  switch (e.type) {
    case 'condition.evaluated':
    case 'switch.evaluated':
      row.branch = e.branch;
      return;
    case 'call.started':
    case 'call.detached':
    case 'call.returned':
      row.childRunId ??= e.childRunId;
      return;
    case 'node.succeeded':
      row.rowsRead = firstLoggedCount(e.outputs, rowsReadOutputs);
      row.rowsWritten = loggedCount(e.outputs.rowsWritten);
      row.bytesRead = loggedCount(e.outputs.bytesRead);
      row.bytesWritten = loggedCount(e.outputs.bytesWritten);
      return;
    case 'node.inactive':
      row.inactive = true;
      // #1600 C0c — no `node.failed` ever carries an error for it, so a run it
      // failed would otherwise name the activity and say nothing about why.
      if (e.markAs === 'failure') {
        row.error = {
          message: INACTIVE_FAILED_MESSAGE,
          kind: null,
          code: null,
          connectionId: null,
        };
      }
      return;
    case 'node.notReady':
      row.waiting = { reason: e.reason, nextCheckAt: null, giveUpAt: null };
      return;
    case 'node.recheckScheduled':
      if (row.waiting !== null) {
        row.waiting = { ...row.waiting, nextCheckAt: e.nextCheckAt, giveUpAt: e.giveUpAt };
      }
      return;
    case 'node.failed':
      row.error = {
        message: e.error,
        kind: statedKind(payload) ? e.kind : null,
        code: e.code ?? null,
        connectionId: e.connectionId ?? null,
      };
      return;
    default:
      return;
  }
}

/** A result's own reason, for a row no `node.failed` gave an error. */
function noteResultError(
  row: ProjectedActivityRun,
  result: NonNullable<ReturnType<typeof resultOf>>,
): void {
  if (result.error !== undefined && row.error === null) {
    row.error = { message: result.error, kind: null, code: null, connectionId: null };
  }
}

export function projectActivityRuns(
  doc: Doc,
  engine: Engine,
  log: readonly LoggedEngineEvent[],
  /** #1567 OR36 A4 — the owner's `runCapture.iterationItemMaxChars`. */
  itemMaxChars: number = DEFAULT_RUN_CAPTURE.iterationItemMaxChars,
): ProjectedActivityRuns {
  const docIds = new Set(doc.nodes.map((n) => n.id));
  const typeOf = new Map(doc.nodes.map((n) => [n.id, n.type]));
  const containerOf = new Map<string, Container>();
  for (const c of doc.containers) for (const child of c.children) containerOf.set(child, c);

  /** The doc node behind an event's node id: the EXACT id first, because a
   * sequential doc may legally hold a literal `x@2` (`instance-key.ts`). */
  const resolve = (nodeId: string): { activityId: string; itemIndex: number | null } => {
    if (docIds.has(nodeId)) return { activityId: nodeId, itemIndex: null };
    const parsed = parseInstanceKey(nodeId);
    return parsed === null
      ? { activityId: nodeId, itemIndex: null }
      : { activityId: parsed.docId, itemIndex: parsed.itemIndex };
  };

  const iterationOf = (nodeId: string, state: RunState): ActivityRunIteration | null => {
    const { activityId, itemIndex } = resolve(nodeId);
    const container = containerOf.get(activityId);
    if (container === undefined || container.kind === 'stage') return null;
    const cs = state.containers[container.id];
    // A parallel ForEach names the item in the key; a sequential one, and a
    // loop, are on their container's `round`.
    const index = itemIndex ?? cs?.round;
    if (index === undefined) return null;
    const items = container.kind === 'foreach' ? cs?.items : undefined;
    const has = items !== undefined && index < items.length;
    return {
      containerId: container.id,
      index,
      count: items?.length ?? null,
      item: has ? itemLabel(items[index]) : null,
      value: has ? (boundedJson(items[index], itemMaxChars) ?? null) : null,
    };
  };

  const placeOf = (nodeId: string) => {
    const { activityId } = resolve(nodeId);
    return { activityId, containerId: containerOf.get(activityId)?.id ?? null };
  };
  const blank = (
    key: string,
    nodeId: string,
    status: NodeRunStatus,
    iteration: ActivityRunIteration | null,
  ): ProjectedActivityRun => ({ ...emptyRow(key, nodeId, status, iteration), ...placeOf(nodeId) });

  const rows: ProjectedActivityRun[] = [];
  const byAttempt = new Map<string, ProjectedActivityRun>();
  const open = new Set<ProjectedActivityRun>();
  /** `nodeId|containerId|index` of every row in an iteration. */
  const inItem = new Set<string>();
  const itemKey = (nodeId: string, it: ActivityRunIteration) =>
    `${nodeId}|${it.containerId}|${it.index}`;
  const push = (row: ProjectedActivityRun) => {
    rows.push(row);
    if (row.iteration !== null) inItem.add(itemKey(row.nodeId, row.iteration));
  };
  const addSkip = (
    nodeId: string,
    iteration: ActivityRunIteration | null,
    skipReason: SkipReason | null,
  ) =>
    push({ ...blank(`skip:${nodeId}:${rows.length}`, nodeId, 'skipped', iteration), skipReason });
  const iterating = doc.containers.filter((c) => c.kind !== 'stage');
  const reused = reusedIds(
    doc,
    log.map((l) => l.event),
  );
  const groups = new Map<string, ActivityRunGroup>();

  /** Rows the event being projected opened. One it also settles (an If, a
   * `fail`, a variable write) has a time but no measured span: #867's "nothing
   * timed it" is no duration, never a zero. */
  const openedNow = new Set<ProjectedActivityRun>();
  const settle = (row: ProjectedActivityRun, status: NodeRunStatus, ts: number) => {
    settleRow(row, status, ts, !openedNow.has(row));
    open.delete(row);
  };
  /** Rule 2: the node's state, while it still holds the attempt. */
  const observe = (row: ProjectedActivityRun, status: NodeRunStatus, ts: number) => {
    if (status === 'retry_pending') settle(row, 'failure', ts);
    else if (TERMINAL_NODE.has(status)) settle(row, status, ts);
    else row.status = status;
  };

  /**
   * A container becomes a group the first time the state holds it past
   * `pending`. One reduce can take it pending → active → done (a ForEach with
   * no items exits as it enters), so the start and the end are read from the
   * same before/after pair:
   * - a container the rerun's `run.reseeded` copied is REUSED, with no times;
   * - one that went straight from pending to `skipped` never started: no times;
   * - nor did an inactive one (#1600 C0e), whatever its Mark as;
   * - otherwise it started at this event, and if it is now terminal it ended
   *   here too.
   */
  const trackGroups = (e: EngineEvent, ts: number, before: RunState, after: RunState) => {
    for (const c of doc.containers) {
      const now = after.containers[c.id];
      if (now === undefined || now.status === 'pending') continue;
      let group = groups.get(c.id);
      if (group === undefined) {
        const copied = e.type === 'run.reseeded' && reused.has(c.id);
        const unstarted =
          copied ||
          now.inactive === true ||
          ((before.containers[c.id] === undefined ||
            before.containers[c.id]?.status === 'pending') &&
            now.status === 'skipped');
        group = {
          containerId: c.id,
          kind: c.kind,
          status: now.status,
          reason: null,
          skipReason: null,
          reused: copied,
          inactive: now.inactive === true,
          startedAt: unstarted ? null : ts,
          finishedAt: null,
          durationMs: null,
          itemCount: null,
          iterations: [],
          userProperties: null,
          position: rows.length,
        };
        groups.set(c.id, group);
      }
      group.status = now.status;
      // #1673 — set once, as it entered (or was copied), and never changed.
      group.userProperties = now.userProperties ?? null;
      group.reason = now.reason ?? null;
      group.skipReason = now.skipReason ?? null;
      if (c.kind === 'foreach') group.itemCount = now.items?.length ?? null;
      if (
        group.startedAt !== null &&
        group.finishedAt === null &&
        TERMINAL_CONTAINER.has(now.status)
      ) {
        group.finishedAt = ts;
        group.durationMs = ts >= group.startedAt ? ts - group.startedAt : null;
      }
    }
  };

  let state = engine.seedState();
  /** #1673 — the last reseed's copied user properties, for the reused rows. */
  let copiedUserProperties: Record<string, ResolvedUserProperty[]> = {};
  for (const { event: e, ts, payload } of log) {
    openedNow.clear();
    if (e.type === 'run.reseeded') copiedUserProperties = e.copiedUserProperties ?? {};
    const before = state;
    const reduced = engine.reduce(before, e);
    state = reduced.state;

    if (state.containers !== before.containers) trackGroups(e, ts, before, state);

    // #1600 C8d — a Wait until's re-checks are ONE activity run, as ADF's
    // Validation is: the check a `node.recheckDue` starts carries on the row the
    // first check opened (its start, its status) instead of opening its own.
    if (e.type === 'node.recheckDue') {
      const row = byAttempt.get(e.previousAttemptId);
      const next = state.nodes[e.nodeId]?.currentAttemptId;
      if (row !== undefined && open.has(row) && next !== undefined && next !== row.attemptId) {
        row.attemptId = next;
        row.waiting = null;
        byAttempt.set(next, row);
      }
    }

    const ref = attemptOf(e);
    if (ref !== null && !byAttempt.has(ref.attemptId)) {
      // The node's policy retries so far in this iteration, read wherever the
      // state still holds this attempt (a parallel item's state can be gone
      // after the very event that completed it).
      const entry = [before.nodes[ref.nodeId], state.nodes[ref.nodeId]].find(
        (n) => n?.currentAttemptId === ref.attemptId,
      );
      const row: ProjectedActivityRun = {
        ...blank(ref.attemptId, ref.nodeId, 'dispatched', iterationOf(ref.nodeId, before)),
        attemptId: ref.attemptId,
        attempt: entry === undefined ? null : entry.retries + 1,
        startedAt: ts,
      };
      push(row);
      byAttempt.set(ref.attemptId, row);
      open.add(row);
      openedNow.add(row);
    }

    // What the event says about its attempt — only while it is the node's live
    // attempt and unsettled (rule 1), so a late or duplicate result the reducer
    // ignores cannot rewrite a settled row's error, counts or branch.
    const detail = (attemptId: string): ProjectedActivityRun | undefined => {
      const row = byAttempt.get(attemptId);
      return row !== undefined &&
        open.has(row) &&
        before.nodes[row.nodeId]?.currentAttemptId === attemptId
        ? row
        : undefined;
    };
    if (ref !== null) {
      const row = detail(ref.attemptId);
      if (row !== undefined)
        fillDetail(row, e, payload, rowsReadOutputsOf(typeOf.get(row.activityId)));
    }

    const result = resultOf(e);
    const subject = result?.attemptId ?? ref?.attemptId;
    const own = subject === undefined ? undefined : byAttempt.get(subject);
    if (
      own !== undefined &&
      open.has(own) &&
      before.nodes[own.nodeId]?.currentAttemptId === own.attemptId
    ) {
      if (result !== null) noteResultError(own, result);
      const entry = state.nodes[own.nodeId];
      if (entry?.currentAttemptId === own.attemptId) observe(own, entry.status, ts);
      else if (result !== null) settle(own, result.status, ts);
    }

    if (state.nodes !== before.nodes) {
      for (const [nodeId, entry] of Object.entries(state.nodes)) {
        if (entry.status !== 'skipped' || before.nodes[nodeId]?.status === 'skipped') continue;
        // #1600 C0c — an inactive node marked Skipped already has its row: the
        // `node.inactive` placeholder's, settled above.
        if (entry.inactive === true) continue;
        // Rule 4: an attempt in flight that the engine abandoned is that row.
        const live = before.nodes[nodeId]?.currentAttemptId ?? entry.currentAttemptId;
        const abandoned = live === undefined ? undefined : byAttempt.get(live);
        if (abandoned !== undefined && open.has(abandoned)) {
          settle(abandoned, 'skipped', ts);
          abandoned.skipReason = entry.skipReason ?? null;
        } else addSkip(nodeId, iterationOf(nodeId, before), entry.skipReason ?? null);
      }
      // A skip this reduce also reset or deleted: when an item ends, a body node
      // with no row in it was skipped, for the reason the reset cleared.
      const cleared = reduced.resetSkips;
      const reasonOf = (nodeId: string) =>
        cleared !== undefined && Object.hasOwn(cleared, nodeId) ? cleared[nodeId]! : null;
      const ended: string[] = [];
      for (const c of iterating) {
        // A rerun's reseed COPIES a container's round: none of it ended here (#1549).
        if (e.type === 'run.reseeded' && Object.hasOwn(e.copiedContainers, c.id)) continue;
        const was = before.containers[c.id];
        const now = state.containers[c.id];
        if (was !== undefined && now !== undefined && now.round > was.round)
          ended.push(...c.children);
      }
      for (const [nodeId, was] of Object.entries(before.nodes)) {
        if (state.nodes[nodeId] !== undefined || parseInstanceKey(nodeId) === null) continue;
        ended.push(nodeId);
        // Rule 4 for a deleted instance: an attempt row still open when the
        // reduce deleted its item (a doom that skipped it, then ended the item)
        // is that row (#1548).
        const abandoned =
          was.currentAttemptId === undefined ? undefined : byAttempt.get(was.currentAttemptId);
        if (abandoned !== undefined && open.has(abandoned)) {
          settle(abandoned, 'skipped', ts);
          abandoned.skipReason = reasonOf(nodeId);
        }
      }
      for (const nodeId of ended) {
        const iteration = iterationOf(nodeId, before);
        if (iteration !== null && !inItem.has(itemKey(nodeId, iteration)))
          addSkip(nodeId, iteration, reasonOf(nodeId));
      }
    }

    for (const row of open) {
      const entry = state.nodes[row.nodeId];
      if (entry?.currentAttemptId === row.attemptId) observe(row, entry.status, ts);
    }
  }

  const carried = doc.nodes
    .filter((n) => reused.has(n.id))
    .map((n) => ({
      ...blank(`reused:${n.id}`, n.id, 'success', null),
      reused: true,
      // #1669 — the fold carried a copied inactive node's flag from the reseed.
      inactive: state.nodes[n.id]?.inactive === true,
      userProperties: Object.hasOwn(copiedUserProperties, n.id)
        ? copiedUserProperties[n.id]!
        : null,
    }));
  // The carried rows lead, so every group made while stepping moves down past
  // them; a reused group leads with them.
  for (const group of groups.values()) {
    group.position = group.reused ? 0 : group.position + carried.length;
    const cs = state.containers[group.containerId];
    if (group.kind !== 'stage' && cs !== undefined) {
      group.iterations = iterationGroups(group.containerId, cs, rows);
    }
  }
  return {
    rows: [...carried, ...rows],
    groups: [...groups.values()].sort((a, b) => a.position - b.position),
  };
}

/**
 * #1673 — what a rerun's reused rows show: for each node the reseed copies, the
 * user properties on the source run's own last row for it. That is the row of
 * the attempt whose success was copied (a Wait until's re-checks share one row,
 * which keeps its first check's), or, for a node the source itself reused, the
 * copy its reused row carries. Nodes with none are left out.
 */
export function copiedUserPropertiesOf(
  sourceRows: readonly ProjectedActivityRun[],
  frontier: readonly string[],
): Record<string, ResolvedUserProperty[]> {
  const last = new Map<string, ResolvedUserProperty[] | null>();
  for (const row of sourceRows) last.set(row.nodeId, row.userProperties);
  return Object.fromEntries(
    frontier.flatMap((id) => {
      const props = last.get(id);
      return props === undefined || props === null ? [] : [[id, props] as const];
    }),
  );
}

/**
 * #1557 — the activity runs of a run whose version no longer resolves (deleted,
 * or present but no longer parsing). With no doc there is no engine to step, so
 * this reads the log alone, and says less:
 * - a row per attempt, from the first event naming it, settled by the first
 *   result for it; a later result for the same attempt changes nothing;
 * - no containers, iterations or skips (no event records a skip), and no
 *   `attempt` number (policy retries are counted in reducer state);
 * - `activityId` is the id the events carry: a parallel ForEach's instance key
 *   (`w@2`) cannot be told from a literal doc id without the doc;
 * - a status the reducer corrected after the event (rule 2: a success whose
 *   outputs broke the contract) reads as logged, and a result the reducer would
 *   have ignored as stale (rule 1: for an attempt no longer the node's live one)
 *   settles its row all the same;
 * - the rows a rerun reused are the reseed's top-level frontier; a copied
 *   container's activities are not listed.
 * An attempt still open when the run finished was abandoned without an event
 * of its own (rule 4: F1b's drain means nothing is still running then), so it
 * reads `skipped`, with no reason, except on a cancelled run, which the page
 * names as such.
 *
 * Reused rows come from the last `run.reseeded`'s frontier directly, not from
 * `reusedIds`: with no containers to expand, that would add each copied
 * container's own id, and a container is never a row.
 */
export function projectActivityRunsFromLog(
  log: readonly LoggedEngineEvent[],
): ProjectedActivityRuns {
  const rows: ProjectedActivityRun[] = [];
  const byAttempt = new Map<string, ProjectedActivityRun>();
  const open = new Set<ProjectedActivityRun>();
  let frontier: readonly string[] = [];
  let copiedInactive: ReadonlySet<string> = new Set();
  let copiedUserProperties: Record<string, ResolvedUserProperty[]> = {};
  /** #1600 C8d — a Wait until's row, by node, awaiting its next check's attempt. */
  const rechecks = new Map<string, ProjectedActivityRun>();
  for (const { event: e, ts, payload } of log) {
    if (e.type === 'run.reseeded') {
      frontier = e.frontier;
      // Trusted as logged, like `frontier`: this path has no doc to apply the
      // reducer's "inactive in the pinned version" guard against (#1669).
      copiedInactive = new Set(e.copiedInactive);
      copiedUserProperties = e.copiedUserProperties ?? {};
    }
    if (e.type === 'node.recheckDue') {
      const row = byAttempt.get(e.previousAttemptId);
      if (row !== undefined && open.has(row)) rechecks.set(e.nodeId, row);
    }
    const ref = attemptOf(e);
    // The check a `node.recheckDue` started carries on its first check's row,
    // as in `projectActivityRuns`.
    const carried = ref === null ? undefined : rechecks.get(ref.nodeId);
    if (ref !== null && carried !== undefined && !byAttempt.has(ref.attemptId)) {
      rechecks.delete(ref.nodeId);
      carried.attemptId = ref.attemptId;
      carried.waiting = null;
      byAttempt.set(ref.attemptId, carried);
    }
    let opened: ProjectedActivityRun | undefined;
    if (ref !== null && !byAttempt.has(ref.attemptId)) {
      opened = {
        ...emptyRow(ref.attemptId, ref.nodeId, 'dispatched', null),
        attemptId: ref.attemptId,
        startedAt: ts,
      };
      rows.push(opened);
      byAttempt.set(ref.attemptId, opened);
      open.add(opened);
    }
    if (ref !== null) {
      const row = byAttempt.get(ref.attemptId)!;
      if (open.has(row)) fillDetail(row, e, payload);
    }
    const result = resultOf(e);
    const own = result === null ? undefined : byAttempt.get(result.attemptId);
    if (result !== null && own !== undefined && open.has(own)) {
      noteResultError(own, result);
      settleRow(own, result.status, ts, own !== opened);
      open.delete(own);
    }
    if (e.type === 'run.finished' && e.outcome !== 'cancelled') {
      for (const row of open) row.status = 'skipped';
      open.clear();
    }
  }
  const reusedRows = frontier.map((id) => ({
    ...emptyRow(`reused:${id}`, id, 'success', null),
    reused: true,
    inactive: copiedInactive.has(id),
    userProperties: Object.hasOwn(copiedUserProperties, id) ? copiedUserProperties[id]! : null,
  }));
  return { rows: [...reusedRows, ...rows], groups: [] };
}

/**
 * The status of a ForEach item or a loop round, from what the engine recorded
 * about the container rather than from its rows: a failure the body handled
 * still completes the item, and a round cut short by a timeout leaves its live
 * rows `skipped`, which a tally would read as a clean finish.
 * - A ForEach item with a result completed. So did every loop round, and every
 *   sequential item, before the current one: the engine only moves on after a
 *   clean one.
 * - An item a parallel ForEach's doom cut short reads `skipped`, unless one of
 *   its own attempts failed while it drained: then it failed, as its row says.
 * - Any other item or round reads as its container does: still `active` while
 *   the container is, and otherwise the way it ended (the blamed item, the
 *   loop's last round).
 */
function iterationStatus(
  cs: ContainerRunState,
  index: number,
  failedHere: boolean,
): ContainerRunStatus {
  const result = cs.results?.[index];
  if (result !== undefined && result !== null) return 'success';
  if (cs.nextItem === undefined && index < cs.round) return 'success';
  if (cs.doomed !== undefined && parseInstanceKey(cs.doomed.blame)?.itemIndex !== index) {
    const cut = cs.doomed.flipped.some((k) => parseInstanceKey(k)?.itemIndex === index);
    if (cut) return failedHere ? 'failure' : 'skipped';
  }
  return cs.status;
}

/** One group per item or round that has rows, in index order. */
function iterationGroups(
  containerId: string,
  cs: ContainerRunState,
  rows: readonly ProjectedActivityRun[],
): ActivityRunIterationGroup[] {
  const byIndex = new Map<number, ProjectedActivityRun[]>();
  for (const row of rows) {
    if (row.iteration?.containerId !== containerId) continue;
    const list = byIndex.get(row.iteration.index) ?? [];
    list.push(row);
    byIndex.set(row.iteration.index, list);
  }
  return [...byIndex.entries()]
    .sort(([a], [b]) => a - b)
    .map(([index, list]) => {
      const first = list[0]!.iteration!;
      const starts = list.flatMap((r) => (r.startedAt === null ? [] : [r.startedAt]));
      const ends = list.flatMap((r) => (r.finishedAt === null ? [] : [r.finishedAt]));
      const startedAt = starts.length === 0 ? null : starts.reduce((a, b) => Math.min(a, b));
      // A skip has no times of its own, so "settled" is every row terminal,
      // and the end is the latest end among the rows that have one.
      const settled = list.every((r) => TERMINAL_NODE.has(r.status));
      const finishedAt = settled && ends.length > 0 ? ends.reduce((a, b) => Math.max(a, b)) : null;
      return {
        index,
        count: first.count,
        item: first.item,
        status: iterationStatus(
          cs,
          index,
          list.some((r) => r.status === 'failure'),
        ),
        startedAt,
        finishedAt,
        durationMs:
          startedAt !== null && finishedAt !== null && finishedAt >= startedAt
            ? finishedAt - startedAt
            : null,
      };
    });
}

/** #1540 — the most activity-run rows one response carries. Past it, whole
 * iterations are left out (`boundActivityRuns`). */
export const ACTIVITY_RUNS_ROW_LIMIT = 2_000;

/** #1540 — the most iterations one read may ask for by name. */
export const ACTIVITY_RUNS_EXPAND_LIMIT = 50;

/** One iteration of a container, as a read names it. */
export interface IterationRef {
  containerId: string;
  index: number;
}

/**
 * #1540 — bound a run's rows for the wire. A ForEach over thousands of items has
 * one row per item per body node, so the response grew with the run.
 *
 * Within `limit` nothing changes. Past it, only whole iterations are left out
 * (half an item would mislead), in this order of keeping: rows in no iteration
 * (always), iterations named in `expand` (always, even past the limit: the
 * operator opened them), iterations with a failed or unsettled row, then the
 * rest in the order they ran, until the limit. What was left out is named in
 * `truncated`, never silent. The projection itself is untouched (it is
 * memoised whole); each group's `position` is remapped to the rows kept.
 */
export function boundActivityRuns<R extends Pick<ActivityRun, 'status' | 'iteration'>>(
  rows: readonly R[],
  groups: readonly ActivityRunGroup[],
  expand: readonly IterationRef[] = [],
  limit: number = ACTIVITY_RUNS_ROW_LIMIT,
): { rows: R[]; groups: ActivityRunGroup[]; truncated: ActivityRunsTruncated | null } {
  if (rows.length <= limit) return { rows: [...rows], groups: [...groups], truncated: null };

  const keyOf = (containerId: string, index: number) => `${containerId}\n${index}`;
  const sizes = new Map<string, number>();
  const attention = new Set<string>();
  let kept = 0;
  for (const row of rows) {
    if (row.iteration === null) {
      kept += 1;
      continue;
    }
    const key = keyOf(row.iteration.containerId, row.iteration.index);
    sizes.set(key, (sizes.get(key) ?? 0) + 1);
    if (row.status !== 'success' && row.status !== 'skipped') attention.add(key);
  }
  const keep = new Set<string>();
  const take = (key: string, force: boolean) => {
    const size = sizes.get(key);
    if (size === undefined || keep.has(key)) return;
    if (!force && kept + size > limit) return;
    keep.add(key);
    kept += size;
  };
  for (const ref of expand) take(keyOf(ref.containerId, ref.index), true);
  for (const key of sizes.keys()) if (attention.has(key)) take(key, false);
  for (const key of sizes.keys()) take(key, false);

  const out: R[] = [];
  const keptBefore: number[] = [];
  const omitted = new Map<string, Set<number>>();
  rows.forEach((row) => {
    keptBefore.push(out.length);
    if (row.iteration === null || keep.has(keyOf(row.iteration.containerId, row.iteration.index))) {
      out.push(row);
      return;
    }
    const set = omitted.get(row.iteration.containerId) ?? new Set<number>();
    set.add(row.iteration.index);
    omitted.set(row.iteration.containerId, set);
  });
  keptBefore.push(out.length);
  return {
    rows: out,
    groups: groups.map((g) => ({ ...g, position: keptBefore[g.position] ?? out.length })),
    truncated: {
      total: rows.length,
      shown: out.length,
      omitted: [...omitted].map(([containerId, set]) => ({
        containerId,
        indexes: [...set].sort((a, b) => a - b),
      })),
    },
  };
}
