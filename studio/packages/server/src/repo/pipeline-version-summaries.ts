import { and, asc, eq, gt, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  PipelineVersionHistoryItemSchema,
  PipelineVersionSummaryItemSchema,
  type Paginated,
  type PipelineVersionHistoryItem,
  type PipelineVersionSummaryItem,
} from '@autonomy-studio/shared';
import { pipelineVersions, pipelines } from '../db/schema.js';
import { decodeCursorPayload, encodeCursorPayload, pageOrder } from './pagination.js';
import type { Db } from './types.js';

/**
 * #1410 OR19 — every saved version of every live pipeline the owner has, in one
 * read and without the docs: the Triggers page's binding pickers and the
 * call-node target picker need each version's id, number and params, not its
 * nodes and edges. It replaces the web's per-pipeline N+1.
 *
 * Saved only (`debug = false`, a Debug is never listed, #1395), live only (an
 * archived pipeline is off every picker), and owner-scoped on the pipeline:
 * authentication ≠ authorization. In the pipelines list's order (`pageOrder`),
 * then by version number, so the pickers keep the order they had.
 */
export function listPipelineVersionSummaries(
  db: Db,
  ownerId: string,
): PipelineVersionSummaryItem[] {
  const rows = db
    .select({
      pipelineName: pipelines.name,
      id: pipelineVersions.id,
      pipelineId: pipelineVersions.pipelineId,
      version: pipelineVersions.version,
      params: pipelineVersions.params,
      createdAt: pipelineVersions.createdAt,
    })
    .from(pipelines)
    .innerJoin(
      pipelineVersions,
      and(eq(pipelineVersions.pipelineId, pipelines.id), eq(pipelineVersions.debug, false)),
    )
    .where(and(eq(pipelines.ownerId, ownerId), eq(pipelines.archived, false)))
    .orderBy(...pageOrder(pipelines.createdAt, pipelines.id), asc(pipelineVersions.version))
    .all();
  return rows.map(({ pipelineName, ...version }) =>
    PipelineVersionSummaryItemSchema.parse({
      pipeline: { id: version.pipelineId, name: pipelineName },
      version,
    }),
  );
}

/** Bumped only if the version-list cursor's shape changes (`CURSOR_VERSION` in
 * `pagination.ts` gives the reason). */
const VERSION_CURSOR_VERSION = 1;
const VersionCursorSchema = z.object({
  v: z.literal(VERSION_CURSOR_VERSION),
  n: z.number().int().nonnegative(),
});

/** The opaque cursor naming the last version number of a page. */
export function encodeVersionCursor(version: number): string {
  return encodeCursorPayload({ v: VERSION_CURSOR_VERSION, n: version });
}

/** `encodeVersionCursor` reversed, or `null` for anything else (the route's 400). */
export function decodeVersionCursor(cursor: string): number | null {
  const parsed = VersionCursorSchema.safeParse(decodeCursorPayload(cursor));
  return parsed.success ? parsed.data.n : null;
}

/**
 * #1410 OR19 — one page of a pipeline's SAVED versions, oldest first, as
 * summaries: the `GET /api/pipelines/:id/versions` read. It used to answer
 * every version's whole doc; the editor now reads a doc only when it opens
 * one (`getSavedPipelineVersion`).
 *
 * Keyed by version number, not `created_at`: saved versions are numbered
 * `max()+1` and never deleted, so the number is a unique, immutable order. The
 * page starts after the larger of `after` (#1507, the editor's focus re-read)
 * and the cursor. The counts come from `json_array_length`, so no doc is
 * parsed. The caller has already checked the pipeline is the owner's.
 */
export function listPipelineVersionHistoryPage(
  db: Db,
  pipelineId: string,
  args: { limit: number; afterVersion: number },
): Paginated<PipelineVersionHistoryItem> {
  const rows = db
    .select({
      id: pipelineVersions.id,
      resourceId: pipelineVersions.resourceId,
      pipelineId: pipelineVersions.pipelineId,
      version: pipelineVersions.version,
      params: pipelineVersions.params,
      createdAt: pipelineVersions.createdAt,
      authorId: pipelineVersions.authorId,
      changeNote: pipelineVersions.changeNote,
      nodeCount: sql<number>`json_array_length(${pipelineVersions.nodes})`,
      edgeCount: sql<number>`json_array_length(${pipelineVersions.edges})`,
      containerCount: sql<number>`json_array_length(${pipelineVersions.containers})`,
      outputCount: sql<number>`json_array_length(${pipelineVersions.outputs})`,
    })
    .from(pipelineVersions)
    .where(
      and(
        eq(pipelineVersions.pipelineId, pipelineId),
        eq(pipelineVersions.debug, false),
        gt(pipelineVersions.version, args.afterVersion),
      ),
    )
    .orderBy(asc(pipelineVersions.version))
    .limit(args.limit + 1)
    .all();
  const hasMore = rows.length > args.limit;
  const items = (hasMore ? rows.slice(0, args.limit) : rows).map((row) =>
    PipelineVersionHistoryItemSchema.parse(row),
  );
  const boundary = items[items.length - 1];
  return {
    items,
    nextCursor: hasMore && boundary ? encodeVersionCursor(boundary.version) : null,
  };
}
