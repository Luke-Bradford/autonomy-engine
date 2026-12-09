import { gunzipSync, gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CANONICAL_COLUMNS,
  CANONICAL_MAPPING,
  CANONICAL_ROWS,
  benchS3,
  benchS3Config,
  mappingFor,
  sqliteStore,
} from '../../conformance/backends.js';
import { FAKE_S3_CREDENTIALS, type FakeS3 } from '../../conformance/fake-s3.js';
import { createHarness, onlyOutputs, type Harness } from '../../conformance/harness.js';
import { DatasetIoError } from '../dataset-io-error.js';
import { s3Adapter } from '../s3.js';
import {
  S3_OBJECT_EXISTS,
  s3ListFolder,
  s3ObjectBytes,
  s3ObjectExists,
  s3PutObject,
  s3Upload,
  type S3Target,
} from '../s3-client.js';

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

/** The CSV a copy of the canonical rows writes, as `s3.test.ts`'s sink reads it back. */
const CANONICAL_HEADER = 'id,name,score,active,born,note';

/**
 * Copy the canonical rows from SQLite into a delimited dataset at `path` on
 * the s3 connection `connectionId`.
 */
async function copyInto(
  connectionId: string,
  datasetConfig: Record<string, unknown>,
  mode: 'append' | 'overwrite' | 'upsert' = 'overwrite',
) {
  const source = await sqliteStore(h);
  const planted = await source.plant('canonical');
  const sourceId = await h.createDataset({
    connectionId: source.connectionId,
    kind: planted.kind,
    config: planted.config,
  });
  const sinkId = await h.createDataset({
    connectionId,
    kind: 'delimited',
    config: { header: true, ...datasetConfig },
    columns: CANONICAL_COLUMNS,
  });
  return h.runDoc({
    nodes: [
      {
        id: 'n',
        type: 'copy',
        position: { x: 0, y: 0 },
        connectionIds: { source: source.connectionId, sink: connectionId },
        datasetIds: { source: sourceId, sink: sinkId },
        config: {
          mapping: mappingFor(planted),
          mode,
          ...(mode === 'upsert' ? { keyColumns: ['id'] } : {}),
        },
      },
    ],
  });
}

/** A writable `s3` connection under a fresh prefix. */
async function writableConnection(secret: string | null = FAKE_S3_CREDENTIALS.secretAccessKey) {
  const prefix = `w${++seq}`;
  const config = { ...benchS3Config(s3, prefix), writable: true };
  const connectionId = await h.createConnection({
    kind: 's3',
    config,
    ...(secret === null ? {} : { secret }),
  });
  return { prefix, connectionId };
}

const writes = () => s3.requests.filter((r) => r.method !== 'GET' && r.method !== 'HEAD');

