import { z } from 'zod';
import {
  ActivityRunsResponseSchema,
  type ActivityRunsResponse,
  RUN_PAGE_SIZES,
  type RunPageSize,
  PendingExternalWaitListSchema,
  FireResultSchema,
  RerunAcceptedSchema,
  RerunFromActivityRequestSchema,
  RerunRequestSchema,
  RunAnnotationsResponseSchema,
  RunCancelAcceptedSchema,
  RunDetailSchema,
  RunDiagnosticSchema,
  RunSchema,
  RunSummaryPageSchema,
  RUNS_EXPORT_TRUNCATED_HEADER,
  RunEventSchema,
  type CompleteExternalWaitBody,
  type PendingExternalWait,
  type FireResult,
  type RerunAccepted,
  type RunCancelAccepted,
  type Run,
  type RunDiagnostic,
  type RunSortDir,
  type RunSortKey,
  type RunDetail,
  type RunEvent,
  type RunSummaryPage,
  type RunSince,
  type RunStatus,
} from '@autonomy-studio/shared';
import { apiFetch, apiFetchFile } from './client';
import { pageQuery } from './pagination';

/**
 * How many runs one page holds unless the caller says otherwise: the smallest
 * of the grid's sizes (`RUN_PAGE_SIZES`). The runs grid passes the viewer's own
 * choice (#1484, `uiStore.runsPageSize`, whose default is this same entry);
 * this is the default for `listRuns`' other callers. A run row is scanned
 * rather than read — an operator looking for "the failure this morning" wants a
 * screenful of history, not a paragraph. Exported so the tests and the e2e spec
 * assert against the real value instead of re-literalling it.
 */
export const RUNS_PAGE_SIZE: RunPageSize = RUN_PAGE_SIZES[0];
const RunEventListSchema = z.array(RunEventSchema);
/* Declared HERE rather than in the shared package, following `RunEventListSchema`
   two lines up: this is a client-side parse of a run sub-resource, and the server
   route is already held to the element schema by `listRunDiagnostics`, which
   returns `RunDiagnosticSchema.parse`d rows. A shared list alias would add a
   package export with exactly one caller. (`PendingExternalWaitListSchema` is
   shared for the opposite reason — the route `satisfies` it, so it is a contract
   both sides are held to rather than a client assertion.) */
const RunDiagnosticListSchema = z.array(RunDiagnosticSchema);

/**
 * The run model the P6 live monitor sits on: a list, one run, its append-only
 * event log — and two writes.
 *
 * This client was read-only until the rerun action landed, and its docblock said
 * so. That is no longer true, so it does not say so: `rerunFromFailed` below
 * starts a new run. The narrower claim it replaces still holds and is the one
 * that matters — there is no `POST /api/runs`, so a run is never created from
 * WHOLE CLOTH here. Every run still originates in the engine/scheduler; a rerun
 * asks the server to resume an existing failed one, which is a different act
 * from authoring a run.
 *
 * #901 added the SECOND write, `completeExternalWait`, and it is the same kind of
 * act: it settles a wait the run is already parked on. So the invariant above is
 * the durable one — both writes RESUME an existing run, neither authors one — and
 * a future third write should be held to it rather than to a count.
 *
 * The live tail (`useRunStream`) rides the WebSocket beside these; the REST
 * replay here is what a page loads first, before (or without) tailing. Every
 * READ response is parsed through the SAME shared schema the server validates
 * against — a contract check, not a formality.
 */

/**
 * U26 — the filter axes `GET /api/runs` accepts from the Monitor. Every one is
 * OPTIONAL and every one only NARROWS: the owner scope is applied server-side
 * from the principal and is not expressible here, so no combination of these can
 * widen the list past the caller's own runs.
 *
 * `since` is a RELATIVE window (`24h`), not an epoch, and the server resolves it
 * against its own clock — the same clock that stamped `started_at`. Resolving it
 * here would offset the window by whatever this browser's clock skew is, and
 * would bake a moment into any shared link.
 *
 * `rerunOf` is NOT one of the Monitor's filter axes — no control on the runs
 * list sets it. It is the run detail page's lineage axis (RS6, `RerunHistory`):
 * "the reruns of THIS run", answered by the server's indexed `?rerunOf=` filter.
 */
