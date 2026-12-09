import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CANONICAL_COLUMNS,
  CANONICAL_MAPPING,
  CANONICAL_ROWS,
  benchGcs,
  benchGcsConfig,
  sqliteStore,
} from '../../conformance/backends.js';
import { type FakeGcs } from '../../conformance/fake-gcs.js';
import { createHarness, onlyOutputs, type Harness } from '../../conformance/harness.js';
import { DatasetIoError } from '../dataset-io-error.js';
import { gcsAdapter } from '../gcs.js';
import {
  GCS_READ_ONLY_SCOPE,
  gcsBytes,
  gcsListFolder,
  gcsTargetFrom,
  type GcsTarget,
} from '../gcs-client.js';

/**
 * #1404 OR13 S5a — the `gcs` connector end to end: a connection probe, and a
 * rows Copy from a CSV in a bucket into SQLite, through the real app and
 * executor, signed in as a service account.
 *
 * The first block runs against `fake-gcs.ts`, an in-process GCS whose token
 * endpoint checks the signed assertion, so it runs everywhere, CI included.
 * The second runs the same reads against a REAL emulator when one is named by
 * the `STUDIO_TEST_GCS_*` variables, and is skipped otherwise.
 */

const CSV =
  'id,name,score,active,born,note\n' +
  '1,Zoë,1.5,true,2001-02-03,first\n' +
  '2,東京,-2.25,false,1999-12-31,\n' +
  '3,rocket 🚀,0,true,2024-02-29,leap\n';

/** {@link CSV}'s first row, and its other two: one source split across two files. */
const ROWS_A = 'id,name,score,active,born,note\n1,Zoë,1.5,true,2001-02-03,first\n';
const ROWS_B =
  'id,name,score,active,born,note\n2,東京,-2.25,false,1999-12-31,\n3,rocket 🚀,0,true,2024-02-29,leap\n';

let h: Harness;
let gcs: FakeGcs;
let seq = 0;

beforeAll(async () => {
  h = await createHarness();
  gcs = await benchGcs();
});
afterAll(async () => {
  await h?.close();
});

/** A fresh prefix and a `gcs` connection confined to it. */
async function connection(
  secret?: string,
  extra: Record<string, unknown> = {},
): Promise<{ prefix: string; config: Record<string, unknown>; connectionId: string }> {
  const prefix = `t${++seq}`;
  const config = { ...benchGcsConfig(gcs, prefix), ...extra };
  const connectionId = await h.createConnection({
    kind: 'gcs',
    config,
    secret: secret ?? gcs.keyFile(),
  });
  return { prefix, config, connectionId };
}

/** Copy a delimited dataset on `connectionId` into a new SQLite table. */
async function copyFrom(connectionId: string, datasetConfig: Record<string, unknown>) {
  const sink = await sqliteStore(h);
  const address = await sink.sinkAddress();
  const sourceId = await h.createDataset({
    connectionId,
    kind: 'delimited',
    config: { header: true, dateFormat: 'yyyy-MM-dd', ...datasetConfig },
  });
  const sinkId = await h.createDataset({
    connectionId: sink.connectionId,
    kind: address.kind,
    config: address.config,
    columns: CANONICAL_COLUMNS,
  });
  const result = await h.runDoc({
    nodes: [
      {
        id: 'n',
        type: 'copy',
        position: { x: 0, y: 0 },
        connectionIds: { source: connectionId, sink: sink.connectionId },
        datasetIds: { source: sourceId, sink: sinkId },
        config: { mapping: CANONICAL_MAPPING, mode: 'append' },
      },
    ],
  });
  return { result, readBack: () => sink.readBack(address) };
}

const target = (secret = gcs.keyFile()): GcsTarget =>
  gcsTargetFrom({ bucket: gcs.bucket, endpoint: gcs.endpoint, timeoutMs: 5_000 }, secret);

