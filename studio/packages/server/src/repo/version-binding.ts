import { eq } from 'drizzle-orm';
import {
  defaultVersionBinding,
  type PipelineVersionBindings,
  type VersionBinding,
  type VersionRef,
} from '@autonomy-studio/shared';
import { pipelineVersions } from '../db/schema.js';
import { getPipeline } from './pipelines.js';
import { getHeadVersionRef } from './pipeline-versions.js';
import { getActivePublishedVersion } from './workspace-events.js';
import { getWorkspaceGit } from './workspace-git.js';
import type { Db } from './types.js';

/**
 * #1483 — resolving a `VersionBinding` to the version a fire or a call runs.
 *
 * The anchor is the stored `pipelineVersionId`: it names the pipeline, and under
 * `pin` it is the version. `latest` and `live` read the anchor's pipeline and
 * pick a version NOW; the caller records what was picked on the run it creates,
 * so a run never changes after it starts.
 *
 * Owner-scoped: the anchor's pipeline must belong to `ownerId`, and the publish
 * pointer `live` follows is read from that owner's audit log. A missing anchor
 * and another owner's anchor resolve the same way (`not_found`), so a caller
 * can use the result without becoming an existence oracle.
 */
export type BindingResolution =
  | { ok: true; ref: VersionRef }
  | { ok: false; kind: 'not_found' | 'nothing_to_follow'; reason: string };

/** Whether `ownerId`'s workspace publishes: a repository is connected. */
export function workspacePublishes(db: Db, ownerId: string | null): boolean {
  return ownerId !== null && getWorkspaceGit(db, ownerId) !== null;
}

/** The binding a new trigger or call gets when its author picks none. */
export function workspaceDefaultBinding(db: Db, ownerId: string | null): VersionBinding {
  return defaultVersionBinding(workspacePublishes(db, ownerId));
}

/** One row's `{ pipelineVersionId, version, pipelineId }`, or `null`. */
function versionRow(
  db: Db,
  id: string,
): { pipelineVersionId: string; version: number; pipelineId: string } | null {
  const row = db
    .select({
      pipelineVersionId: pipelineVersions.id,
      version: pipelineVersions.version,
      pipelineId: pipelineVersions.pipelineId,
    })
    .from(pipelineVersions)
    .where(eq(pipelineVersions.id, id))
    .get();
  return row ?? null;
}

/**
 * The newest saved version and the active published version of one pipeline.
 * `live` is the published version when the workspace publishes, else the newest
 * saved one; `null` when there is nothing to follow.
 */
function followTargets(
  db: Db,
  ownerId: string | null,
  pipelineId: string,
  pipelineResourceId: string,
): { publishes: boolean; latest: VersionRef | null; live: VersionRef | null } {
  const head = getHeadVersionRef(db, pipelineId);
  const latest = head === null ? null : { pipelineVersionId: head.id, version: head.version };
  const publishes = workspacePublishes(db, ownerId);
  if (!publishes || ownerId === null) return { publishes, latest, live: latest };
  const active = getActivePublishedVersion(db, ownerId, pipelineResourceId);
  const row = active === null ? null : versionRow(db, active.to);
  const live =
    row === null || row.pipelineId !== pipelineId
      ? null
      : { pipelineVersionId: row.pipelineVersionId, version: row.version };
  return { publishes, latest, live };
}

export function resolveVersionBinding(
  db: Db,
  ownerId: string | null,
  anchorVersionId: string,
  binding: VersionBinding,
): BindingResolution {
  const notFound: BindingResolution = {
    ok: false,
    kind: 'not_found',
    reason: `pipeline version '${anchorVersionId}' was not found`,
  };
  const anchor = versionRow(db, anchorVersionId);
  if (anchor === null) return notFound;
  const pipeline = getPipeline(db, anchor.pipelineId);
  if (pipeline === null || pipeline.ownerId !== ownerId) return notFound;
  if (binding === 'pin') {
    return {
      ok: true,
      ref: { pipelineVersionId: anchor.pipelineVersionId, version: anchor.version },
    };
  }
  const targets = followTargets(db, ownerId, pipeline.id, pipeline.resourceId);
  const ref = binding === 'latest' ? targets.latest : targets.live;
  if (ref !== null) return { ok: true, ref };
  return {
    ok: false,
    kind: 'nothing_to_follow',
    reason:
      binding === 'live' && targets.publishes
        ? `pipeline "${pipeline.name}" has no published version to follow — publish one, or pin a version`
        : `pipeline "${pipeline.name}" has no saved version to follow`,
  };
}

/** What `pipelineId`'s bindings resolve to now (`GET /api/pipelines/:id/version-bindings`). */
export function pipelineVersionBindings(
  db: Db,
  ownerId: string | null,
  pipelineId: string,
  pipelineResourceId: string,
): PipelineVersionBindings {
  const { publishes, latest, live } = followTargets(db, ownerId, pipelineId, pipelineResourceId);
  return {
    pipelineId,
    workspacePublishes: publishes,
    defaultBinding: defaultVersionBinding(publishes),
    latest,
    live,
  };
}
