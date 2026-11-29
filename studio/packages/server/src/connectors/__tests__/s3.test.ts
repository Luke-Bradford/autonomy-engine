import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CANONICAL_COLUMNS,
  CANONICAL_MAPPING,
  CANONICAL_ROWS,
  benchS3,
  benchS3Config,
  sqliteStore,
} from '../../conformance/backends.js';
import { FAKE_S3_CREDENTIALS, type FakeS3 } from '../../conformance/fake-s3.js';
import { createHarness, onlyOutputs, type Harness } from '../../conformance/harness.js';
import { DatasetIoError } from '../dataset-io-error.js';
import { s3Adapter } from '../s3.js';
import { s3ListFolder, s3ObjectBytes, s3PutObject, type S3Target } from '../s3-client.js';

/**
 * #1404 OR13 S1 — the `s3` connector end to end: a connection probe, and a
 * rows Copy from a CSV on S3 into SQLite, through the real app and executor.
 *
 * The first block runs against `fake-s3.ts`, an in-process S3 that checks each
 * request's signature, so it runs everywhere, CI included. The second runs the
 * same reads against a REAL S3-compatible server (S3Mock in CI) when one is named by
 * the `STUDIO_TEST_S3_*` variables, and is skipped otherwise.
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
let s3: FakeS3;
let seq = 0;

beforeAll(async () => {
  h = await createHarness();
  s3 = await benchS3();
});
afterAll(async () => {
  await h?.close();
});

/** A fresh prefix and an `s3` connection confined to it. */
async function connection(secret = FAKE_S3_CREDENTIALS.secretAccessKey) {
  const prefix = `t${++seq}`;
  const config = benchS3Config(s3, prefix);
  const connectionId = await h.createConnection({ kind: 's3', config, secret });
  return { prefix, config, connectionId };
}

/** Copy a delimited dataset at `path` on `connectionId` into a new SQLite table. */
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

describe('s3 against the in-process fake', () => {
  it('passes its probe with the right secret', async () => {
    const { config } = await connection();
    expect(await s3Adapter.testConnection(config, FAKE_S3_CREDENTIALS.secretAccessKey)).toEqual({
      ok: true,
      probed: 'liveness',
    });
  });

  it('fails its probe with a wrong secret, and never says the secret', async () => {
    const { config } = await connection();
    const wrong = 'not-the-secret-0123456789';
    const result = await s3Adapter.testConnection(config, wrong);
    expect(result.ok).toBe(false);
    const error = (result as { error: string }).error;
    expect(error).toContain('403 SignatureDoesNotMatch');
    expect(error).not.toContain(wrong);
    expect(error).not.toContain(FAKE_S3_CREDENTIALS.secretAccessKey);
  });

  it('refuses its probe with no secret, before any request', async () => {
    const { config } = await connection();
    const before = s3.requests.length;
    const result = await s3Adapter.testConnection(config, null);
    expect(result).toMatchObject({ ok: false });
    expect(s3.requests.length).toBe(before);
  });

  it('copies a CSV on S3 into SQLite', async () => {
    const { prefix, connectionId } = await connection();
    s3.put(`${prefix}/in/people.csv`, CSV);
    const { result, readBack } = await copyFrom(connectionId, { path: 'in/people.csv' });
    expect(onlyOutputs(result, 'n')).toMatchObject({ rowsRead: 3, rowsWritten: 3, rowsFailed: 0 });
    expect((await readBack()).map((r) => r.name)).toEqual(CANONICAL_ROWS.map((r) => r.name));
  });

  it('copies a gzipped CSV on S3', async () => {
    const { prefix, connectionId } = await connection();
    s3.put(`${prefix}/people.csv.gz`, gzipSync(Buffer.from(CSV, 'utf8')));
    const { result } = await copyFrom(connectionId, {
      path: 'people.csv.gz',
      compression: 'gzip',
    });
    expect(onlyOutputs(result, 'n')).toMatchObject({ rowsRead: 3, rowsWritten: 3 });
  });

  it('refuses a path that climbs out of the prefix, before any object is read', async () => {
    const { prefix, connectionId } = await connection();
    s3.put(`${prefix}-secret/people.csv`, CSV);
    const before = s3.requests.filter((r) => r.method === 'GET').length;
    const { result } = await copyFrom(connectionId, { path: `../${prefix}-secret/people.csv` });
    expect(result.status).toBe('failure');
    expect(result.failures.get('n')?.join(' ')).toContain('must not contain . or .. segments');
    expect(s3.requests.filter((r) => r.method === 'GET').length).toBe(before);
  });

  it('fails a missing object as permanent, naming the S3 code', async () => {
    const { connectionId } = await connection();
    const { result } = await copyFrom(connectionId, { path: 'nowhere.csv' });
    expect(result.status).toBe('failure');
    expect(result.failures.get('n')?.join(' ')).toContain('404 NoSuchKey');
  });

  it('classifies a 503 as transient and a 403 as permanent', async () => {
    const target: S3Target = {
      region: 'us-east-1',
      bucket: s3.bucket,
      endpoint: s3.endpoint,
      credentials: FAKE_S3_CREDENTIALS,
      timeoutMs: 5_000,
    };
    const drain = async () => {
      for await (const _chunk of s3ObjectBytes(target, 'any.csv', undefined)) void _chunk;
    };
    s3.failNext(503, 'SlowDown');
    await expect(drain()).rejects.toMatchObject({ kind: 'transient' });
    s3.failNext(403, 'AccessDenied');
    const denied = await drain().catch((err: unknown) => err);
    expect(denied).toBeInstanceOf(DatasetIoError);
    expect(denied).toMatchObject({ kind: 'permanent' });
  });

  it('cancels a read whose signal is already aborted', async () => {
    const { prefix } = await connection();
    s3.put(`${prefix}/a.csv`, CSV);
    const target: S3Target = {
      region: 'us-east-1',
      bucket: s3.bucket,
      endpoint: s3.endpoint,
      credentials: FAKE_S3_CREDENTIALS,
      timeoutMs: 5_000,
    };
    const controller = new AbortController();
    controller.abort();
    const read = async () => {
      for await (const _chunk of s3ObjectBytes(target, `${prefix}/a.csv`, controller.signal)) {
        void _chunk;
      }
    };
    await expect(read()).rejects.toMatchObject({ kind: 'cancelled' });
  });
});