describe('gcs against the in-process fake', () => {
  it('passes its probe, signing in with a read-only scope', async () => {
    const { config } = await connection();
    expect(await gcsAdapter.testConnection(config, gcs.keyFile())).toEqual({
      ok: true,
      probed: 'liveness',
    });
    expect(gcs.lastScope).toBe(GCS_READ_ONLY_SCOPE);
  });

  it('fails its probe with a wrong key, as permanent, and never says the key', async () => {
    const { config } = await connection();
    const wrong = gcs.keyFile(true);
    const before = gcs.requests.length;
    const result = await gcsAdapter.testConnection(config, wrong);
    expect(result.ok).toBe(false);
    const error = (result as { error: string }).error;
    expect(error).toContain('400 invalid_grant: Invalid JWT Signature.');
    expect(error).not.toContain('PRIVATE KEY');
    expect(error).not.toContain(JSON.parse(wrong).private_key.slice(40, 80));
    // No storage request is sent without a token.
    expect(gcs.requests.length).toBe(before);
    await expect(gcsBytes(target(wrong), 'x.csv', undefined).next()).rejects.toMatchObject({
      kind: 'permanent',
    });
  });

  it('refuses a secret that is not a key file, before any request', async () => {
    const { config } = await connection();
    const before = gcs.tokenRequests;
    const result = await gcsAdapter.testConnection(config, 'sk-not-a-key-file');
    expect(result).toMatchObject({ ok: false });
    expect((result as { error: string }).error).toContain("service account's JSON key file");
    expect((result as { error: string }).error).not.toContain('sk-not-a-key-file');
    expect(gcs.tokenRequests).toBe(before);
  });

  it('refuses its probe with no secret, before any request', async () => {
    const { config } = await connection();
    const before = gcs.tokenRequests;
    expect(await gcsAdapter.testConnection(config, null)).toMatchObject({ ok: false });
    expect(gcs.tokenRequests).toBe(before);
  });

  it('refuses a dispatch with no secret, as postgres is refused', async () => {
    const { connectionId } = await connection();
    const res = await h.app.inject({ method: 'GET', url: `/api/connections/${connectionId}` });
    expect(res.json()).toMatchObject({ secretStatus: 'ready' });
    const bare = await h.createConnection({ kind: 'gcs', config: benchGcsConfig(gcs, 'bare') });
    const stored = await h.app.inject({ method: 'GET', url: `/api/connections/${bare}` });
    expect(stored.json()).toMatchObject({ secretStatus: 'needs_secret' });
    const before = gcs.requests.length;
    const { result } = await copyFrom(bare, { path: 'people.csv' });
    expect(result.status).toBe('failure');
    expect(gcs.requests.length).toBe(before);
  });

  it('copies a CSV in a bucket into SQLite, signing in once', async () => {
    const { prefix, connectionId } = await connection();
    gcs.put(`${prefix}/in/people.csv`, CSV);
    const { result, readBack } = await copyFrom(connectionId, { path: 'in/people.csv' });
    expect(onlyOutputs(result, 'n')).toMatchObject({ rowsRead: 3, rowsWritten: 3, rowsFailed: 0 });
    expect((await readBack()).map((r) => r.name)).toEqual(CANONICAL_ROWS.map((r) => r.name));
  });

  it('copies a gzipped CSV', async () => {
    const { prefix, connectionId } = await connection();
    gcs.put(`${prefix}/people.csv.gz`, gzipSync(Buffer.from(CSV, 'utf8')));
    const { result } = await copyFrom(connectionId, {
      path: 'people.csv.gz',
      compression: 'gzip',
    });
    expect(onlyOutputs(result, 'n')).toMatchObject({ rowsRead: 3, rowsWritten: 3 });
  });

  it('reads an object whose name has a space and a plus', async () => {
    const { prefix, connectionId } = await connection();
    gcs.put(`${prefix}/in dir/a+b.csv`, CSV);
    const { result } = await copyFrom(connectionId, { path: 'in dir/a+b.csv' });
    expect(onlyOutputs(result, 'n')).toMatchObject({ rowsRead: 3 });
  });

  it('refuses a path that climbs out of the prefix, before any object is read', async () => {
    const { prefix, connectionId } = await connection();
    gcs.put(`${prefix}-secret/people.csv`, CSV);
    const before = gcs.requests.length;
    const { result } = await copyFrom(connectionId, { path: `../${prefix}-secret/people.csv` });
    expect(result.status).toBe('failure');
    expect(result.failures.get('n')?.join(' ')).toContain('must not contain . or .. segments');
    expect(gcs.requests.length).toBe(before);
  });

  it('fails a missing object as permanent, naming the reason and not the URL', async () => {
    const { connectionId } = await connection();
    const { result } = await copyFrom(connectionId, { path: 'nowhere.csv' });
    expect(result.status).toBe('failure');
    const failure = result.failures.get('n')?.join(' ') ?? '';
    expect(failure).toContain('404 notFound');
    expect(failure).toContain(`gs://${gcs.bucket}/`);
    expect(failure).not.toContain('storage/v1');
    expect(failure).not.toContain('ya29');
  });

  it('classifies a 503 as transient and a 403 as permanent', async () => {
    const drain = async () => {
      for await (const _chunk of gcsBytes(target(), 'any.csv', undefined)) void _chunk;
    };
    gcs.failNext(503, 'backendError');
    await expect(drain()).rejects.toMatchObject({ kind: 'transient' });
    gcs.failNext(403, 'forbidden');
    const denied = await drain().catch((err: unknown) => err);
    expect(denied).toBeInstanceOf(DatasetIoError);
    expect(denied).toMatchObject({ kind: 'permanent' });
  });

  it('signs in again once a token is within five minutes of expiry', async () => {
    // A key file of its own, so no earlier test's cached token answers.
    const secret = JSON.stringify({ ...JSON.parse(gcs.keyFile()), client_id: `c${++seq}` });
    gcs.tokenLifetime(240);
    try {
      const before = gcs.tokenRequests;
      await gcsListFolder(target(secret), '', { maxEntries: 10_000, signal: undefined });
      await gcsListFolder(target(secret), '', { maxEntries: 10_000, signal: undefined });
      expect(gcs.tokenRequests - before).toBe(2);
    } finally {
      gcs.tokenLifetime(3600);
    }
    const before = gcs.tokenRequests;
    const fresh = JSON.stringify({ ...JSON.parse(gcs.keyFile()), client_id: `c${++seq}` });
    await gcsListFolder(target(fresh), '', { maxEntries: 10_000, signal: undefined });
    await gcsListFolder(target(fresh), '', { maxEntries: 10_000, signal: undefined });
    expect(gcs.tokenRequests - before).toBe(1);
  });

  it('cancels a read whose signal is already aborted', async () => {
    const { prefix } = await connection();
    gcs.put(`${prefix}/a.csv`, CSV);
    const controller = new AbortController();
    controller.abort();
    const read = async () => {
      for await (const _chunk of gcsBytes(target(), `${prefix}/a.csv`, controller.signal)) {
        void _chunk;
      }
    };
    await expect(read()).rejects.toMatchObject({ kind: 'cancelled' });
  });

  it('refuses an activity it does not run yet', async () => {
    const { connectionId } = await connection();
    const result = await h.runDoc({
      nodes: [
        {
          id: 'n',
          type: 'delete',
          position: { x: 0, y: 0 },
          connectionId,
          config: { pathType: 'file', path: 'a.csv' },
        },
      ],
    });
    expect(result.status).toBe('failure');
  });
});