export interface ListRunsQuery {
  status?: RunStatus;
  pipelineId?: string;
  triggerId?: string;
  since?: RunSince;
  /** U26 — exact match on the annotations of the version each run BOUND. */
  annotation?: string;
  rerunOf?: string;
  /** #1484 — a canonical comma list of triggered-by kinds (`canonicalKindParam`). */
  kind?: string;
  /** #1484 — the search box. */
  q?: string;
  /** #1484 — absolute epoch-ms bounds on the start time, `from` inclusive and
   * `to` exclusive (`dayRangeBounds`). Strings because they go straight to the
   * query string. */
  from?: string;
  to?: string;
  /** #1484 — the grid's sort (`RunSortKeySchema`/`RunSortDirSchema`); absent is
   * newest first. The page omits the default and always sends `dir` otherwise. */
  sort?: RunSortKey;
  dir?: RunSortDir;
  /** #1484 — also return the page's `descendants`, the runs its runs called
   * ("Include child runs"). Not a filter: the page is the same either way. */
  includeChildren?: 'true';
}

/**
 * Owner-scoped PAGE of runs, newest-first by default — an order the server
 * genuinely imposes (`started_at DESC, id DESC`); #1484's `sort`/`dir` ask it for
 * another, still server-side. It did not always: `listRuns` once
 * issued no `ORDER BY` at all, so an earlier version of this docblock described
 * SQLite's incidental row order as if it were a promise.
 *
 * PAGED since #1083, and this was the last list route returning an unbounded
 * body. Runs have no retention policy, so the response grew for the life of the
 * workspace and never fell — the same property that made the audit log #1076,
 * but over rows that each carry a joined pipeline/trigger summary and an
 * aggregated cost. `RunsPage` consumes this through `usePagedList`.
 *
 * The tie-break is `id`, and it USED to be `rowid` (insert order, so
 * chronological). `listRunSummariesPage`'s docblock owns that argument; the
 * short version is that the order is now also a CURSOR the client replays, and
 * an implicit rowid is not stable across `VACUUM`. Two runs stamped in the same
 * millisecond therefore read back in stable-but-arbitrary order rather than
 * creation order.
 *
 * Unlike the audit wrapper's `order`, this list's cursor NAMES the sort that
 * minted it (#1484), and the server refuses it with a 400 under any other — so
 * a fetcher must send the same `sort`/`dir` on every page of a walk, which
 * `RunsPage`'s memoised fetcher does by construction.
 *
 * R2 — each element is a `RunSummary`, the run row PLUS the pipeline name +
 * version number and trigger name the list renders. Strictly additive over
 * `Run`, so this is a widening, not a breaking change.
 *
 * `pageSize` defaults to `RUNS_PAGE_SIZE` and exists so a caller showing FEWER
 * runs asks for fewer, rather than fetching a reader's screenful and slicing
 * (#1085, the Home hub's five). That is not a per-caller preference: the server
 * aggregates metered-event costs for the rows it returns
 * (`repo/runs.ts::listRunSummariesPage`), so an over-fetch costs a page-sized
 * join plus a page-sized cost aggregation to render five — and Home is the router's
 * CATCH-ALL, so every stray URL would pay it. One reader, parameterised; a
 * second runs reader is what #1083 exists to prevent.
 */
export function listRuns(
  filters: ListRunsQuery = {},
  cursor?: string,
  signal?: AbortSignal,
  pageSize: number = RUNS_PAGE_SIZE,
): Promise<RunSummaryPage> {
  // Only SET axes reach the wire. An empty-string param is not "no filter" to
  // the server — `pipelineId`/`triggerId` are `min(1)`, so `?pipelineId=` is a
  // 400, and `since`/`status` are closed enums that refuse it too. This loop
  // survives #1083 rather than collapsing into `pageQuery`'s `extra` argument
  // directly: `extra` is `Record<string, string>` and these fields are optional,
  // so handing it `filters` would both fail to typecheck and put `?pipelineId=`
  // back on the wire.
  return apiFetch(`/api/runs${pageQuery(cursor, setAxes(filters), pageSize)}`, {
    schema: RunSummaryPageSchema,
    signal,
  });
}

