import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { UpdateRequestSchema } from '@autonomy-studio/shared';
import { buildTestAppWithContext } from '../../__tests__/build-test-app.js';
import { feedServing, LATEST, makeInstall, RUNNING } from './fixtures.js';

interface AuditItem {
  payload: Record<string, unknown>;
}

async function audit(app: Awaited<ReturnType<typeof buildTestAppWithContext>>['app']) {
  const res = await app.inject({ method: 'GET', url: '/api/workspace/audit' });
  return res.json<{ items: AuditItem[] }>().items.map((i) => i.payload);
}

describe('update events', () => {
  it('records who requested an apply, from and to which version', async () => {
    const layout = makeInstall();
    const { app } = await buildTestAppWithContext({
      update: { layout, build: RUNNING, fetchImpl: feedServing(LATEST) },
    });
    await app.inject({
      method: 'POST',
      url: '/api/update/apply',
      payload: { version: LATEST.version },
    });
    const events = await audit(app);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'update.requested',
        action: 'apply',
        by: 'local',
        from: RUNNING.version,
        to: LATEST.version,
      }),
    );
    await app.close();
  });

  it('ingests a finished result exactly once, however often status is polled', async () => {
    const layout = makeInstall();
    const { app } = await buildTestAppWithContext({
      update: { layout, build: RUNNING, fetchImpl: feedServing(LATEST) },
    });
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
        outcome: 'succeeded',
        from: RUNNING.version,
        to: LATEST.version,
        finishedAt: '2026-12-06T10:00:00.000Z',
        message: null,
        rolledBack: false,
      }),
    );
    for (let i = 0; i < 3; i += 1) {
      await app.inject({ method: 'GET', url: '/api/update/status' });
    }
    const completed = (await audit(app)).filter((e) => e.type === 'update.completed');
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({
      outcome: 'succeeded',
      to: LATEST.version,
      by: 'local',
    });
    await app.close();
  });

  it('records a result no request of ours explains once, as itself, and does not call it pending', async () => {
    const layout = makeInstall();
    const { app } = await buildTestAppWithContext({
      update: { layout, build: RUNNING, fetchImpl: feedServing(LATEST) },
    });
    writeFileSync(
      layout.resultPath,
      JSON.stringify({
        id: 'upd_stale',
        action: 'apply',
        outcome: 'succeeded',
        from: '2026.11.01',
        to: '2026.12.01',
        finishedAt: '2026-12-01T10:00:00.000Z',
        message: null,
        rolledBack: false,
      }),
    );
    const first = await app.inject({ method: 'GET', url: '/api/update/status' });
    await app.inject({ method: 'GET', url: '/api/update/status' });
    // No request names it (a marker lost, or the agent ran a manual rollback),
    // but it happened and nobody recorded it: one event, keyed by its own id.
    expect(first.json<{ phase: string }>().phase).toBe('succeeded');
    const completed = (await audit(app)).filter((e) => e.type === 'update.completed');
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ updateId: 'upd_stale', by: 'updater' });
    await app.close();
  });
});