describe('#1404 OR13 S5a — wildcard paths on GCS', () => {
  it('copies every object the file name matches, in name order, and no other', async () => {
    const { prefix, connectionId } = await connection();
    gcs.put(`${prefix}/in/2026/b.csv`, ROWS_B);
    gcs.put(`${prefix}/in/2026/a.csv`, ROWS_A);
    gcs.put(`${prefix}/in/2026/c.txt`, ROWS_A);
    gcs.put(`${prefix}/in/2026/sub/d.csv`, ROWS_A);
    gcs.put(`${prefix}/in/2026x.csv`, ROWS_A);
    const { result, readBack } = await copyFrom(connectionId, { path: 'in/2026/*.csv' });
    expect(onlyOutputs(result, 'n')).toMatchObject({ rowsRead: 3, rowsWritten: 3, rowsFailed: 0 });
    expect((await readBack()).map((r) => r.name)).toEqual(CANONICAL_ROWS.map((r) => r.name));
  });

  it('refuses when no object matches, rather than copying zero rows', async () => {
    const { prefix, connectionId } = await connection();
    gcs.put(`${prefix}/in/a.txt`, ROWS_A);
    const { result } = await copyFrom(connectionId, { path: 'in/*.csv' });
    expect(result.status).toBe('failure');
    expect(result.failures.get('n')?.join(' ')).toContain("no file matches '*.csv'");
  });

  it('lists a folder across pages, without its subfolders or a folder placeholder', async () => {
    const { prefix } = await connection();
    for (const name of ['a', 'b', 'c', 'd', 'e']) gcs.put(`${prefix}/p/${name}.csv`, ROWS_A);
    gcs.put(`${prefix}/p/`, '');
    gcs.put(`${prefix}/p/sub/x.csv`, ROWS_A);
    gcs.put(`${prefix}/p/sub/y.csv`, ROWS_A);
    const names = await gcsListFolder(target(), `${prefix}/p/`, {
      maxEntries: 100,
      signal: undefined,
      pageSize: 2,
    });
    expect(names).toEqual(['a', 'b', 'c', 'd', 'e'].map((n) => `${prefix}/p/${n}.csv`));
  });

  it('refuses a folder over the list limit', async () => {
    const { prefix } = await connection();
    for (const name of ['a', 'b', 'c']) gcs.put(`${prefix}/q/${name}.csv`, ROWS_A);
    await expect(
      gcsListFolder(target(), `${prefix}/q/`, { maxEntries: 2, signal: undefined }),
    ).rejects.toMatchObject({ kind: 'permanent' });
  });
});

