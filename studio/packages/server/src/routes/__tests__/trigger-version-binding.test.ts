import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { CATALOG_VERSION } from '@autonomy-studio/shared';
import {
  appendWorkspaceEvent,
  createPipeline,
  createPipelineVersion,
  createWorkspaceGit,
} from '../../repo/index.js';
import { buildTestApp } from '../../__tests__/build-test-app.js';

/**
 * #1483 — the trigger routes' side of version bindings: the create default
 * (`live` when the workspace publishes, `latest` when it does not), PATCH, and
 * the two "what does it resolve to now" reads.
 */
describe('trigger version bindings (routes)', () => {
  let app: FastifyInstance;
  let pipelineId: string;
  let pipelineResourceId: string;
  let v1: string;

  function saveVersion(): string {
    return createPipelineVersion(app.db, {
      pipelineId,
      params: [],
      outputs: [],
      nodes: [],
      edges: [],
      catalogVersion: CATALOG_VERSION,
    }).id;
  }

  function connectRepo(): void {
    createWorkspaceGit(app.db, {
      ownerId: 'local',
      repoUrl: '/repos/r',
      collabBranch: 'main',
      workingBranch: 'studio/work',
      observedCollabHead: null,
      lastFetchAt: null,
      lastFetchError: null,
    });
  }

  function publish(to: string): void {
    appendWorkspaceEvent(app.db, 'local', {
      type: 'pipeline.published',
      pipeline: pipelineResourceId,
      from: null,
      to,
      commit: 'c',
      blob: 'b',
      by: 'user_1',
    });
  }

  async function create(extra: Record<string, unknown> = {}) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/triggers',
      payload: {
        name: 'Hourly',
        pipelineVersionId: v1,
        params: {},
        mode: 'manual',
        schedule: null,
        webhook: null,
        concurrency: { policy: 'queue' },
        runWindows: null,
        enabled: false,
        ...extra,
      },
    });
    expect(res.statusCode).toBe(201);
    return res.json() as { id: string; versionBinding: string };
  }

  async function resolvedNow(triggerId: string) {
    const res = await app.inject({ method: 'GET', url: '/api/triggers/resolved-versions' });
    expect(res.statusCode).toBe(200);
    return (res.json() as { triggerId: string }[]).find((r) => r.triggerId === triggerId);
  }

  beforeEach(async () => {
    app = await buildTestApp();
    const pipeline = createPipeline(app.db, { ownerId: 'local', name: 'Child' });
    pipelineId = pipeline.id;
    pipelineResourceId = pipeline.resourceId;
    v1 = saveVersion();
  });

  afterEach(async () => {
    await app.close();
  });

  it('a create with no binding follows latest when the workspace does not publish', async () => {
    const t = await create();
    expect(t.versionBinding).toBe('latest');
    const v2 = saveVersion();
    expect(await resolvedNow(t.id)).toEqual({
      triggerId: t.id,
      versionBinding: 'latest',
      resolved: { pipelineVersionId: v2, version: 2 },
    });
  });

  it('a create with no binding follows live when the workspace publishes', async () => {
    connectRepo();
    const t = await create();
    expect(t.versionBinding).toBe('live');
    const none = await resolvedNow(t.id);
    expect(none).toMatchObject({ resolved: null, reason: expect.stringMatching(/no published/) });

    const v2 = saveVersion();
    const v3 = saveVersion();
    publish(v2);
    expect(await resolvedNow(t.id)).toMatchObject({ resolved: { pipelineVersionId: v2 } });
    publish(v3);
    expect(await resolvedNow(t.id)).toMatchObject({
      resolved: { pipelineVersionId: v3, version: 3 },
    });
  });

  it('an explicit pin stays pinned; PATCH changes the binding and an unrelated PATCH keeps it', async () => {
    const t = await create({ versionBinding: 'pin' });
    expect(t.versionBinding).toBe('pin');
    saveVersion();
    expect(await resolvedNow(t.id)).toMatchObject({ resolved: { pipelineVersionId: v1 } });

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/triggers/${t.id}`,
      payload: { versionBinding: 'latest' },
    });
    expect(patched.json().versionBinding).toBe('latest');

    const unrelated = await app.inject({
      method: 'PATCH',
      url: `/api/triggers/${t.id}`,
      payload: { name: 'Renamed' },
    });
    expect(unrelated.json().versionBinding).toBe('latest');
  });

  it('a manual fire of a live trigger with nothing published is refused with the reason', async () => {
    connectRepo();
    const t = await create();
    await app.inject({ method: 'PATCH', url: `/api/triggers/${t.id}`, payload: { enabled: true } });
    const fired = await app.inject({
      method: 'POST',
      url: `/api/triggers/${t.id}/fire`,
      payload: {},
    });
    expect(fired.statusCode).toBe(400);
    expect(fired.json().message ?? fired.body).toMatch(/no published version/);
  });

  it('GET /api/pipelines/:id/version-bindings says what latest and live resolve to now', async () => {
    connectRepo();
    const v2 = saveVersion();
    publish(v1);
    const res = await app.inject({
      method: 'GET',
      url: `/api/pipelines/${pipelineId}/version-bindings`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      pipelineId,
      workspacePublishes: true,
      defaultBinding: 'live',
      latest: { pipelineVersionId: v2, version: 2 },
      live: { pipelineVersionId: v1, version: 1 },
    });
    const missing = await app.inject({
      method: 'GET',
      url: '/api/pipelines/pipe_missing/version-bindings',
    });
    expect(missing.statusCode).toBe(404);
  });
});
