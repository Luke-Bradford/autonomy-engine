import { z } from 'zod';
import {
  ContainerRunStatusSchema,
  DispatchInputSchema,
  FailureKindSchema,
  NodeRunStatusSchema,
  ResolvedUserPropertySchema,
  SkipReasonSchema,
} from '../engine/types.js';
import { ContainerKindSchema } from './pipeline.js';
import { RunStatusSchema } from './run.js';

/**
 * #1484 OR35 M2/M3 — one ACTIVITY RUN: a single attempt of one activity, in one
 * iteration of its container, as `GET /api/runs/:id/activity-runs` projects it
 * from the run's event log (`server/src/run/activity-runs.ts`).
 *
 * The status is the REDUCER's vocabulary (`NodeRunStatus`), so the page names it
 * with the same words the graph uses (`nodeStatus.ts`). An
 * attempt that failed and is being retried reads `failure`: that attempt did
 * fail, and the retry is its own row.
 *
 * Names are not here. Naming an activity is the web layer's job
 * (`activityLabel.ts`), so a row carries ids and the page labels them from the
 * version that ran.
 */

/** Which iteration of its container an attempt ran in. */
export const ActivityRunIterationSchema = z.object({
  /** The ForEach or Until loop the activity sits in. */
  containerId: z.string(),
  /** 0-based. The page shows it 1-based. */
  index: z.number().int().nonnegative(),
  /** How many items a ForEach had; `null` for a loop, whose count is open. */
  count: z.number().int().nonnegative().nullable(),
  /** The item, when it reads as a short label (a scalar, or an object's
   * `name`); `null` otherwise. */
  item: z.string().nullable(),
  /**
   * #1567 OR36 A4 — the WHOLE item as JSON text, cut at the workspace's
   * `runCapture.iterationItemMaxChars` (`truncated` and the whole length say
   * so); `null` for a loop round, which has no item. Optional so a reader of an
   * older response still parses it.
   */
  value: DispatchInputSchema.nullable().optional(),
});
export type ActivityRunIteration = z.infer<typeof ActivityRunIterationSchema>;

/** The run an Execute pipeline attempt called, when it exists and is the
 * caller's. */
export const ActivityRunChildSchema = z.object({
  id: z.string(),
  pipelineName: z.string().nullable(),
  status: RunStatusSchema,
  /** The child's own row stamps, so the page can say how long it took. Not a
   * `durationMs`: the row's stamps already fix it, and a running child's would
   * be stale the moment it was sent (`RunSchema`'s duration rule). A `queued`
   * child's `startedAt` is its enqueue placeholder (`runStartIsReal`). */
  startedAt: z.number().int(),
  finishedAt: z.number().int().nullable(),
});
export type ActivityRunChild = z.infer<typeof ActivityRunChildSchema>;

export const ActivityRunErrorSchema = z.object({
  message: z.string(),
  /** `null` when the log did not state a kind: old `node.failed` rows parse
   * with a default of `permanent`, which would be a claim the log never made. */
  kind: FailureKindSchema.nullable(),
  /** The adapter's finer reason (`rate_limit`), when it gave one. */
  code: z.string().nullable(),
  connectionId: z.string().nullable(),
});
export type ActivityRunError = z.infer<typeof ActivityRunErrorSchema>;

const count = z.number().int().nonnegative().nullable();

/** #1746 — why a Wait until is parked on its re-check timer. */
export const ActivityRunWaitingSchema = z.object({
  /** What the last check found unmet, e.g. `'in/a.csv' is 2 bytes, waiting for 4`. */
  reason: z.string(),
  /** Epoch ms of the next check; `null` until the alarm is armed. */
  nextCheckAt: z.number().int().nullable(),
  /** Epoch ms the wait gives up at; `null` until the first alarm fixes it. */
  giveUpAt: z.number().int().nullable(),
});
export type ActivityRunWaiting = z.infer<typeof ActivityRunWaitingSchema>;

export const ActivityRunSchema = z.object({
  /** Unique within the response: the attempt id, or a synthetic key for a row
   * that had no attempt (a skip, or an activity a rerun reused). */
  key: z.string(),
  /** The id the events carry: the doc node id, or a parallel ForEach's
   * per-item instance key (`w@2`). */
  nodeId: z.string(),
  /** The doc node id in the version that ran. */
  activityId: z.string(),
  /** The container (ForEach, Until or Stage) the activity sits in, if any. For a
   * row in an iteration it is the iteration's `containerId`. */
  containerId: z.string().nullable(),
  attemptId: z.string().nullable(),
  /** 1-based, counting policy retries within this iteration. */
  attempt: z.number().int().positive().nullable(),
  status: NodeRunStatusSchema,
  /** Carried over from the run this one reran, not executed here. */
  reused: z.boolean(),
  /** #1600 OR41 C0c — the activity is switched off: it never ran, and `status`
   * is its *Mark as* outcome, recorded by a `node.inactive` placeholder. */
  inactive: z.boolean(),
  /** Epoch ms of the first logged event of the attempt. */
  startedAt: z.number().int().nullable(),
  /** Epoch ms of the event that settled it; `null` while it is unsettled. */
  finishedAt: z.number().int().nullable(),
  durationMs: count,
  iteration: ActivityRunIterationSchema.nullable(),
  /** The branch an If or Switch took. */
  branch: z.string().nullable(),
  rowsRead: count,
  rowsWritten: count,
  bytesRead: count,
  bytesWritten: count,
  childRunId: z.string().nullable(),
  childRun: ActivityRunChildSchema.nullable(),
  error: ActivityRunErrorSchema.nullable(),
  /** Why it was skipped, as the reducer recorded it; `null` on every other
   * status. A skip the reset that ends a ForEach item or loop round cleared
   * reads its reason from the reducer's `resetSkips` (#1546). */
  skipReason: SkipReasonSchema.nullable(),
  /** #1600 OR41 C0d — the user properties this attempt recorded, from the
   * first event of its that carries them (`RecordedUserPropertiesSchema` names
   * which, #1673), which the grid shows as columns; `null` for an attempt with
   * none. A row a rerun reused shows the ones the source recorded for the work
   * it copied (`run.reseeded.copiedUserProperties`), and `null` when it
   * recorded none or the row is a copied container's child. */
  userProperties: z.array(ResolvedUserPropertySchema).nullable(),
  /** #1746 — a Wait until parked on a re-check: its last not-ready reason and
   * the times of the next check and the give-up. `null` on every other row, and
   * once the row settles. */
  waiting: ActivityRunWaitingSchema.nullable(),
});
export type ActivityRun = z.infer<typeof ActivityRunSchema>;

