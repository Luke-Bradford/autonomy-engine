import { describe, expect, it } from 'vitest';
import { CATALOG_VERSION, type NewPipelineVersion } from '@autonomy-studio/shared';
import { createPipelineVersion } from '../pipeline-versions.js';
import { createPipeline } from '../pipelines.js';
import { appendWorkspaceEvent } from '../workspace-events.js';
import { createWorkspaceGit } from '../workspace-git.js';
import {
  pipelineVersionBindings,
  resolveVersionBinding,
  workspaceDefaultBinding,
} from '../version-binding.js';
import { freshDb } from './helpers.js';

type Db = ReturnType<typeof freshDb>['db'];
const OWNER = 'local';

function saveVersion(db: Db, pipelineId: string) {
  const input: NewPipelineVersion = {
    pipelineId,
    params: [],
    outputs: [],
    nodes: [],
    edges: [],
    catalogVersion: CATALOG_VERSION,
  };
  return createPipelineVersion(db, input);
}

function connectRepo(db: Db): void {
  createWorkspaceGit(db, {
    ownerId: OWNER,
    repoUrl: '/repos/r',
    collabBranch: 'main',
    workingBranch: 'studio/work',
    observedCollabHead: null,
    lastFetchAt: null,
    lastFetchError: null,
  });
}

function publish(db: Db, pipelineResourceId: string, to: string): void {
  appendWorkspaceEvent(db, OWNER, {
    type: 'pipeline.published',
    pipeline: pipelineResourceId,
    from: null,
    to,
    commit: 'c',
    blob: 'b',
    by: 'user_1',
  });
}

describe('resolveVersionBinding (#1483)', () => {
  it('pin keeps the anchor; latest follows the newest save', () => {
    const { db } = freshDb();
    const p = createPipeline(db, { ownerId: OWNER, name: 'Child' });
    const v1 = saveVersion(db, p.id);
    const v2 = saveVersion(db, p.id);

    expect(resolveVersionBinding(db, OWNER, v1.id, 'pin')).toEqual({
      ok: true,
      ref: { pipelineVersionId: v1.id, version: 1 },
    });
    expect(resolveVersionBinding(db, OWNER, v1.id, 'latest')).toEqual({
      ok: true,
      ref: { pipelineVersionId: v2.id, version: 2 },
    });
    // Without a repository there is nothing to publish: live follows latest.
    expect(resolveVersionBinding(db, OWNER, v1.id, 'live')).toEqual({
      ok: true,
      ref: { pipelineVersionId: v2.id, version: 2 },
    });
  });

  it('live follows the published version, and moves when v3 is published', () => {
    const { db } = freshDb();
    connectRepo(db);
    const p = createPipeline(db, { ownerId: OWNER, name: 'Child' });
    const v1 = saveVersion(db, p.id);
    const v2 = saveVersion(db, p.id);
    const v3 = saveVersion(db, p.id);

    const none = resolveVersionBinding(db, OWNER, v1.id, 'live');
    expect(none.ok).toBe(false);
    expect(none.ok === false && none.kind).toBe('nothing_to_follow');
    expect(none.ok === false && none.reason).toMatch(/no published version/);

    publish(db, p.resourceId, v2.id);
    expect(resolveVersionBinding(db, OWNER, v1.id, 'live')).toEqual({
      ok: true,
      ref: { pipelineVersionId: v2.id, version: 2 },
    });
    publish(db, p.resourceId, v3.id);
    expect(resolveVersionBinding(db, OWNER, v1.id, 'live')).toEqual({
      ok: true,
      ref: { pipelineVersionId: v3.id, version: 3 },
    });
    // latest is still the newest save, published or not.
    expect(resolveVersionBinding(db, OWNER, v1.id, 'latest')).toMatchObject({
      ok: true,
      ref: { version: 3 },
    });
  });

  it("another owner's anchor reads as not found", () => {
    const { db } = freshDb();
    const p = createPipeline(db, { ownerId: 'someone_else', name: 'Theirs' });
    const v1 = saveVersion(db, p.id);
    for (const binding of ['pin', 'latest', 'live'] as const) {
      expect(resolveVersionBinding(db, OWNER, v1.id, binding)).toMatchObject({
        ok: false,
        kind: 'not_found',
      });
    }
    expect(resolveVersionBinding(db, OWNER, 'pv_missing', 'pin')).toMatchObject({
      ok: false,
      kind: 'not_found',
    });
  });

  it('the default is live when the workspace publishes, latest otherwise', () => {
    const { db } = freshDb();
    expect(workspaceDefaultBinding(db, OWNER)).toBe('latest');
    connectRepo(db);
    expect(workspaceDefaultBinding(db, OWNER)).toBe('live');
  });

  it('pipelineVersionBindings reports what latest and live resolve to now', () => {
    const { db } = freshDb();
    connectRepo(db);
    const p = createPipeline(db, { ownerId: OWNER, name: 'Child' });
    const v1 = saveVersion(db, p.id);
    saveVersion(db, p.id);
    publish(db, p.resourceId, v1.id);
    expect(pipelineVersionBindings(db, OWNER, p.id, p.resourceId)).toEqual({
      pipelineId: p.id,
      workspacePublishes: true,
      defaultBinding: 'live',
      latest: { pipelineVersionId: expect.any(String), version: 2 },
      live: { pipelineVersionId: v1.id, version: 1 },
    });
  });
});
