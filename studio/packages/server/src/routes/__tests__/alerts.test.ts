import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { CATALOG_VERSION } from '@autonomy-studio/shared';
import { alertChannels, alertDeliveries, alertRules } from '../../db/schema.js';
import { createPipeline } from '../../repo/pipelines.js';
import { createPipelineVersion } from '../../repo/pipeline-versions.js';
import { createRun } from '../../repo/runs.js';
import { buildTestApp } from '../../__tests__/build-test-app.js';

/**
 * #1402 OR11 — the alerts REST surface: channel and rule CRUD, owner scope,
 * the secret never leaving the secret model, and the delivery log.
 */
describe('alerts routes (#1402)', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  async function secret(name: string, value: string): Promise<void> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/secrets',
      payload: { name, secret: value },
    });
    expect(res.statusCode).toBe(201);
  }

  async function webhookChannel(): Promise<{ id: string }> {
    await secret('hook-key', 'top-secret-value');
    const res = await app.inject({
      method: 'POST',
      url: '/api/alerts/channels',
      payload: {
        name: 'Ops hook',
        kind: 'webhook',
        config: { url: 'https://hooks.example.com/x' },
        secretName: 'hook-key',
      },
    });
    expect(res.statusCode).toBe(201);
    return res.json<{ id: string }>();
  }

  /** Moves a row to another owner: the test app has one principal. */
  function giveAway(table: typeof alertChannels | typeof alertRules, id: string): void {
    app.db.update(table).set({ ownerId: 'someone-else' }).where(eq(table.id, id)).run();
  }

  it('creates, reads, updates and deletes a channel, never returning the secret', async () => {
    const channel = await webhookChannel();
    const list = await app.inject({ method: 'GET', url: '/api/alerts/channels' });
    expect(list.json()).toMatchObject({
      items: [{ id: channel.id, name: 'Ops hook', kind: 'webhook', secretName: 'hook-key' }],
    });

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/alerts/channels/${channel.id}`,
      payload: { name: 'Renamed', config: { url: 'https://hooks.example.com/y' } },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({
      name: 'Renamed',
      config: { url: 'https://hooks.example.com/y' },
    });

    for (const res of [list, patched]) expect(res.body).not.toContain('top-secret-value');

    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/alerts/channels/${channel.id}`,
    });
    expect(removed.statusCode).toBe(204);
    const gone = await app.inject({ method: 'GET', url: `/api/alerts/channels/${channel.id}` });
    expect(gone.statusCode).toBe(404);
  });

  it('refuses a channel naming a secret that does not exist, and a bad config', async () => {
    const noSecret = await app.inject({
      method: 'POST',
      url: '/api/alerts/channels',
      payload: { name: 'x', kind: 'slack', config: {}, secretName: 'missing' },
    });
    expect(noSecret.statusCode).toBe(400);

    await secret('k', 'v');
    const badUrl = await app.inject({
      method: 'POST',
      url: '/api/alerts/channels',
      payload: { name: 'x', kind: 'webhook', config: { url: 'ftp://x' }, secretName: 'k' },
    });
    expect(badUrl.statusCode).toBe(400);

    const badEmail = await app.inject({
      method: 'POST',
      url: '/api/alerts/channels',
      payload: {
        name: 'x',
        kind: 'email',
        config: {
          host: 'smtp.example.com',
          port: 587,
          secure: false,
          username: 'u',
          from: 'a@b.c',
          to: [],
        },
        secretName: 'k',
      },
    });
    expect(badEmail.statusCode).toBe(400);
  });

  it('creates, updates and deletes a rule, and enforces the duration law', async () => {
    const channel = await webhookChannel();
    const pipeline = createPipeline(app.db, { ownerId: 'local', name: 'P' });

    const noDuration = await app.inject({
      method: 'POST',
      url: '/api/alerts/rules',
      payload: { name: 'slow', on: 'long_running', channelId: channel.id },
    });
    expect(noDuration.statusCode).toBe(400);

    const created = await app.inject({
      method: 'POST',
      url: '/api/alerts/rules',
      payload: { name: 'fails', on: 'failed', channelId: channel.id, pipelineId: pipeline.id },
    });
    expect(created.statusCode).toBe(201);
    const rule = created.json<{ id: string }>();
    expect(created.json()).toMatchObject({
      pipelineId: pipeline.id,
      enabled: true,
      durationMs: null,
    });

    const toLong = await app.inject({
      method: 'PATCH',
      url: `/api/alerts/rules/${rule.id}`,
      payload: { on: 'long_running' },
    });
    expect(toLong.statusCode).toBe(400);
    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/alerts/rules/${rule.id}`,
      payload: { on: 'long_running', durationMs: 15 * 60_000, enabled: false },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({
      on: 'long_running',
      durationMs: 900_000,
      enabled: false,
    });

    // A channel a rule sends to cannot be deleted.
    const blocked = await app.inject({
      method: 'DELETE',
      url: `/api/alerts/channels/${channel.id}`,
    });
    expect(blocked.statusCode).toBe(409);

    const removed = await app.inject({ method: 'DELETE', url: `/api/alerts/rules/${rule.id}` });
    expect(removed.statusCode).toBe(204);
    const list = await app.inject({ method: 'GET', url: '/api/alerts/rules' });
    expect(list.json()).toEqual({ items: [] });
  });

  it("hides another owner's channels and rules, and refuses to point a rule at them", async () => {
    const channel = await webhookChannel();
    const rule = await app.inject({
      method: 'POST',
      url: '/api/alerts/rules',
      payload: { name: 'fails', on: 'failed', channelId: channel.id },
    });
    const ruleId = rule.json<{ id: string }>().id;

    giveAway(alertRules, ruleId);
    giveAway(alertChannels, channel.id);

    for (const url of [`/api/alerts/channels/${channel.id}`, `/api/alerts/rules/${ruleId}`]) {
      expect((await app.inject({ method: 'GET', url })).statusCode).toBe(404);
      expect((await app.inject({ method: 'DELETE', url })).statusCode).toBe(404);
      expect((await app.inject({ method: 'PATCH', url, payload: { name: 'x' } })).statusCode).toBe(
        404,
      );
    }
    expect((await app.inject({ method: 'GET', url: '/api/alerts/channels' })).json()).toEqual({
      items: [],
    });
    expect((await app.inject({ method: 'GET', url: '/api/alerts/rules' })).json()).toEqual({
      items: [],
    });

    const theirs = await app.inject({
      method: 'POST',
      url: '/api/alerts/rules',
      payload: { name: 'x', on: 'failed', channelId: channel.id },
    });
    expect(theirs.statusCode).toBe(400);

    const mine = await webhookChannelNamed('mine');
    const otherPipeline = createPipeline(app.db, { ownerId: 'someone-else', name: 'Q' });
    const theirPipeline = await app.inject({
      method: 'POST',
      url: '/api/alerts/rules',
      payload: { name: 'x', on: 'failed', channelId: mine.id, pipelineId: otherPipeline.id },
    });
    expect(theirPipeline.statusCode).toBe(400);
  });

  async function webhookChannelNamed(name: string): Promise<{ id: string }> {
    await secret(`${name}-key`, 'v');
    const res = await app.inject({
      method: 'POST',
      url: '/api/alerts/channels',
      payload: {
        name,
        kind: 'webhook',
        config: { url: 'https://hooks.example.com/z' },
        secretName: `${name}-key`,
      },
    });
    return res.json<{ id: string }>();
  }

  it('lists deliveries newest first with their pipeline, for the caller only', async () => {
    const channel = await webhookChannel();
    const pipeline = createPipeline(app.db, { ownerId: 'local', name: 'Nightly load' });
    const version = createPipelineVersion(app.db, {
      pipelineId: pipeline.id,
      params: [],
      outputs: [],
      nodes: [{ id: 'n1', type: 'llm_call', config: { prompt: 'p' }, position: { x: 0, y: 0 } }],
      edges: [],
      catalogVersion: CATALOG_VERSION,
    });
    const run = createRun(app.db, {
      ownerId: 'local',
      pipelineVersionId: version.id,
      triggerId: null,
      parentRunId: null,
      params: {},
    });
    const row = {
      ruleId: null,
      ruleName: 'Tell ops',
      channelId: channel.id,
      channelName: 'Ops hook',
      channelKind: 'webhook' as const,
      runId: run.id,
      event: 'failed' as const,
      attempts: 1,
      finishedAt: 2_000,
    };
    app.db
      .insert(alertDeliveries)
      .values([
        {
          ...row,
          id: 'adl_old',
          ownerId: 'local',
          status: 'sent',
          lastError: null,
          createdAt: 1_000,
        },
        {
          ...row,
          id: 'adl_new',
          ownerId: 'local',
          status: 'failed',
          lastError: 'the receiver answered HTTP 500',
          createdAt: 3_000,
        },
        {
          ...row,
          id: 'adl_theirs',
          ownerId: 'someone-else',
          status: 'sent',
          lastError: null,
          createdAt: 4_000,
        },
      ])
      .run();

    const res = await app.inject({ method: 'GET', url: '/api/alerts/deliveries' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      items: [
        {
          id: 'adl_new',
          status: 'failed',
          lastError: 'the receiver answered HTTP 500',
          pipelineId: pipeline.id,
          pipelineName: 'Nightly load',
          ruleName: 'Tell ops',
        },
        { id: 'adl_old', status: 'sent' },
      ],
      nextCursor: null,
    });
    expect(res.json<{ items: unknown[] }>().items).toHaveLength(2);

    const firstPage = await app.inject({ method: 'GET', url: '/api/alerts/deliveries?limit=1' });
    const { nextCursor } = firstPage.json<{ nextCursor: string }>();
    const second = await app.inject({
      method: 'GET',
      url: `/api/alerts/deliveries?limit=1&cursor=${encodeURIComponent(nextCursor)}`,
    });
    expect(second.json()).toMatchObject({ items: [{ id: 'adl_old' }], nextCursor: null });
  });
});