/** The axes of `filters` that are SET, as query params — `listRuns`'s rule. */
function setAxes(filters: ListRunsQuery): Record<string, string> {
  const extra: Record<string, string> = {};
  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined && value !== '') extra[key] = value;
  }
  return extra;
}

/**
 * #1484 OR35 M1 — every run `filters` match, as the server's CSV BYTES
 * (`GET /api/runs/export.csv`), in the order `filters.sort`/`dir` ask for.
 *
 * `truncated` is the cap the server stopped at when more runs matched, or
 * `null` when the file holds them all — read from
 * `RUNS_EXPORT_TRUNCATED_HEADER`, so the page never states a cap of its own.
 * `includeChildren` is not sent: it is how the grid draws, not which runs match.
 */
export async function exportRunsCsv(
  filters: ListRunsQuery,
  signal?: AbortSignal,
): Promise<{ file: Blob; truncated: number | null }> {
  const axes: ListRunsQuery = { ...filters };
  delete axes.includeChildren;
  const params = new URLSearchParams(setAxes(axes)).toString();
  const query = params === '' ? '' : `?${params}`;
  const { file, headers } = await apiFetchFile(`/api/runs/export.csv${query}`, { signal });
  const cap = Number(headers.get(RUNS_EXPORT_TRUNCATED_HEADER));
  return { file, truncated: Number.isInteger(cap) && cap > 0 ? cap : null };
}

/**
 * U26 — the annotation filter's options (`GET /api/runs/annotations`): each
 * distinct annotation on a version one of the caller's runs is bound to, sorted.
 */
export async function listRunAnnotations(signal?: AbortSignal): Promise<string[]> {
  const { items } = await apiFetch('/api/runs/annotations', {
    schema: RunAnnotationsResponseSchema,
    signal,
  });
  return items;
}

/** One run by id (`GET /api/runs/:id`); 404 → `ApiError(404)`. */
export function getRun(id: string, signal?: AbortSignal): Promise<Run> {
  return apiFetch(`/api/runs/${encodeURIComponent(id)}`, { schema: RunSchema, signal });
}

/**
 * R1 — a run WITH the immutable version doc it is bound to, in one call
 * (`GET /api/runs/:id/detail`). The monitor's node-state overlay needs the doc
 * to fold `projectRunState`; a `Run` alone carries only `pipelineVersionId`, and
 * the version routes are pipeline-scoped. 404 → `ApiError(404)`, same as `getRun`.
 */
export function getRunDetail(id: string, signal?: AbortSignal): Promise<RunDetail> {
  return apiFetch(`/api/runs/${encodeURIComponent(id)}/detail`, {
    schema: RunDetailSchema,
    signal,
  });
}

/**
 * #1484 OR35 M2 — the run's activity runs (`GET /api/runs/:id/activity-runs`):
 * one row per attempt of each activity, per iteration, projected server-side
 * from the event log.
 */
export function getRunActivityRuns(
  id: string,
  signal?: AbortSignal,
  /** #1540 — iterations whose rows the page opened, as `<containerId>:<index>`:
   * kept in the response whatever the server's row cap. */
  iterations: readonly string[] = [],
): Promise<ActivityRunsResponse> {
  const query = iterations.map((i) => `iteration=${encodeURIComponent(i)}`).join('&');
  return apiFetch(`/api/runs/${encodeURIComponent(id)}/activity-runs${query ? `?${query}` : ''}`, {
    schema: ActivityRunsResponseSchema,
    signal,
  });
}

/**
 * A run's durable append-only event log (`GET /api/runs/:id/events`), `seq`
 * ascending. This is the REST replay; the live WebSocket streams the very same
 * envelopes, so a page can render history from here and dedupe live frames by
 * `seq`.
 */
export function getRunEvents(id: string, signal?: AbortSignal): Promise<RunEvent[]> {
  return apiFetch(`/api/runs/${encodeURIComponent(id)}/events`, {
    schema: RunEventListSchema,
    signal,
  });
}

