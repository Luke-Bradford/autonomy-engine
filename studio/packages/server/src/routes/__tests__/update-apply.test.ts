import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { UpdateRequestSchema } from '@autonomy-studio/shared';
import { buildTestAppWithContext } from '../../__tests__/build-test-app.js';
import { feedServing, LATEST, makeInstall, RUNNING } from '../../update/__tests__/fixtures.js';

async function appWith(over: { feed?: unknown; managed?: boolean } = {}) {
  const layout = makeInstall();
  const ctx = await buildTestAppWithContext({
    update: {
      layout: over.managed === false ? null : layout,
      build: RUNNING,
      fetchImpl: feedServing(over.feed ?? LATEST),
    },
  });
  return { ...ctx, layout };
}

describe('POST /api/update/apply', () => {
  it('writes the marker the updater watches and answers 202 without restarting anything', async () => {
    const { app, layout } = await appWith();
    const res = await app.inject({
      method: 'POST',
      url: '/api/update/apply',
      payload: { version: LATEST.version },
    });
    expect(res.statusCode).toBe(202);
    expect(existsSync(layout.requestPath)).toBe(true);
    const req = UpdateRequestSchema.parse(JSON.parse(readFileSync(layout.requestPath, 'utf8')));
    expect(req.action).toBe('apply');
    expect(req.from).toBe(RUNNING.version);
    expect(req.to?.version).toBe(LATEST.version);
    expect(req.to?.sha256).toBe(LATEST.sha256);
    expect(req.requestedBy).toBe('local');
    await app.close();
  });

  it('refuses a version that is not the published latest', async () => {
    const { app, layout } = await appWith();
    const res = await app.inject({
      method: 'POST',
      url: '/api/update/apply',
      payload: { version: '1999.01.01' },
    });
    expect(res.statusCode).toBe(409);
    expect(existsSync(layout.requestPath)).toBe(false);
    await app.close();
  });

  it('refuses an artifact built for another architecture, loudly, before writing anything', async () => {
    const { app, layout } = await appWith({ feed: { ...LATEST, arch: 'x64' } });
    const res = await app.inject({
      method: 'POST',
      url: '/api/update/apply',
      payload: { version: LATEST.version },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json<{ message: string }>().message).toMatch(/x64/);
    expect(existsSync(layout.requestPath)).toBe(false);
    await app.close();
  });

  it('refuses when the published manifest is a phase-1 one with no checksum to verify against', async () => {
    const { version, commit, builtAt, arch } = LATEST;
    const { app, layout } = await appWith({ feed: { version, commit, builtAt, arch } });
    const res = await app.inject({
      method: 'POST',
      url: '/api/update/apply',
      payload: { version },
    });
    expect(res.statusCode).toBe(409);
    expect(existsSync(layout.requestPath)).toBe(false);
    await app.close();
  });

  it('refuses a second request while one is pending', async () => {
    const { app } = await appWith();
    const body = { version: LATEST.version };
    expect(
      (await app.inject({ method: 'POST', url: '/api/update/apply', payload: body })).statusCode,
    ).toBe(202);
    const second = await app.inject({ method: 'POST', url: '/api/update/apply', payload: body });
    expect(second.statusCode).toBe(409);
    await app.close();
  });

  it('refuses on an install the updater does not manage (a dev checkout)', async () => {
    const { app } = await appWith({ managed: false });
    const res = await app.inject({
      method: 'POST',
      url: '/api/update/apply',
      payload: { version: LATEST.version },
    });
    expect(res.statusCode).toBe(409);
    await app.close();
  });

  it('refuses a malformed body', async () => {
    const { app } = await appWith();
    const res = await app.inject({ method: 'POST', url: '/api/update/apply', payload: {} });
    expect(res.statusCode).toBe(400);
    await app.close();
  });
});

describe('GET /api/update/status', () => {
  it('reports idle, then pending after an apply', async () => {
    const { app } = await appWith();
    const idle = await app.inject({ method: 'GET', url: '/api/update/status' });
    expect(idle.json<{ phase: string; managed: boolean }>()).toMatchObject({
      phase: 'idle',
      managed: true,
    });
    await app.inject({
      method: 'POST',
      url: '/api/update/apply',
      payload: { version: LATEST.version },
    });
    const pending = await app.inject({ method: 'GET', url: '/api/update/status' });
    expect(pending.json<{ phase: string }>().phase).toBe('pending');
    await app.close();
  });

  it('reports a failed attempt with the message naming the rollback', async () => {
    const { app, layout } = await appWith();
    await app.inject({
      method: 'POST',
      url: '/api/update/apply',
      payload: { version: LATEST.version },
    });
    const req = UpdateRequestSchema.parse(JSON.parse(readFileSync(layout.requestPath, 'utf8')));
    writeFileSync(
      layout.resultPath,
      JSON.stringify({
        id: req.id,
        action: 'apply',
        outcome: 'failed',
        from: RUNNING.version,
        to: LATEST.version,
        finishedAt: '2026-12-06T10:00:00.000Z',
        message: 'the new build did not answer /health; restored the previous one',
        rolledBack: true,
      }),
    );
    const res = await app.inject({ method: 'GET', url: '/api/update/status' });
    const body = res.json<{ phase: string; result: { message: string } }>();
    expect(body.phase).toBe('failed');
    expect(body.result.message).toMatch(/health/);
    await app.close();
  });

  it('treats a half-written result file as still pending, not as an error', async () => {
    const { app, layout } = await appWith();
    await app.inject({
      method: 'POST',
      url: '/api/update/apply',
      payload: { version: LATEST.version },
    });
    mkdirSync(layout.state, { recursive: true });
    writeFileSync(layout.resultPath, '{"id":');
    const res = await app.inject({ method: 'GET', url: '/api/update/status' });
    expect(res.statusCode).toBe(200);
    expect(res.json<{ phase: string }>().phase).toBe('pending');
    await app.close();
  });
});