/**
 * #1484 OR35 M2 — one iteration of a ForEach or Until: the item or round, and
 * how it ended. The status is the ENGINE's account, not a tally of its rows: a
 * failure the body handled still completes the item, and a round a timeout cut
 * short is not a success because its live rows were skipped.
 */
export const ActivityRunIterationGroupSchema = z.object({
  /** 0-based. The page shows it 1-based. */
  index: z.number().int().nonnegative(),
  /** As on `ActivityRunIteration`. */
  count: z.number().int().nonnegative().nullable(),
  item: z.string().nullable(),
  status: ContainerRunStatusSchema,
  /** The earliest start and the latest end of its rows; `finishedAt` is `null`
   * until every row in it has settled. */
  startedAt: z.number().int().nullable(),
  finishedAt: z.number().int().nullable(),
  durationMs: count,
});
export type ActivityRunIterationGroup = z.infer<typeof ActivityRunIterationGroupSchema>;

/**
 * #1484 OR35 M2 — a container of the run, the group its activities' rows sit
 * under. A container the run never reached is not a group, as an activity that
 * never ran is not a row.
 */
export const ActivityRunGroupSchema = z.object({
  containerId: z.string(),
  kind: ContainerKindSchema,
  status: ContainerRunStatusSchema,
  /** Why it ended (`timeout`, `child_failed:w@2`, …), as the engine said. */
  reason: z.string().nullable(),
  /** Why it was skipped (by its outer edges); `null` unless it was. */
  skipReason: SkipReasonSchema.nullable(),
  /** Carried over from the run this one reran, not executed here. */
  reused: z.boolean(),
  /** #1600 C0e — switched off: it never entered, and `status` is its *Mark as*
   * outcome. Its body has no rows. */
  inactive: z.boolean(),
  /** Epoch ms of the event that started it; `null` when it never started (it
   * was skipped or is inactive) or was reused. */
  startedAt: z.number().int().nullable(),
  finishedAt: z.number().int().nullable(),
  durationMs: count,
  /** A ForEach's item count, once it has resolved its items; `null` for an
   * Until or a Stage. */
  itemCount: count,
  /** One per item or round that ran, in index order; empty for a Stage. */
  iterations: z.array(ActivityRunIterationGroupSchema),
  /** #1673 — the user properties it resolved as it entered (literals only when
   * inactive; a reused one's are the source run's), which the grid shows in the
   * same columns as its rows'; `null` when it has none or never entered. */
  userProperties: z.array(ResolvedUserPropertySchema).nullable(),
  /** Where it sits among `rows`: the index of the first row logged after it
   * started (or was skipped or reused). Its own rows all come later, and the
   * page shows them together under it, so a row that ran beside the container
   * (a parallel branch) is listed after the whole group, not between its rows. */
  position: z.number().int().nonnegative(),
});
export type ActivityRunGroup = z.infer<typeof ActivityRunGroupSchema>;

/**
 * #1557 — what the rows were projected from. `version`: the run's log stepped
 * through the engine built from the version that ran, the full account. `log`:
 * that version no longer resolves (deleted, or present but no longer parsing),
 * so the rows come from the log alone, with no containers, iterations, skips or
 * retry numbers, and each status as the log recorded it. Required, never
 * defaulted: a reader must not mistake the partial account for the full one.
 */
export const ActivityRunsBasisSchema = z.enum(['version', 'log']);
export type ActivityRunsBasis = z.infer<typeof ActivityRunsBasisSchema>;

/**
 * #1540 — what a bounded response left out. A run with thousands of ForEach
 * items has one row per item per body node, so past the server's row cap whole
 * iterations are left out of `rows` (their group lines stay). `omitted` names
 * them, and a read that asks for an iteration (`?iteration=<containerId>:<index>`)
 * gets its rows whatever the cap.
 */
export const ActivityRunsTruncatedSchema = z.object({
  /** Rows the run has. */
  total: z.number().int().nonnegative(),
  /** Rows in this response. */
  shown: z.number().int().nonnegative(),
  /** The iterations whose rows were left out, per container. */
  omitted: z.array(
    z.object({
      containerId: z.string(),
      indexes: z.array(z.number().int().nonnegative()),
    }),
  ),
});
export type ActivityRunsTruncated = z.infer<typeof ActivityRunsTruncatedSchema>;

export const ActivityRunsResponseSchema = z.object({
  runId: z.string(),
  basis: ActivityRunsBasisSchema,
  rows: z.array(ActivityRunSchema),
  groups: z.array(ActivityRunGroupSchema),
  /** `null` when every row is here. Optional so a reader of an older response
   * still parses it. */
  truncated: ActivityRunsTruncatedSchema.nullable().optional(),
});
export type ActivityRunsResponse = z.infer<typeof ActivityRunsResponseSchema>;