describe('#1404 OR13 S3a — S3 as a copy sink', () => {
  it('writes the copied rows into a new CSV object, in one PUT', async () => {
    const { prefix, connectionId } = await writableConnection();
    const before = writes().length;
    const result = await copyInto(connectionId, { path: 'out/people.csv' });
    expect(onlyOutputs(result, 'n')).toMatchObject({ rowsRead: 3, rowsWritten: 3, rowsFailed: 0 });
    const text = s3.get(`${prefix}/out/people.csv`)?.toString('utf8') ?? '';
    // The delimited writer ends each record with CRLF, as RFC 4180 does.
    const lines = text.split('\r\n');
    expect(lines[0]).toBe(CANONICAL_HEADER);
    expect(lines).toHaveLength(5); // the header, three rows, and the last newline's ''
    expect(text).toContain('Zoë');
    expect(
      writes()
        .slice(before)
        .map((r) => r.method),
    ).toEqual(['PUT']);
    expect(s3.pendingUploads()).toBe(0);
  });

  it('gzips the object when the dataset says gzip', async () => {
    const { prefix, connectionId } = await writableConnection();
    const result = await copyInto(connectionId, { path: 'people.csv.gz', compression: 'gzip' });
    expect(onlyOutputs(result, 'n')).toMatchObject({ rowsWritten: 3 });
    const text = gunzipSync(s3.get(`${prefix}/people.csv.gz`)!).toString('utf8');
    expect(text.split('\r\n')[0]).toBe(CANONICAL_HEADER);
  });

  it('overwrites an object already there under Overwrite', async () => {
    const { prefix, connectionId } = await writableConnection();
    s3.put(`${prefix}/people.csv`, 'old');
    const result = await copyInto(connectionId, { path: 'people.csv' }, 'overwrite');
    expect(result.status).toBe('success');
    expect(s3.get(`${prefix}/people.csv`)?.toString('utf8')).toContain(CANONICAL_HEADER);
  });

  it('refuses under Append when the object is already there, and leaves it whole', async () => {
    const { prefix, connectionId } = await writableConnection();
    s3.put(`${prefix}/people.csv`, 'old');
    const result = await copyInto(connectionId, { path: 'people.csv' }, 'append');
    expect(result.status).toBe('failure');
    expect(result.failures.get('n')?.join(' ')).toContain(
      "'people.csv' already exists, and Append writes a new file",
    );
    expect(s3.get(`${prefix}/people.csv`)?.toString('utf8')).toBe('old');
  });

  it('writes a new object under Append when none is there', async () => {
    const { prefix, connectionId } = await writableConnection();
    const result = await copyInto(connectionId, { path: 'new.csv' }, 'append');
    expect(result.status).toBe('success');
    expect(s3.get(`${prefix}/new.csv`)?.toString('utf8')).toContain(CANONICAL_HEADER);
  });

  it('refuses a connection that does not allow writes, before any write', async () => {
    const { connectionId } = await connection();
    const before = writes().length;
    const result = await copyInto(connectionId, { path: 'people.csv' });
    expect(result.status).toBe('failure');
    expect(result.failures.get('n')?.join(' ')).toContain(
      'the sink connection does not allow writes',
    );
    expect(writes().length).toBe(before);
  });

  it('refuses Upsert, as a file sink does', async () => {
    const { connectionId } = await writableConnection();
    const before = writes().length;
    const result = await copyInto(connectionId, { path: 'people.csv' }, 'upsert');
    expect(result.status).toBe('failure');
    expect(result.failures.get('n')?.join(' ')).toContain('a file has none');
    expect(writes().length).toBe(before);
  });

  it('refuses a sink path with a wildcard, before any request', async () => {
    const { connectionId } = await writableConnection();
    const before = s3.requests.length;
    const result = await copyInto(connectionId, { path: 'out/*.csv' });
    expect(result.status).toBe('failure');
    expect(result.failures.get('n')?.join(' ')).toContain('a sink path names one object');
    expect(s3.requests.length).toBe(before);
  });

  it('refuses a sink path that climbs out of the prefix, before any request', async () => {
    const { connectionId } = await writableConnection();
    const before = s3.requests.length;
    const result = await copyInto(connectionId, { path: '../elsewhere.csv' });
    expect(result.status).toBe('failure');
    expect(result.failures.get('n')?.join(' ')).toContain('must not contain . or .. segments');
    expect(s3.requests.length).toBe(before);
  });

  it('refuses a sink connection with no secret at dispatch, before any request', async () => {
    const { connectionId } = await writableConnection(null);
    const before = s3.requests.length;
    const result = await copyInto(connectionId, { path: 'people.csv' });
    expect(result.status).toBe('failure');
    expect(s3.requests.length).toBe(before);
  });

  it('refuses an s3 → s3 copy onto the object it reads, and leaves it whole', async () => {
    const { prefix, connectionId } = await writableConnection();
    s3.put(`${prefix}/same.csv`, CSV);
    const dataset = () =>
      h.createDataset({
        connectionId,
        kind: 'delimited',
        config: { path: 'same.csv', header: true, dateFormat: 'yyyy-MM-dd' },
        columns: CANONICAL_COLUMNS,
      });
    const result = await h.runDoc({
      nodes: [
        {
          id: 'n',
          type: 'copy',
          position: { x: 0, y: 0 },
          connectionIds: { source: connectionId, sink: connectionId },
          datasetIds: { source: await dataset(), sink: await dataset() },
          config: { mapping: CANONICAL_MAPPING, mode: 'overwrite' },
        },
      ],
    });
    expect(result.status).toBe('failure');
    expect(s3.get(`${prefix}/same.csv`)?.toString('utf8')).toBe(CSV);
  });

  it('fails a wrong secret as permanent, and never says the secret', async () => {
    const wrong = 'not-the-sink-secret-0123456789';
    const { prefix, connectionId } = await writableConnection(wrong);
    const result = await copyInto(connectionId, { path: 'people.csv' });
    expect(result.status).toBe('failure');
    const failure = result.failures.get('n')?.join(' ') ?? '';
    expect(failure).toContain('403 SignatureDoesNotMatch');
    expect(failure).not.toContain(wrong);
    expect(s3.get(`${prefix}/people.csv`)).toBeUndefined();
  });
});

