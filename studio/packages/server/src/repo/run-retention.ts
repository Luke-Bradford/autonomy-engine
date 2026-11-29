import { and, asc, eq, gt, inArray, lt, not, notExists, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import { RunStatusSchema, TERMINAL_RUN_ROW_STATUS, type RunStatus } from '@autonomy-studio/shared';
import { pipelineVersions, runs } from '../db/schema.js';
import { drainByBatches } from './retention.js';
import type { Db } from './types.js';

/**
 * #1409 OR18 — retention for SAVED runs: the third sanctioned run deletion,
 * after debug runs (`debug-versions.ts`) and Remove demo. Without it `runs` and
 * `run_events` grow for the life of a workspace.
 *
 * A run goes only when ALL of these hold:
 *   - it is finished (a terminal row status) and ended before `before`;
 *   - it is not among its pipeline's newest `keepPerPipeline` runs (any status,
 *     every saved version of the pipeline; `0` = no count floor);
 *   - it is not its pipeline's newest `failure` — the run someone is most likely
 *     to come back to, kept however old;
 *   - none of its child runs is unfinished (a live child still reports to it).
 *
 * Debug runs are left to their own, shorter sweep and do not count toward N.
 * Its events, diagnostics and external waits cascade by FK; a run that named it
 * as parent or rerun source keeps its row with that link set to `null`.
 */

/** One day in ms — the unit every `*_RETENTION_DAYS` setting is given in. */
export const MS_PER_DAY = 24 * 60 * 60 * 1000;

const NON_TERMINAL_RUN_STATUSES = RunStatusSchema.options.filter(
  (status) => !TERMINAL_RUN_ROW_STATUS.has(status),
);
const TERMINAL_RUN_STATUSES = RunStatusSchema.options.filter((status) =>
  TERMINAL_RUN_ROW_STATUS.has(status),
);
const FAILURE: RunStatus = 'failure';

/**
 * Runs per batch. Far below the shared `RETENTION_BATCH` rows because one run is
 * not one row: it cascades its whole event log, and a batch is one synchronous
 * transaction holding the single writer.
 */
export const RUN_RETENTION_BATCH = 50;

export interface PruneRunsOptions {
  /** Epoch ms: a run that ended at or after this is kept. */
  before: number;
  /** Each pipeline's newest N runs are kept whatever their age; `0` = none. */
  keepPerPipeline: number;
  limit: number;
  /** Only this owner's runs (the manual purge); the sweep passes none. */
  ownerId?: string;
}

/** Delete up to `limit` expired runs, oldest first. Returns how many went. */
export function pruneRuns(db: Db, opts: PruneRunsOptions): number {
  return db.transaction((tx) => {
    const ranked = tx.$with('ranked').as(
      tx
        .select({
          id: runs.id,
          ownerId: runs.ownerId,
          status: runs.status,
          endedAt: sql<number>`coalesce(${runs.finishedAt}, ${runs.startedAt})`.as('ended_at'),
          recency: sql<number>`row_number() over (
            partition by ${pipelineVersions.pipelineId}
            order by ${runs.startedAt} desc, ${runs.id} desc)`.as('recency'),
          failureRecency: sql<number>`row_number() over (
            partition by ${pipelineVersions.pipelineId}, ${runs.status} = ${FAILURE}
            order by ${runs.startedAt} desc, ${runs.id} desc)`.as('failure_recency'),
        })
        .from(runs)
        .innerJoin(pipelineVersions, eq(runs.pipelineVersionId, pipelineVersions.id))
        .where(eq(pipelineVersions.debug, false)),
    );
    const child = alias(runs, 'child');
    const conditions = [
      inArray(ranked.status, TERMINAL_RUN_STATUSES),
      lt(ranked.endedAt, opts.before),
      gt(ranked.recency, opts.keepPerPipeline),
      not(and(eq(ranked.status, FAILURE), eq(ranked.failureRecency, 1))!),
      notExists(
        tx
          .select({ id: child.id })
          .from(child)
          .where(
            and(eq(child.parentRunId, ranked.id), inArray(child.status, NON_TERMINAL_RUN_STATUSES)),
          ),
      ),
    ];
    if (opts.ownerId !== undefined) conditions.push(eq(ranked.ownerId, opts.ownerId));
    const ids = tx
      .with(ranked)
      .select({ id: ranked.id })
      .from(ranked)
      .where(and(...conditions))
      .orderBy(asc(ranked.endedAt))
      .limit(opts.limit)
      .all()
      .map((r) => r.id);
    if (ids.length === 0) return 0;
    tx.delete(runs).where(inArray(runs.id, ids)).run();
    return ids.length;
  });
}

/** Drain expired runs to a fixpoint in bounded batches (#464's discipline). */
export function drainRuns(
  db: Db,
  opts: Omit<PruneRunsOptions, 'limit'> & { batch?: number; maxBatches?: number },
): number {
  const { batch, maxBatches, ...prune } = opts;
  return drainByBatches((limit) => pruneRuns(db, { ...prune, limit }), {
    batch: batch ?? RUN_RETENTION_BATCH,
    maxBatches,
  });
}