// A real GCS emulator (fake-gcs-server), named by the environment. SKIPPED is
// not PASSED: CI runs this once its workflow starts an emulator service and
// sets these variables. The emulator takes any bearer token, so the sign-in
// still goes to the in-process fake's token endpoint, which checks it.

const LIVE_ENDPOINT = process.env['STUDIO_TEST_GCS_ENDPOINT'];

describe.skipIf(LIVE_ENDPOINT === undefined)('gcs against a live emulator', () => {
  const bucket = process.env['STUDIO_TEST_GCS_BUCKET'] ?? 'studio-test';
  const config = {
    bucket,
    prefix: `studio-${process.pid}-${Date.now()}`,
    endpoint: LIVE_ENDPOINT ?? '',
  };

  /** Upload an object the way a fixture lands; the connector itself only reads. */
  async function putObject(name: string, body: Buffer): Promise<void> {
    const url = `${config.endpoint}/upload/storage/v1/b/${bucket}/o?uploadType=media&name=${encodeURIComponent(`${config.prefix}/${name}`)}`;
    const res = await fetch(url, { method: 'POST', body });
    if (!res.ok) throw new Error(`fixture upload ${name} failed: ${res.status}`);
  }

  beforeAll(async () => {
    const made = await fetch(`${config.endpoint}/storage/v1/b`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: bucket }),
    });
    if (!made.ok && made.status !== 409) throw new Error(`bucket create failed: ${made.status}`);
    await putObject('people.csv', Buffer.from(CSV, 'utf8'));
    await putObject('people.csv.gz', gzipSync(Buffer.from(CSV, 'utf8')));
    await putObject('in/part-1.csv', Buffer.from(ROWS_A));
    await putObject('in/part-2.csv', Buffer.from(ROWS_B));
  });

  async function live(): Promise<string> {
    return h.createConnection({ kind: 'gcs', config, secret: gcs.keyFile() });
  }

  it('passes its probe', async () => {
    expect(await gcsAdapter.testConnection(config, gcs.keyFile())).toEqual({
      ok: true,
      probed: 'liveness',
    });
  });

  it('copies a CSV, a gzipped CSV and a wildcard folder', async () => {
    const connectionId = await live();
    for (const dataset of [
      { path: 'people.csv' },
      { path: 'people.csv.gz', compression: 'gzip' },
      { path: 'in/*.csv' },
    ]) {
      const { result, readBack } = await copyFrom(connectionId, dataset);
      expect(onlyOutputs(result, 'n')).toMatchObject({ rowsRead: 3, rowsWritten: 3 });
      expect((await readBack()).map((r) => r.name)).toEqual(CANONICAL_ROWS.map((r) => r.name));
    }
  });

  it('fails a wrong key as permanent, and never says the key', async () => {
    const wrong = gcs.keyFile(true);
    const result = await gcsAdapter.testConnection(config, wrong);
    expect(result.ok).toBe(false);
    expect((result as { error: string }).error).not.toContain('PRIVATE KEY');
  });
});
