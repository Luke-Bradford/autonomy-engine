import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  createConnection,
  createDataset,
  createPipeline,
  createPipelineVersion,
  getDataset,
} from '../../repo/index.js';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CATALOG_VERSION,
  DatasetReferencesResponseSchema,
  DatasetPreviewResultSchema,
  DatasetTablesResultSchema,
  DatasetSheetsResultSchema,
  DatasetSniffResultSchema,
} from '@autonomy-studio/shared';
import { eq } from 'drizzle-orm';
import { buildXlsx } from '../../connectors/__tests__/xlsx-fixtures.js';
import { seedDb } from '../../connectors/__tests__/sqlite-fixtures.js';
import { connections } from '../../db/schema.js';
import { cleanupTempRoots, tempRoot } from '../../connectors/__tests__/temp-roots.js';
import { buildTestApp } from '../../__tests__/build-test-app.js';

/** The store every fixture dataset lives in — a REAL owned connection, because
 * a write now has to prove the caller may bind to it. */
let store: string;

const bodyFor = (connectionId: string) => ({
  name: 'Customers CSV',
  connectionId,
  kind: 'delimited',
  config: { path: 'customers.csv', header: true },
  columns: [{ name: 'id', type: 'integer', nullable: false }],
});

describe('datasets routes', () => {
  let app: FastifyInstance;
  let body: ReturnType<typeof bodyFor>;

  beforeAll(async () => {
    app = await buildTestApp();
    store = createConnection(app.db, {
      ownerId: 'local',
      name: 'Warehouse',
      kind: 'fs',
      config: { roots: ['/data'] },
      secretRef: null,
    }).id;
    body = bodyFor(store);
  });

  afterAll(async () => {
    await app.close();
    cleanupTempRoots();
  });

  describe('GET /:id/references (#996 M9)', () => {
    it('returns the pipelines whose copy nodes bind the dataset, flagged when they no longer agree', async () => {
      const ds = createDataset(app.db, {
        ownerId: 'local',
        name: 'M9 target',
        kind: 'table',
        connectionId: store,
        config: { table: 'target' },
        columns: [{ name: 'id', type: 'string', nullable: false }],
      });
      const pipeline = createPipeline(app.db, { ownerId: 'local', name: 'M9 pipeline' });
      createPipelineVersion(app.db, {
        pipelineId: pipeline.id,
        params: [],
        outputs: [],
        nodes: [
          {
            id: 'copy1',
            type: 'copy',
            // Writes a column the dataset does not declare — the drift M9 exists
            // to surface, produced by a mapping pinned in an immutable version.
            config: {
              mapping: [{ source: 'id', sink: 'gone', type: 'string', onError: 'fail' }],
              mode: 'append',
            },
            connectionIds: { source: store, sink: store },
            datasetIds: { source: ds.id, sink: ds.id },
            position: { x: 0, y: 0 },
          },
        ],
        edges: [],
        catalogVersion: CATALOG_VERSION,
      });

      const res = await app.inject({ method: 'GET', url: `/api/datasets/${ds.id}/references` });
      expect(res.statusCode).toBe(200);
      // Parsed through the SHARED schema, so the route and the page cannot
      // disagree about the shape the page is about to render.
      const parsed = DatasetReferencesResponseSchema.parse(res.json());
      expect(parsed.references.map((r) => r.end)).toEqual(['source', 'sink']);
      expect(parsed.references[1]).toMatchObject({
        pipelineId: pipeline.id,
        pipelineName: 'M9 pipeline',
        status: 'disagrees',
        boundBy: ['latest'],
      });
      expect(parsed.dynamic).toEqual([]);
    });

    it('404s an unknown dataset rather than returning an empty list', async () => {
      // An empty list is a real answer ("nothing references this"), so a missing
      // dataset must not be able to produce one.
      const res = await app.inject({ method: 'GET', url: '/api/datasets/ds_nope/references' });
      expect(res.statusCode).toBe(404);
    });

    it('404s a dataset owned by someone else, before any walk', async () => {
      const foreign = createDataset(app.db, {
        ownerId: 'someone-else',
        name: 'Theirs',
        kind: 'table',
        connectionId: store,
        config: { table: 't' },
        columns: [],
      });
      const res = await app.inject({
        method: 'GET',
        url: `/api/datasets/${foreign.id}/references`,
      });
      expect(res.statusCode).toBe(404);
    });
  });

  it('full CRUD round-trip, owner-scoped', async () => {
    const createRes = await app.inject({ method: 'POST', url: '/api/datasets', payload: body });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json();
    expect(created.id).toMatch(/^ds_/);
    expect(created.resourceId).toMatch(/^res_/);
    expect(created.parameters).toEqual([]);

    const getRes = await app.inject({ method: 'GET', url: `/api/datasets/${created.id}` });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.json()).toEqual(created);

    const listRes = await app.inject({ method: 'GET', url: '/api/datasets' });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().items.map((d: { id: string }) => d.id)).toContain(created.id);

    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/datasets/${created.id}`,
      payload: { name: 'Renamed' },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().name).toBe('Renamed');

    const deleteRes = await app.inject({ method: 'DELETE', url: `/api/datasets/${created.id}` });
    expect(deleteRes.statusCode).toBe(204);
    expect(
      (await app.inject({ method: 'GET', url: `/api/datasets/${created.id}` })).statusCode,
    ).toBe(404);
  });

  // The #473 / §2.2 contract at the HTTP boundary: a create with no `columns`
  // must be REFUSED, never silently accepted as an empty declared schema.
  it('refuses a create with no columns', async () => {
    const { columns, ...noColumns } = body;
    void columns;
    const res = await app.inject({ method: 'POST', url: '/api/datasets', payload: noColumns });
    expect(res.statusCode).toBe(400);
  });

  it('refuses a column with no nullable', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/datasets',
      payload: { ...body, columns: [{ name: 'id', type: 'integer' }] },
    });
    expect(res.statusCode).toBe(400);
  });

  it('refuses an unknown kind', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/datasets',
      // #1405 — `parquet` was the example until it became a kind.
      payload: { ...body, kind: 'avro' },
    });
    expect(res.statusCode).toBe(400);
  });

  // #1600 OR41 C2b — Inline rows live in a Copy node, in no store.
  it('refuses a saved dataset of kind inline, on create and on patch', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/datasets',
      payload: { ...body, kind: 'inline', config: { content: '[]' } },
    });
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatch(/Inline rows are written in a Copy activity/);
    const created = await app.inject({ method: 'POST', url: '/api/datasets', payload: body });
    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/datasets/${created.json<{ id: string }>().id}`,
      payload: { kind: 'inline' },
    });
    expect(patched.statusCode).toBe(400);
  });

  // #2 L13b — the recorded Zod gotcha: `.default([])` applies even through
  // `.partial()`, so a PATCH that omits `parameters` must NOT reset the stored
  // allowlist. This is the failure that would permanently break every pipeline
  // bound to those parameters, and it is silent.
  it('a PATCH that omits parameters preserves the stored allowlist', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/datasets',
      payload: { ...body, parameters: ['path'] },
    });
    const created = createRes.json();
    expect(created.parameters).toEqual(['path']);

    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/datasets/${created.id}`,
      payload: { name: 'Just a rename' },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().parameters).toEqual(['path']);
    expect(getDataset(app.db, created.id)?.parameters).toEqual(['path']);
  });

  it('a client cannot stamp its own ownerId', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/datasets',
      payload: { ...body, ownerId: 'someone_else' },
    });
    expect(res.statusCode).toBe(201);
    expect(getDataset(app.db, res.json().id)?.ownerId).not.toBe('someone_else');
  });

  it('owner scoping: another owner’s row is filtered from list and 404s on get', async () => {
    const other = createDataset(app.db, {
      ownerId: 'someone_else',
      name: 'Theirs',
      connectionId: 'conn_theirs',
      kind: 'table',
      config: { schema: 'public', table: 'x' },
      columns: [{ name: 'id', type: 'integer', nullable: false }],
    });

    const listRes = await app.inject({ method: 'GET', url: '/api/datasets' });
    expect(listRes.json().items.map((d: { id: string }) => d.id)).not.toContain(other.id);

    expect((await app.inject({ method: 'GET', url: `/api/datasets/${other.id}` })).statusCode).toBe(
      404,
    );
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/datasets/${other.id}`,
          payload: { name: 'x' },
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (await app.inject({ method: 'DELETE', url: `/api/datasets/${other.id}` })).statusCode,
    ).toBe(404);
    // ...and it is still there.
    expect(getDataset(app.db, other.id)).not.toBeNull();
  });

  describe('POST /sheets (#1218)', () => {
    it('lists the sheets of a workbook inside the connection roots', async () => {
      const root = tempRoot('sheets-route-');
      const fsConn = createConnection(app.db, {
        ownerId: 'local',
        name: 'Sheets root',
        kind: 'fs',
        config: { roots: [root] },
        secretRef: null,
      });
      writeFileSync(
        join(root, 'book.xlsx'),
        buildXlsx({
          sheets: [
            { name: 'People', rows: [[{ kind: 'inline', text: 'name' }]] },
            { name: 'Costs', rows: [[{ kind: 'inline', text: 'amount' }]] },
          ],
        }),
      );

      const res = await app.inject({
        method: 'POST',
        url: '/api/datasets/sheets',
        payload: { connectionId: fsConn.id, path: join(root, 'book.xlsx') },
      });

      expect(res.statusCode).toBe(200);
      expect(DatasetSheetsResultSchema.parse(res.json())).toEqual({
        ok: true,
        sheets: ['People', 'Costs'],
      });
    });

    it('answers a refusal as a 200, so the form renders every failure in one place', async () => {
      const root = tempRoot('sheets-route-');
      const fsConn = createConnection(app.db, {
        ownerId: 'local',
        name: 'Empty root',
        kind: 'fs',
        config: { roots: [root] },
        secretRef: null,
      });

      const res = await app.inject({
        method: 'POST',
        url: '/api/datasets/sheets',
        payload: { connectionId: fsConn.id, path: join(root, 'nothing-here.xlsx') },
      });

      // NOT a 4xx: a file the operator has not created yet is an ordinary
      // authoring state, not a protocol fault.
      expect(res.statusCode).toBe(200);
      expect(res.json().ok).toBe(false);
    });

    // Authentication is not authorisation, and this route reads a FILE — so
    // binding to someone else's connection would read through their roots.
    it('refuses a connection that is not the caller’s, without disclosing which', async () => {
      const theirRoot = tempRoot('sheets-route-theirs-');
      const theirs = createConnection(app.db, {
        ownerId: 'someone_else',
        name: 'Their root',
        kind: 'fs',
        config: { roots: [theirRoot] },
        secretRef: null,
      });
      writeFileSync(
        join(theirRoot, 'secret.xlsx'),
        buildXlsx({ sheets: [{ name: 'Payroll', rows: [[{ kind: 'inline', text: 'x' }]] }] }),
      );

      const res = await app.inject({
        method: 'POST',
        url: '/api/datasets/sheets',
        payload: { connectionId: theirs.id, path: join(theirRoot, 'secret.xlsx') },
      });

      expect(res.statusCode).toBe(400);
      expect(res.json().message).not.toContain('Payroll');

      // The same existence-oracle rule the create path holds: "not yours" and
      // "no such connection" must be one sentence.
      const missing = await app.inject({
        method: 'POST',
        url: '/api/datasets/sheets',
        payload: { connectionId: 'conn_does_not_exist', path: 'book.xlsx' },
      });
      expect(missing.statusCode).toBe(400);
      expect(res.json().message.replace(theirs.id, 'X')).toBe(
        missing.json().message.replace('conn_does_not_exist', 'X'),
      );
    });

    it('rejects a body that is not a body', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/datasets/sheets',
        payload: { path: 'book.xlsx' },
      });
      expect(res.statusCode).toBe(400);
    });
  });

  // #1478 OR30 — a pasted file's format options, read from its first bytes.
  describe('POST /sniff (#1478)', () => {
    const fsStore = (root: string, ownerId = 'local') =>
      createConnection(app.db, {
        ownerId,
        name: `Sniff ${root}`,
        kind: 'fs',
        config: { roots: [root] },
        secretRef: null,
      }).id;

    it('answers the delimiter, quote, header row and encoding of a file inside the roots', async () => {
      const root = tempRoot('sniff-route-');
      writeFileSync(join(root, 'orders.csv'), 'id;item\n1;"apple; red"\n2;pear\n');
      const res = await app.inject({
        method: 'POST',
        url: '/api/datasets/sniff',
        payload: { connectionId: fsStore(root), path: join(root, 'orders.csv') },
      });
      expect(res.statusCode).toBe(200);
      expect(DatasetSniffResultSchema.parse(res.json())).toEqual({
        ok: true,
        format: { delimiter: ';', quote: '"', header: true, encoding: 'utf-8' },
      });
    });

    it('never reads outside the roots, and answers a refusal as a 200', async () => {
      const root = tempRoot('sniff-route-');
      const outside = tempRoot('sniff-route-outside-');
      writeFileSync(join(outside, 'secret.csv'), 'salary,name\n1,a\n');
      const res = await app.inject({
        method: 'POST',
        url: '/api/datasets/sniff',
        payload: { connectionId: fsStore(root), path: join(outside, 'secret.csv') },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().ok).toBe(false);
      expect(JSON.stringify(res.json())).not.toContain('salary');
    });

    it('refuses a gzipped file rather than guessing from compressed bytes', async () => {
      const root = tempRoot('sniff-route-');
      writeFileSync(join(root, 'a.csv.gz'), Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00]));
      const res = await app.inject({
        method: 'POST',
        url: '/api/datasets/sniff',
        payload: { connectionId: fsStore(root), path: join(root, 'a.csv.gz') },
      });
      expect(res.json()).toMatchObject({ ok: false, error: expect.stringMatching(/gzip/) });
    });

    it('refuses a connection that is not the caller’s, and one that is not a file system', async () => {
      const theirRoot = tempRoot('sniff-route-theirs-');
      writeFileSync(join(theirRoot, 'secret.csv'), 'salary\n1\n');
      const theirs = await app.inject({
        method: 'POST',
        url: '/api/datasets/sniff',
        payload: { connectionId: fsStore(theirRoot, 'someone_else'), path: 'secret.csv' },
      });
      expect(theirs.statusCode).toBe(400);

      const db = createConnection(app.db, {
        ownerId: 'local',
        name: 'Sniff sqlite',
        kind: 'sqlite',
        config: { roots: [theirRoot], path: join(theirRoot, 'x.db') },
        secretRef: null,
      });
      const notFs = await app.inject({
        method: 'POST',
        url: '/api/datasets/sniff',
        payload: { connectionId: db.id, path: 'x.csv' },
      });
      expect(notFs.json()).toMatchObject({ ok: false, error: expect.stringMatching(/fs/) });
    });
  });

  /** A caller's sqlite store holding `t (id, name)` with two rows. */
  const sqliteStore = (ownerId = 'local') => {
    const root = tempRoot('preview-route-');
    const path = seedDb(root, 2);
    return createConnection(app.db, {
      ownerId,
      name: 'Orders db',
      kind: 'sqlite',
      config: { roots: [root], path },
      secretRef: null,
    });
  };

  describe('POST /preview (#1600 C1q-c)', () => {
    const preview = (connectionId: string, sql = 'SELECT id, name FROM t ORDER BY id') =>
      app.inject({
        method: 'POST',
        url: '/api/datasets/preview',
        payload: {
          connectionId,
          source: { from: 'inline', inline: { kind: 'query', config: { sql } } },
        },
      });

    it('answers the first rows of an inline query on the caller’s connection', async () => {
      const res = await preview(sqliteStore().id);
      expect(res.statusCode).toBe(200);
      expect(DatasetPreviewResultSchema.parse(res.json())).toEqual({
        ok: true,
        rows: [
          { id: 1, name: 'row-1' },
          { id: 2, name: 'row-2' },
        ],
        truncated: false,
        columns: [
          { name: 'id', type: 'integer', nullable: false },
          { name: 'name', type: 'string', nullable: false },
        ],
      });
    });

    // The executor's readiness gate, before any secret is decrypted: a disabled
    // connection is not one a person can read through either.
    it('refuses a disabled connection', async () => {
      const conn = sqliteStore();
      app.db.update(connections).set({ enabled: false }).where(eq(connections.id, conn.id)).run();
      const res = await preview(conn.id);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: false, error: 'this connection is disabled' });
    });

    it('refuses a connection that is not the caller’s, without disclosing which', async () => {
      const theirs = sqliteStore('someone_else');
      const res = await preview(theirs.id);
      expect(res.statusCode).toBe(400);
      expect(res.body).not.toContain('row-1');
      const missing = await preview('conn_does_not_exist');
      expect(missing.statusCode).toBe(400);
      expect(res.json().message.replace(theirs.id, 'X')).toBe(
        missing.json().message.replace('conn_does_not_exist', 'X'),
      );
    });

    it('rejects a body that is not a body', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/datasets/preview',
        payload: { connectionId: store, source: { from: 'dataset', datasetId: 'x' } },
      });
      expect(res.statusCode).toBe(400);
    });
  });

  describe('POST /tables (#1600 C1q-c)', () => {
    const tables = (connectionId: string) =>
      app.inject({ method: 'POST', url: '/api/datasets/tables', payload: { connectionId } });

    it('lists the tables of the caller’s connection', async () => {
      const res = await tables(sqliteStore().id);
      expect(res.statusCode).toBe(200);
      expect(DatasetTablesResultSchema.parse(res.json())).toEqual({
        ok: true,
        tables: [{ schema: null, name: 't' }],
        truncated: false,
      });
    });

    // Preview's gate: readiness before any secret is decrypted.
    it('refuses a disabled connection', async () => {
      const conn = sqliteStore();
      app.db.update(connections).set({ enabled: false }).where(eq(connections.id, conn.id)).run();
      const res = await tables(conn.id);
      expect(res.json()).toEqual({ ok: false, error: 'this connection is disabled' });
    });

    it('refuses a connection that is not the caller’s, without disclosing which', async () => {
      const theirs = sqliteStore('someone_else');
      const res = await tables(theirs.id);
      expect(res.statusCode).toBe(400);
      const missing = await tables('conn_does_not_exist');
      expect(missing.statusCode).toBe(400);
      expect(res.json().message.replace(theirs.id, 'X')).toBe(
        missing.json().message.replace('conn_does_not_exist', 'X'),
      );
    });

    it('refuses a store an inline Table cannot live in', async () => {
      const res = await tables(store);
      expect(res.json()).toEqual({ ok: false, error: "a 'fs' connection has no tables to list" });
    });

    it('rejects a body that is not a body', async () => {
      const res = await app.inject({ method: 'POST', url: '/api/datasets/tables', payload: {} });
      expect(res.statusCode).toBe(400);
    });
  });

  // Authentication is not authorisation. `connectionId` is raw HTTP input, so a
  // logged-in caller must still be shown to own the store it names.
  it('refuses a create binding to a connection that is not the caller’s', async () => {
    const theirs = createConnection(app.db, {
      ownerId: 'someone_else',
      name: 'Their warehouse',
      kind: 'fs',
      config: { roots: ['/theirs'] },
      secretRef: null,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/datasets',
      payload: bodyFor(theirs.id),
    });
    expect(res.statusCode).toBe(400);
    // The message must not distinguish "not yours" from "no such connection" —
    // that difference is the existence oracle a prober is after.
    const missing = await app.inject({
      method: 'POST',
      url: '/api/datasets',
      payload: bodyFor('conn_does_not_exist'),
    });
    expect(missing.statusCode).toBe(400);
    expect(res.json().message.replace(theirs.id, 'X')).toBe(
      missing.json().message.replace('conn_does_not_exist', 'X'),
    );
  });

  it('refuses a PATCH that re-points a dataset at someone else’s connection', async () => {
    const theirs = createConnection(app.db, {
      ownerId: 'someone_else',
      name: 'Their other warehouse',
      kind: 'fs',
      config: { roots: ['/theirs'] },
      secretRef: null,
    });
    const created = (
      await app.inject({ method: 'POST', url: '/api/datasets', payload: body })
    ).json();

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/datasets/${created.id}`,
      payload: { connectionId: theirs.id },
    });
    expect(res.statusCode).toBe(400);
    expect(getDataset(app.db, created.id)?.connectionId).toBe(store);
  });

  it('a PATCH that omits connectionId leaves the checked binding alone', async () => {
    const created = (
      await app.inject({ method: 'POST', url: '/api/datasets', payload: body })
    ).json();
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/datasets/${created.id}`,
      payload: { name: 'Renamed only' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().connectionId).toBe(store);
  });

  it('404s for a missing dataset', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/datasets/ds_nope' });
    expect(res.statusCode).toBe(404);
  });
});