describe('#1404 OR13 S3a — s3Upload', () => {
  const target = (): S3Target => ({
    region: 'us-east-1',
    bucket: s3.bucket,
    endpoint: s3.endpoint,
    credentials: FAKE_S3_CREDENTIALS,
    timeoutMs: 5_000,
  });
  async function* chunks(...parts: string[]): AsyncGenerator<Buffer> {
    for (const part of parts) yield Buffer.from(part);
  }

  it('sends a body larger than one part as a multipart upload, in order', async () => {
    const key = `u${++seq}/big.csv`;
    const before = writes().length;
    const result = await s3Upload(target(), key, chunks('abc', 'defgh', 'ijklmn', 'o'), {
      partBytes: 5,
      ifNoneMatch: false,
      signal: undefined,
    });
    expect(result).toBe('written');
    expect(s3.get(key)?.toString('utf8')).toBe('abcdefghijklmno');
    // Create, three parts of 5, complete.
    expect(
      writes()
        .slice(before)
        .map((r) => r.method),
    ).toEqual(['POST', 'PUT', 'PUT', 'PUT', 'POST']);
    expect(s3.pendingUploads()).toBe(0);
  });

  it('aborts the upload when the body fails part-way, and leaves no object', async () => {
    const key = `u${++seq}/broken.csv`;
    async function* failing(): AsyncGenerator<Buffer> {
      yield Buffer.from('0123456789ab');
      throw new DatasetIoError('permanent', 'the source broke');
    }
    await expect(
      s3Upload(target(), key, failing(), { partBytes: 5, ifNoneMatch: false, signal: undefined }),
    ).rejects.toMatchObject({ kind: 'permanent', message: 'the source broke' });
    expect(s3.get(key)).toBeUndefined();
    expect(s3.pendingUploads()).toBe(0);
  });

  it('does not place the object when the check before commit refuses', async () => {
    const key = `u${++seq}/unverified.csv`;
    await expect(
      s3Upload(target(), key, chunks('abcdefghijkl'), {
        partBytes: 5,
        ifNoneMatch: false,
        signal: undefined,
        beforeCommit: () => {
          throw new DatasetIoError('permanent', 'the count is wrong');
        },
      }),
    ).rejects.toMatchObject({ message: 'the count is wrong' });
    expect(s3.get(key)).toBeUndefined();
    expect(s3.pendingUploads()).toBe(0);
  });

  it('answers exists, never overwriting, when a conditional write finds an object', async () => {
    const key = `u${++seq}/taken.csv`;
    s3.put(key, 'first');
    const single = await s3Upload(target(), key, chunks('one'), {
      ifNoneMatch: true,
      signal: undefined,
    });
    expect(single).toBe(S3_OBJECT_EXISTS);
    const multi = await s3Upload(target(), key, chunks('abcdefghijkl'), {
      partBytes: 5,
      ifNoneMatch: true,
      signal: undefined,
    });
    expect(multi).toBe(S3_OBJECT_EXISTS);
    expect(s3.get(key)?.toString('utf8')).toBe('first');
    expect(s3.pendingUploads()).toBe(0);
  });

  it('says whether an object exists', async () => {
    const key = `u${++seq}/here.csv`;
    expect(await s3ObjectExists(target(), key, undefined)).toBe(false);
    s3.put(key, 'x');
    expect(await s3ObjectExists(target(), key, undefined)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// A real S3-compatible server, named by the environment. SKIPPED is not
// PASSED: CI runs this once its workflow starts an S3-compatible service (S3Mock,
// which answers path-style requests only) and sets these variables.

const LIVE_ENDPOINT = process.env['STUDIO_TEST_S3_ENDPOINT'];
// S3Mock accepts any credentials, so a wrong secret can never be refused there.
// The workflow sets this flag for it; a server that checks signatures leaves it
// unset and runs the wrong-secret case. (The fake-S3 block above covers that
// case everywhere, too.)
const LIVE_ACCEPTS_ANY_CREDENTIALS = process.env['STUDIO_TEST_S3_ACCEPTS_ANY_CREDENTIALS'] === '1';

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

  it.skipIf(LIVE_ACCEPTS_ANY_CREDENTIALS)(
    'fails its probe with a wrong secret as a refusal that does not echo it',
    async () => {
      const wrong = `${secret}-wrong`;
      const result = await s3Adapter.testConnection(config, wrong);
      expect(result.ok).toBe(false);
      expect((result as { error: string }).error).toMatch(/403/);
      expect((result as { error: string }).error).not.toContain(wrong);
    },
  );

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

  it('writes a copy into an object, and reads it back', async () => {
    const connectionId = await h.createConnection({
      kind: 's3',
      config: { ...config, writable: true },
      secret,
    });
    const written = await copyInto(connectionId, { path: 'out/people.csv' });
    expect(onlyOutputs(written, 'n')).toMatchObject({ rowsWritten: 3 });
    const back = await copyFrom(connectionId, { path: 'out/people.csv' });
    expect(onlyOutputs(back.result, 'n')).toMatchObject({ rowsRead: 3, rowsWritten: 3 });
  });

  it('sends a multipart upload the server accepts', async () => {
    const key = `${config.prefix}/multipart.bin`;
    const part = Buffer.alloc(5 * 1024 * 1024, 'a');
    async function* body(): AsyncGenerator<Buffer> {
      yield part;
      yield Buffer.from('tail');
    }
    const result = await s3Upload(target, key, body(), {
      partBytes: part.length,
      ifNoneMatch: false,
      signal: undefined,
    });
    expect(result).toBe('written');
    let size = 0;
    for await (const chunk of s3ObjectBytes(target, key, undefined)) size += chunk.length;
    expect(size).toBe(part.length + 4);
  });
});
