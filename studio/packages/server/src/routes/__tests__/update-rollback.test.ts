import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { UpdateRequestSchema } from '@autonomy-studio/shared';
import { buildTestAppWithContext } from '../../__tests__/build-test-app.js';
import { feedServing, LATEST, makeInstall, RUNNING } from '../../update/__tests__/fixtures.js';

async function appWith(withPrevious: boolean) {
  const layout = makeInstall();
  if (withPrevious) mkdirSync(layout.appPrevious, { recursive: true });
  const ctx = await buildTestAppWithContext({
    update: { layout, build: RUNNING, fetchImpl: feedServing(LATEST) },
  });
  return { ...ctx, layout };
}

describe('POST /api/update/rollback', () => {
  it('writes a rollback marker and answers 202 when app-previous exists', async () => {
    const { app, layout } = await appWith(true);
    const res = await app.inject({ method: 'POST', url: '/api/update/rollback' });
    expect(res.statusCode).toBe(202);
    const req = UpdateRequestSchema.parse(JSON.parse(readFileSync(layout.requestPath, 'utf8')));
    expect(req.action).toBe('rollback');
    expect(req.to).toBeNull();
    await app.close();
  });

  it('refuses when there is no previous generation to return to', async () => {
    const { app, layout } = await appWith(false);
    const res = await app.inject({ method: 'POST', url: '/api/update/rollback' });
    expect(res.statusCode).toBe(409);
    expect(existsSync(layout.requestPath)).toBe(false);
    await app.close();
  });

  it('shows rollbackAvailable on status', async () => {
    const { app } = await appWith(true);
    const res = await app.inject({ method: 'GET', url: '/api/update/status' });
    expect(res.json<{ rollbackAvailable: boolean }>().rollbackAvailable).toBe(true);
    await app.close();
  });
});
