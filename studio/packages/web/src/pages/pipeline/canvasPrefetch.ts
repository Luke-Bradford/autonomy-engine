import type { ConnectionPublic, PipelineVersionHistoryItem } from '@autonomy-studio/shared';
import { listConnections } from '../../api/connections';
import { listPipelineVersions } from '../../api/pipelines';

/**
 * #720 — a deep link into a pipeline used to cost two serial round trips: the
 * route's `getPipeline` (it gates the canvas so the heading never shows a
 * placeholder name), and only then the canvas's own versions + connections.
 * The route now STARTS those two reads in the same tick as `getPipeline`, and
 * the canvas's initial load adopts them here, so the three run in parallel
 * while the route's name gate stays.
 *
 * Single-use and short-lived: a canvas mounting later (a remount, a different
 * visit) must read fresh, never a stale list.
 */
export const PREFETCH_MAX_AGE_MS = 5000;

interface Prefetched {
  versions: Promise<PipelineVersionHistoryItem[]>;
  connections: Promise<ConnectionPublic[]>;
  at: number;
}

const pending = new Map<string, Prefetched>();

/** Start the reads for `pipelineId`. Idempotent while a fresh entry stands (StrictMode runs effects twice). */
export function prefetchCanvasReads(pipelineId: string): void {
  const now = Date.now();
  const standing = pending.get(pipelineId);
  if (standing && now - standing.at < PREFETCH_MAX_AGE_MS) return;
  const versions = listPipelineVersions(pipelineId);
  const connections = listConnections();
  // Nobody may ever adopt these (a 404 pipeline): swallow here so a failure is
  // not an unhandled rejection. An adopter still sees the rejection.
  versions.catch(() => {});
  connections.catch(() => {});
  pending.set(pipelineId, { versions, connections, at: now });
}

/** Take the prefetched reads once; `null` when there are none or they are stale. */
export function takeCanvasReads(
  pipelineId: string,
): Pick<Prefetched, 'versions' | 'connections'> | null {
  const entry = pending.get(pipelineId);
  pending.delete(pipelineId);
  if (!entry || Date.now() - entry.at >= PREFETCH_MAX_AGE_MS) return null;
  return { versions: entry.versions, connections: entry.connections };
}