/**
 * #497 / #1065 — the reducer's EXPLANATIONS for this run
 * (`GET /api/runs/:id/diagnostics`), in derivation order.
 *
 * The DECISIONS are `getRunEvents` above — the durable log of what happened.
 * These say WHY: which edge was ignored, which container child was neutralized,
 * which dispatch prep failed. #497 landed the whole producer (the table, the
 * fold-site writer, the truncation marker, this route) and nothing called it, so
 * a run that behaved nothing like the graph its author drew gave no hint why.
 *
 * FETCHED rather than re-derived on the client, and that is not a preference.
 * The pure reducer returns `{state, commands, diagnostics}`, but the client's
 * fold entry point is `projectRunState`, which returns `RunState` alone and
 * structurally discards the channel. Decisively: `resume`-phase diagnostics are
 * derived by `Engine.resume()` over a projection, and refolding an event log
 * never calls `resume()` — so a client re-derivation would not merely duplicate
 * this, it would silently omit a whole phase and be a second, quieter source
 * that disagrees. The server is the only complete one.
 *
 * Owner-scoped through the RUN on the server (`requireOwned`), exactly as
 * `/events` is. An empty list means "the reducer neutralized nothing", never
 * "the lookup failed" — so a caller must render a rejection rather than an empty
 * section, or an absent fact reads as a clean run (the #473/F13a rule).
 */
export function getRunDiagnostics(id: string, signal?: AbortSignal): Promise<RunDiagnostic[]> {
  return apiFetch(`/api/runs/${encodeURIComponent(id)}/diagnostics`, {
    schema: RunDiagnosticListSchema,
    signal,
  });
}

/**
 * #4 A16 / #900 — a run's PENDING external waits, each with the callback path that
 * resumes it (`GET /api/runs/:id/external-waits`).
 *
 * Read-only, and owner-scoped on the server (`requireOwned` through the run). The
 * `callbackPath` in each element is a live CAPABILITY: whoever holds it can complete
 * that wait. So a caller must treat the result as credential material — do not log
 * it, do not put it in a URL, and reveal it on demand rather than painting it onto
 * the page (`RunDetailPage`, following `TriggersPage`'s webhook-secret reveal).
 *
 * A run parked on a TIMER rather than a callback returns `[]`, not a 404 — so an
 * empty list means "owes no callback", never "something went wrong".
 */
export function listExternalWaits(
  id: string,
  signal?: AbortSignal,
): Promise<PendingExternalWait[]> {
  return apiFetch(`/api/runs/${encodeURIComponent(id)}/external-waits`, {
    schema: PendingExternalWaitListSchema,
    signal,
  });
}

/**
 * #901 — complete one of this run's parked external waits, as its OWNER.
 *
 * The sibling of the read above, and what makes that read actionable: #900 could
 * only reveal the callback path and send the operator out of the app to POST it.
 *
 * NO TOKEN is sent. The capability is re-derived server-side from `(runId, nodeId,
 * attemptId)`, so the client never has to hold a live credential to resume its own
 * run — which is the entire reason this exists rather than the SPA POSTing the
 * revealed `callbackPath` itself.
 *
 * `attemptId` is the CAS basis, not decoration: a webhook that expires re-parks
 * under a new attempt, and the server refuses a body composed for an attempt that
 * has moved rather than settling its successor (#904's shape).
 *
 * Resolves on `204`. It does NOT mean the run has finished — the server answers as
 * soon as the wait is durably settled and drives the resumed run in the background,
 * so the run view's live stream is where the rest shows up. Rejects with the shared
 * error contract on `external_wait_payload` (422 — the body failed the node's
 * declared outputs, the node is still parked, fix it and send again) and
 * `external_wait_settled` (409/410 — the wait is gone).
 */
export function completeExternalWait(
  runId: string,
  body: CompleteExternalWaitBody,
  signal?: AbortSignal,
): Promise<void> {
  return apiFetch(`/api/runs/${encodeURIComponent(runId)}/external-waits/complete`, {
    method: 'POST',
    body,
    signal,
  });
}

