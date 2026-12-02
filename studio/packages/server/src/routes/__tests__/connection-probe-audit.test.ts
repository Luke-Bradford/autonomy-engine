import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { listWorkspaceEventsPage } from '../../repo/index.js';
import { buildTestAppWithContext } from '../../__tests__/build-test-app.js';

/**
 * #1203 — a connection probe opens a socket to an operator-named host, so each
 * attempt leaves a `connection.probed` workspace-audit record: the kind, the
 * destination-identifying config KEYS and the verdict. Never a secret, never a
 * config value.
 */
describe('connection probes are audited', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    ({ app } = await buildTestAppWithContext());
  });
  afterAll(async () => {
    await app.close();
  });

  const events = () =>
    listWorkspaceEventsPage(app.db, 'local', { limit: 50 }, 'asc').items.map((e) => e.payload);

  const pgConfig = { host: '127.0.0.1', port: 1, database: 'app', user: 'app', sslmode: 'disable' };

  it('records a draft probe with its kind, destination keys and verdict — no secret', async () => {
    const before = events().length;
    const res = await app.inject({
      method: 'POST',
      url: '/api/connections/test',
      payload: { kind: 'postgres', config: pgConfig, secret: 'hunter2-secret' },
    });
    expect(res.statusCode).toBe(200);
    const fresh = events().slice(before);
    expect(fresh).toEqual([
      {
        type: 'connection.probed',
        kind: 'postgres',
        connectionId: null,
        connectionName: null,
        destinationKeys: ['host', 'port', 'database'],
        ok: false,
        by: 'local',
      },
    ]);
    const text = JSON.stringify(fresh);
    expect(text).not.toContain('hunter2-secret');
    expect(text).not.toContain('127.0.0.1');
  });

  it('records a saved-row probe against the row it tested', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/connections',
      payload: { name: 'Orders pg', kind: 'postgres', config: pgConfig, secret: 'stored-pw' },
    });
    const id = created.json().id as string;
    const before = events().length;
    await app.inject({ method: 'POST', url: `/api/connections/${id}/test`, payload: {} });
    const fresh = events().slice(before);
    expect(fresh).toMatchObject([
      {
        type: 'connection.probed',
        kind: 'postgres',
        connectionId: id,
        connectionName: 'Orders pg',
        destinationKeys: ['host', 'port', 'database'],
        ok: false,
      },
    ]);
    expect(JSON.stringify(fresh)).not.toContain('stored-pw');
  });

  it('records a probe the secret guard refused, and writes nothing for a 404', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/connections',
      payload: { name: 'Guarded', kind: 'postgres', config: pgConfig, secret: 'stored-pw' },
    });
    const id = created.json().id as string;
    const before = events().length;
    const refused = await app.inject({
      method: 'POST',
      url: `/api/connections/${id}/test`,
      payload: { config: { ...pgConfig, host: 'attacker.example' } },
    });
    expect(refused.json()).toMatchObject({ ok: false });
    expect(events().slice(before)).toMatchObject([
      { type: 'connection.probed', connectionId: id, ok: false },
    ]);

    const missing = events().length;
    const gone = await app.inject({
      method: 'POST',
      url: '/api/connections/conn_nope/test',
      payload: {},
    });
    expect(gone.statusCode).toBe(404);
    expect(events().length).toBe(missing);
  });
});
