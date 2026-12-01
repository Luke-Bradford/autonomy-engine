import { and, asc, eq } from 'drizzle-orm';
import {
  PipelineVersionSummaryItemSchema,
  type PipelineVersionSummaryItem,
} from '@autonomy-studio/shared';
import { pipelineVersions, pipelines } from '../db/schema.js';
import { pageOrder } from './pagination.js';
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