describe('#1404 OR13 S2 — wildcard and partition paths on S3', () => {
  it('copies every object the file name matches, in key order, and no other', async () => {
    const { prefix, connectionId } = await connection();
    s3.put(`${prefix}/in/2026/b.csv`, ROWS_B);
    s3.put(`${prefix}/in/2026/a.csv`, ROWS_A);
    s3.put(`${prefix}/in/2026/c.txt`, ROWS_A);
    s3.put(`${prefix}/in/2026/sub/d.csv`, ROWS_A);
    s3.put(`${prefix}/in/2026x.csv`, ROWS_A);
    const { result, readBack } = await copyFrom(connectionId, { path: 'in/2026/*.csv' });
    expect(onlyOutputs(result, 'n')).toMatchObject({ rowsRead: 3, rowsWritten: 3, rowsFailed: 0 });
    expect((await readBack()).map((r) => r.name)).toEqual(CANONICAL_ROWS.map((r) => r.name));
  });

  it('refuses when no object matches, rather than copying zero rows', async () => {
    const { prefix, connectionId } = await connection();
    s3.put(`${prefix}/in/a.txt`, ROWS_A);
    const { result } = await copyFrom(connectionId, { path: 'in/*.csv' });
    expect(result.status).toBe('failure');
    expect(result.failures.get('n')?.join(' ')).toContain("no file matches '*.csv'");
  });

  it('refuses a wildcard in a folder name before any request', async () => {
    const { connectionId } = await connection();
    const before = s3.requests.length;
    const { result } = await copyFrom(connectionId, { path: 'in/*/a.csv' });
    expect(result.status).toBe('failure');
    expect(result.failures.get('n')?.join(' ')).toContain('only the file name may hold a wildcard');
    expect(s3.requests.length).toBe(before);
  });

  it('lists a folder across pages, without its subfolders', async () => {
    const { prefix } = await connection();
    for (const name of ['a', 'b', 'c', 'd', 'e']) s3.put(`${prefix}/p/${name}.csv`, ROWS_A);
    s3.put(`${prefix}/p/sub/x.csv`, ROWS_A);
    s3.put(`${prefix}/p/sub/y.csv`, ROWS_A);
    const target: S3Target = {
      region: 'us-east-1',
      bucket: s3.bucket,
      endpoint: s3.endpoint,
      credentials: FAKE_S3_CREDENTIALS,
      timeoutMs: 5_000,
    };
    const keys = await s3ListFolder(target, `${prefix}/p/`, {
      maxEntries: 100,
      pageSize: 2,
      signal: undefined,
    });
    expect(keys).toEqual(['a', 'b', 'c', 'd', 'e'].map((n) => `${prefix}/p/${n}.csv`));
    await expect(
      s3ListFolder(target, `${prefix}/p/`, { maxEntries: 4, pageSize: 2, signal: undefined }),
    ).rejects.toMatchObject({
      kind: 'permanent',
      message: expect.stringContaining('4-entry list limit'),
    });
  });

  it('reads a key whose name XML escapes', async () => {
    const { prefix, connectionId } = await connection();
    s3.put(`${prefix}/amp/a&b.csv`, ROWS_A);
    const { result } = await copyFrom(connectionId, { path: 'amp/*.csv' });
    expect(onlyOutputs(result, 'n')).toMatchObject({ rowsRead: 1 });
  });

  it('reads a partition path a node builds from a run parameter', async () => {
    const { prefix, connectionId } = await connection();
    s3.put(`${prefix}/in/2026/03/05/part-1.csv`, ROWS_A);
    s3.put(`${prefix}/in/2026/03/05/part-2.csv`, ROWS_B);
    s3.put(`${prefix}/in/2026/03/06/part-1.csv`, ROWS_A);
    const sink = await sqliteStore(h);
    const address = await sink.sinkAddress();
    const sourceId = await h.createDataset({
      connectionId,
      kind: 'delimited',
      config: { path: 'unset.csv', header: true, dateFormat: 'yyyy-MM-dd' },
      parameters: ['path'],
    });
    const sinkId = await h.createDataset({
      connectionId: sink.connectionId,
      kind: address.kind,
      config: address.config,
      columns: CANONICAL_COLUMNS,
    });
    const result = await h.runDoc(
      {
        params: [{ name: 'windowStart', type: 'string', required: true }],
        nodes: [
          {
            id: 'n',
            type: 'copy',
            position: { x: 0, y: 0 },
            connectionIds: { source: connectionId, sink: sink.connectionId },
            datasetIds: { source: sourceId, sink: sinkId },
            datasetParams: {
              source: { path: "in/${formatDateTime(params.windowStart, 'yyyy/MM/dd')}/*.csv" },
            },
            config: { mapping: CANONICAL_MAPPING, mode: 'append' },
          },
        ],
      },
      { windowStart: '2026-03-05T00:00:00Z' },
    );
    expect(onlyOutputs(result, 'n')).toMatchObject({ rowsRead: 3, rowsWritten: 3 });
    expect((await sink.readBack(address)).map((r) => r.name)).toEqual(
      CANONICAL_ROWS.map((r) => r.name),
    );
  });
});