/**
 * RS2 — start a rerun-from-failed of a terminal FAILED run.
 *
 * The server computes the reusable frontier from the source run's log, appends
 * the reseed pair, and returns `202 { runId }` for the NEW run (R2) as soon as
 * it is durably created — R2 then drives in the background, so this resolves
 * long before the rerun finishes. The caller's job is to send the operator to
 * R2's page and let the live tail take over.
 *
 * R2 reuses R1's params and pipeline version EXACTLY; there is deliberately no
 * override body. The copied frontier outputs were computed under R1's params, so
 * mixing new params with old cached outputs would be a silent inconsistency —
 * param override belongs to a simple full rerun (F11), which copies nothing.
 *
 * Eligibility is the SERVER's to decide, from the event log. Both refusals
 * arrive as `ApiError(409)` carrying a human-readable reason:
 *  - `RerunNotEligibleError` — no log, not terminated, it succeeded, or (#896) a
 *    rerun of the same source run is already in flight;
 *  - `DocUnresolvableError` — the pinned immutable version no longer resolves.
 * Surface that message verbatim; do not second-guess it (see `rerunAction.ts`).
 *
 * The in-flight refusal is why this caller needs no in-flight bookkeeping of its
 * own beyond the button's disabled state: the double-spend it would be guarding
 * against (a mid-flight remount re-arming the button) is refused server-side,
 * where a second tab and a bare `curl` are covered too.
 */
export function rerunFromFailed(id: string, signal?: AbortSignal): Promise<RerunAccepted> {
  return apiFetch(`/api/runs/${encodeURIComponent(id)}/rerun-from-failed`, {
    method: 'POST',
    schema: RerunAcceptedSchema,
    signal,
  });
}

/**
 * #1484 OR35 M4 — rerun `id` from `activityId`
 * (`POST /api/runs/:id/rerun-from-activity`): that activity and everything
 * after it run again, on the work the run did before it. Same params and
 * version, like a rerun from failed, and the same `202 { runId }` and `409`
 * refusals, plus one for an activity the version that ran does not have.
 */
export function rerunFromActivity(
  id: string,
  activityId: string,
  signal?: AbortSignal,
): Promise<RerunAccepted> {
  return apiFetch(`/api/runs/${encodeURIComponent(id)}/rerun-from-activity`, {
    method: 'POST',
    body: RerunFromActivityRequestSchema.parse({ activityId }),
    schema: RerunAcceptedSchema,
    signal,
  });
}

/**
 * #1484 OR35 M4 — the plain Rerun (`POST /api/runs/:id/rerun`): a fresh run of
 * the version that ran, with its params, and `params` over them when given.
 *
 * Resolves with the launcher's `FireResult`, as the editor's Run does: `started`
 * names the new run; `skipped` says why nothing started (the pipeline's cap).
 * A refusal (ended? archived? a param that will not resolve) is an `ApiError`
 * with the server's own sentence.
 */
export function rerunRun(
  id: string,
  params?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<FireResult> {
  return apiFetch(`/api/runs/${encodeURIComponent(id)}/rerun`, {
    method: 'POST',
    body: RerunRequestSchema.parse(params === undefined ? {} : { params }),
    schema: FireResultSchema,
    signal,
  });
}

/**
 * CX4 (#1320) — ask the server to cancel a run (`POST /api/runs/:id/cancel`).
 *
 * No body: the cancel's source is set by the server, never typed by the
 * operator (cancel spec D2). `202` resolves with `state`:
 *  - `requested` — the fact is (or is about to be) on the run's log; in-flight
 *    work drains and the run then finishes. The live tail shows both.
 *  - `cancelled` — a still-`queued` run was cancelled by a row patch. It has no
 *    event log, so nothing will tail in: the caller re-reads the row.
 * A run that already ended, or whose log is unreadable, is refused as
 * `ApiError(409)` with the server's own sentence; surface it verbatim. A second
 * cancel of a run already cancelling is a `202` and appends nothing (D5).
 */
export function cancelRun(id: string, signal?: AbortSignal): Promise<RunCancelAccepted> {
  return apiFetch(`/api/runs/${encodeURIComponent(id)}/cancel`, {
    method: 'POST',
    schema: RunCancelAcceptedSchema,
    signal,
  });
}
