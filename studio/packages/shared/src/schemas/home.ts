import { z } from 'zod';
import { RunSinceSchema, RunStatusSchema, type RunSince } from './run.js';

/**
 * #1399 OR8 — the Home page's facts, read in one owner-scoped request
 * (`GET /api/home`). Quota is NOT here: it is a fact about the host, not the
 * owner, and it has its own unpolled route (`/api/quota/display`).
 */

/** How many rows each of Home's lists shows: failing pipelines, next fires, recently edited. */
export const HOME_LIST_SIZE = 5;

/**
 * The runs tile's window. One of the run list's own windows, so the tile's
 * per-status links open the Runs list on exactly the runs it counted.
 */
export const HOME_RUN_WINDOW: RunSince = '24h';

export const HomeSummarySchema = z.object({
  /** The server's clock when it answered; every window is resolved against it. */
  generatedAt: z.number().int(),
  /** The owner's runs that started in the window (`HOME_RUN_WINDOW`), every kind. */
  runs: z.object({
    since: RunSinceSchema,
    windowStart: z.number().int(),
    total: z.number().int().nonnegative(),
    /** One entry per status that occurred, in `RunStatusSchema` order; a status
     * with no runs is left out. */
    byStatus: z.array(z.object({ status: RunStatusSchema, count: z.number().int().positive() })),
  }),
  /**
   * Live pipelines whose newest saved-version run (Debug runs left out) ended
   * failed (`SUMMARY_FAILED_STATUSES`), at any age. A newer run clears it.
   */
  attention: z.object({
    total: z.number().int().nonnegative(),
    /** Newest failure first, at most `HOME_LIST_SIZE`. */
    items: z.array(
      z.object({
        pipelineId: z.string().min(1),
        pipelineName: z.string(),
        runId: z.string().min(1),
        status: RunStatusSchema,
        startedAt: z.number().int(),
      }),
    ),
  }),
  /** The soonest armed schedule or window fires, soonest first, at most `HOME_LIST_SIZE`. */
  nextFires: z.array(
    z.object({
      triggerId: z.string().min(1),
      triggerName: z.string(),
      at: z.number().int(),
      /** The pipeline the trigger's bound version belongs to, `null` when it is not a live one. */
      pipelineId: z.string().min(1).nullable(),
      pipelineName: z.string().nullable(),
    }),
  ),
  /** Live pipelines, most recently changed first, at most `HOME_LIST_SIZE`. `modifiedAt`
   * is the pipelines grid's: the later of the row's change and its newest saved version. */
  recentPipelines: z.array(
    z.object({
      id: z.string().min(1),
      name: z.string(),
      modifiedAt: z.number().int(),
    }),
  ),
  /** The first-run checklist: whether the owner has each kind of thing yet. */
  setup: z.object({
    connection: z.boolean(),
    pipeline: z.boolean(),
    run: z.boolean(),
    trigger: z.boolean(),
  }),
});
export type HomeSummary = z.infer<typeof HomeSummarySchema>;