// ---------------------------------------------------------------------------
// A real S3-compatible server, named by the environment. SKIPPED is not
// PASSED: CI runs this once its workflow starts an S3-compatible service (S3Mock,
// which answers path-style requests only) and sets these variables.

const LIVE_ENDPOINT = process.env['STUDIO_TEST_S3_ENDPOINT'];

describe.skipIf(LIVE_ENDPOINT === undefined)('s3 against a live S3-compatible server', () => {
  const secret = process.env['STUDIO_TEST_S3_SECRET_KEY'] ?? '';
  const config = {
    region: process.env['STUDIO_TEST_S3_REGION'] ?? 'us-east-1',
    bucket: process.env['STUDIO_TEST_S3_BUCKET'] ?? 'studio-test',
    prefix: `studio-${process.pid}-${Date.now()}`,
    endpoint: LIVE_ENDPOINT ?? '',
    // S3Mock, the CI service, answers path-style requests only.
    forcePathStyle: true,
    accessKeyId: process.env['STUDIO_TEST_S3_ACCESS_KEY'] ?? '',
  };
  const target: S3Target = {
    region: config.region,
    bucket: config.bucket,
    endpoint: config.endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey: secret },
    timeoutMs: 10_000,
  };

  beforeAll(async () => {
    await s3PutObject(target, `${config.prefix}/people.csv`, Buffer.from(CSV, 'utf8'), undefined);
    await s3PutObject(
      target,
      `${config.prefix}/people.csv.gz`,
      gzipSync(Buffer.from(CSV, 'utf8')),
      undefined,
    );
    await s3PutObject(target, `${config.prefix}/in/part-1.csv`, Buffer.from(ROWS_A), undefined);
    await s3PutObject(target, `${config.prefix}/in/part-2.csv`, Buffer.from(ROWS_B), undefined);
  });

  it('passes its probe', async () => {
    expect(await s3Adapter.testConnection(config, secret)).toEqual({
      ok: true,
      probed: 'liveness',
    });
  });

  it('fails its probe with a wrong secret as a refusal that does not echo it', async () => {
    const wrong = `${secret}-wrong`;
    const result = await s3Adapter.testConnection(config, wrong);
    expect(result.ok).toBe(false);
    expect((result as { error: string }).error).toMatch(/403/);
    expect((result as { error: string }).error).not.toContain(wrong);
  });

  it('copies a CSV and a gzipped CSV into SQLite', async () => {
    const connectionId = await h.createConnection({ kind: 's3', config, secret });
    const plain = await copyFrom(connectionId, { path: 'people.csv' });
    expect(onlyOutputs(plain.result, 'n')).toMatchObject({ rowsRead: 3, rowsWritten: 3 });
    const gzip = await copyFrom(connectionId, { path: 'people.csv.gz', compression: 'gzip' });
    expect(onlyOutputs(gzip.result, 'n')).toMatchObject({ rowsRead: 3, rowsWritten: 3 });
  });

  it('copies every object a wildcard matches', async () => {
    const connectionId = await h.createConnection({ kind: 's3', config, secret });
    const both = await copyFrom(connectionId, { path: 'in/part-*.csv' });
    expect(onlyOutputs(both.result, 'n')).toMatchObject({ rowsRead: 3, rowsWritten: 3 });
  });
});
