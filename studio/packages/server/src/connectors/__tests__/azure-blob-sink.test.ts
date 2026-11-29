import { gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CANONICAL_COLUMNS,
  CANONICAL_MAPPING,
  benchAzureBlob,
  benchAzureBlobConfig,
  mappingFor,
  sqliteStore,
} from '../../conformance/backends.js';
import {
  FAKE_AZURE_BLOB_KEY,
  FAKE_AZURE_BLOB_SAS,
  type FakeAzureBlob,
} from '../../conformance/fake-azure-blob.js';
import { createHarness, onlyOutputs, type Harness } from '../../conformance/harness.js';
import {
  AZURE_BLOB_EXISTS,
  azureBlobBytes,
  azureBlobExists,
  azureBlobUpload,
  type AzureBlobTarget,
} from '../azure-blob-client.js';
import { DatasetIoError } from '../dataset-io-error.js';

/**
 * #1404 OR13 S4b — an `azure_blob` connection as a copy SINK: a rows Copy from
 * SQLite writes a delimited blob (gzip optional), through the real app and
 * executor, against the in-process fake Blob service (`fake-azure-blob.ts`),
 * which checks each request's Shared Key signature or SAS. The last block
 * writes against a REAL Azurite when the `STUDIO_TEST_AZURE_BLOB_*` variables
 * name one, and is skipped otherwise.
 */

const CANONICAL_HEADER = 'id,name,score,active,born,note';

const CSV =
  'id,name,score,active,born,note\n' +
  '1,Zoë,1.5,true,2001-02-03,first\n' +
  '2,東京,-2.25,false,1999-12-31,\n' +
  '3,rocket 🚀,0,true,2024-02-29,leap\n';

let h: Harness;
let blob: FakeAzureBlob;
let seq = 0;

beforeAll(async () => {
  h = await createHarness();
  blob = await benchAzureBlob();
});
afterAll(async () => {
  await h?.close();
});

/** An `azure_blob` connection under a fresh prefix; writable unless `writable` is false. */
async function connection(
  options: { secret?: string | null; writable?: boolean; auth?: 'sas' } = {},
): Promise<{ prefix: string; connectionId: string }> {
  const prefix = `sink${++seq}`;
  const secret = options.secret === undefined ? FAKE_AZURE_BLOB_KEY : options.secret;
  const connectionId = await h.createConnection({
    kind: 'azure_blob',
    config: {
      ...benchAzureBlobConfig(blob, prefix),
      ...(options.writable === false ? {} : { writable: true }),
      ...(options.auth === undefined ? {} : { auth: options.auth }),
    },
    ...(secret === null ? {} : { secret }),
  });
  return { prefix, connectionId };
}

/** Copy the canonical rows from SQLite into a delimited dataset on `connectionId`. */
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

const writes = () => blob.requests.filter((r) => r.method !== 'GET' && r.method !== 'HEAD');

describe('#1404 OR13 S4b — Azure Blob as a copy sink', () => {
  it('writes the copied rows into a new CSV blob, in one Put Blob', async () => {
    const { prefix, connectionId } = await connection();
    const before = writes().length;
    const result = await copyInto(connectionId, { path: 'out/people.csv' });
    expect(onlyOutputs(result, 'n')).toMatchObject({ rowsRead: 3, rowsWritten: 3, rowsFailed: 0 });
    const text = blob.get(`${prefix}/out/people.csv`)?.toString('utf8') ?? '';
    const lines = text.split('\r\n');
    expect(lines[0]).toBe(CANONICAL_HEADER);
    expect(lines).toHaveLength(5);
    expect(text).toContain('Zoë');
    expect(
      writes()
        .slice(before)
        .map((r) => r.method),
    ).toEqual(['PUT']);
  });

  it('writes with a SAS token too', async () => {
    const { prefix, connectionId } = await connection({
      secret: FAKE_AZURE_BLOB_SAS,
      auth: 'sas',
    });
    const result = await copyInto(connectionId, { path: 'sas.csv' });
    expect(result.status).toBe('success');
    expect(blob.get(`${prefix}/sas.csv`)?.toString('utf8')).toContain(CANONICAL_HEADER);
  });

  it('gzips the blob when the dataset says gzip', async () => {
    const { prefix, connectionId } = await connection();
    const result = await copyInto(connectionId, { path: 'people.csv.gz', compression: 'gzip' });
    expect(onlyOutputs(result, 'n')).toMatchObject({ rowsWritten: 3 });
    const text = gunzipSync(blob.get(`${prefix}/people.csv.gz`)!).toString('utf8');
    expect(text.split('\r\n')[0]).toBe(CANONICAL_HEADER);
  });

  it('overwrites a blob already there under Overwrite', async () => {
    const { prefix, connectionId } = await connection();
    blob.put(`${prefix}/people.csv`, 'old');
    const result = await copyInto(connectionId, { path: 'people.csv' }, 'overwrite');
    expect(result.status).toBe('success');
    expect(blob.get(`${prefix}/people.csv`)?.toString('utf8')).toContain(CANONICAL_HEADER);
  });

  it('refuses under Append when the blob is already there, and leaves it whole', async () => {
    const { prefix, connectionId } = await connection();
    blob.put(`${prefix}/people.csv`, 'old');
    const result = await copyInto(connectionId, { path: 'people.csv' }, 'append');
    expect(result.status).toBe('failure');
    expect(result.failures.get('n')?.join(' ')).toContain(
      "'people.csv' already exists, and Append writes a new file",
    );
    expect(blob.get(`${prefix}/people.csv`)?.toString('utf8')).toBe('old');
  });

  it('writes a new blob under Append when none is there', async () => {
    const { prefix, connectionId } = await connection();
    const result = await copyInto(connectionId, { path: 'new.csv' }, 'append');
    expect(result.status).toBe('success');
    expect(blob.get(`${prefix}/new.csv`)?.toString('utf8')).toContain(CANONICAL_HEADER);
  });

  it('refuses a connection that does not allow writes, before any write', async () => {
    const { connectionId } = await connection({ writable: false });
    const before = writes().length;
    const result = await copyInto(connectionId, { path: 'people.csv' });
    expect(result.status).toBe('failure');
    expect(result.failures.get('n')?.join(' ')).toContain(
      'the sink connection does not allow writes',
    );
    expect(writes().length).toBe(before);
  });

  it('refuses Upsert, as a file sink does', async () => {
    const { connectionId } = await connection();
    const before = writes().length;
    const result = await copyInto(connectionId, { path: 'people.csv' }, 'upsert');
    expect(result.status).toBe('failure');
    expect(result.failures.get('n')?.join(' ')).toContain('a file has none');
    expect(writes().length).toBe(before);
  });

  it('refuses a sink path with a wildcard, before any request', async () => {
    const { connectionId } = await connection();
    const before = blob.requests.length;
    const result = await copyInto(connectionId, { path: 'out/*.csv' });
    expect(result.status).toBe('failure');
    expect(result.failures.get('n')?.join(' ')).toContain('a sink path names one blob');
    expect(blob.requests.length).toBe(before);
  });

  it('refuses a sink path that climbs out of the prefix, before any request', async () => {
    const { connectionId } = await connection();
    const before = blob.requests.length;
    const result = await copyInto(connectionId, { path: '../elsewhere.csv' });
    expect(result.status).toBe('failure');
    expect(result.failures.get('n')?.join(' ')).toContain('must not contain . or .. segments');
    expect(blob.requests.length).toBe(before);
  });

  it('refuses a sink connection with no secret at dispatch, before any request', async () => {
    const { connectionId } = await connection({ secret: null });
    const before = blob.requests.length;
    const result = await copyInto(connectionId, { path: 'people.csv' });
    expect(result.status).toBe('failure');
    expect(blob.requests.length).toBe(before);
  });

  it('refuses an azure_blob → azure_blob copy onto the blob it reads, and leaves it whole', async () => {
    const { prefix, connectionId } = await connection();
    blob.put(`${prefix}/same.csv`, CSV);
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
    expect(blob.get(`${prefix}/same.csv`)?.toString('utf8')).toBe(CSV);
  });

  it('fails a wrong key as permanent, and never says the key', async () => {
    const wrong = Buffer.from('not-the-sink-account-key-0123456789').toString('base64');
    const { prefix, connectionId } = await connection({ secret: wrong });
    const result = await copyInto(connectionId, { path: 'people.csv' });
    expect(result.status).toBe('failure');
    const failure = result.failures.get('n')?.join(' ') ?? '';
    expect(failure).toContain('403 AuthenticationFailed');
    expect(failure).not.toContain(wrong);
    expect(blob.get(`${prefix}/people.csv`)).toBeUndefined();
  });
});

describe('#1404 OR13 S4b — azureBlobUpload', () => {
  const target = (): AzureBlobTarget => ({
    account: blob.account,
    container: blob.container,
    endpoint: blob.endpoint,
    auth: 'shared_key',
    secret: FAKE_AZURE_BLOB_KEY,
    timeoutMs: 5_000,
  });
  async function* chunks(...parts: string[]): AsyncGenerator<Buffer> {
    for (const part of parts) yield Buffer.from(part);
  }

  it('sends a body larger than one block as blocks and a block list, in order', async () => {
    const name = `u${++seq}/big.csv`;
    const before = blob.requests.length;
    const result = await azureBlobUpload(target(), name, chunks('abc', 'defgh', 'ijklmn', 'o'), {
      blockBytes: 5,
      ifNoneMatch: false,
      signal: undefined,
    });
    expect(result).toBe('written');
    expect(blob.get(name)?.toString('utf8')).toBe('abcdefghijklmno');
    // Three blocks of 5, then the list that commits them.
    expect(blob.requests.slice(before).map((r) => `${r.method} ${r.comp}`)).toEqual([
      'PUT block',
      'PUT block',
      'PUT block',
      'PUT blocklist',
    ]);
    expect(blob.uncommittedBlocks(name)).toBe(0);
  });

  it('leaves no blob when the body fails part-way', async () => {
    const name = `u${++seq}/broken.csv`;
    async function* failing(): AsyncGenerator<Buffer> {
      yield Buffer.from('0123456789ab');
      throw new DatasetIoError('permanent', 'the source broke');
    }
    await expect(
      azureBlobUpload(target(), name, failing(), {
        blockBytes: 5,
        ifNoneMatch: false,
        signal: undefined,
      }),
    ).rejects.toMatchObject({ kind: 'permanent', message: 'the source broke' });
    expect(blob.get(name)).toBeUndefined();
  });

  it('does not commit the blob when the check before commit refuses', async () => {
    const name = `u${++seq}/unverified.csv`;
    blob.put(name, 'kept');
    await expect(
      azureBlobUpload(target(), name, chunks('abcdefghijkl'), {
        blockBytes: 5,
        ifNoneMatch: false,
        signal: undefined,
        beforeCommit: () => {
          throw new DatasetIoError('permanent', 'the count is wrong');
        },
      }),
    ).rejects.toMatchObject({ message: 'the count is wrong' });
    expect(blob.get(name)?.toString('utf8')).toBe('kept');
  });

  it('answers exists, never overwriting, when a conditional write finds a blob', async () => {
    const name = `u${++seq}/taken.csv`;
    blob.put(name, 'first');
    const single = await azureBlobUpload(target(), name, chunks('one'), {
      ifNoneMatch: true,
      signal: undefined,
    });
    expect(single).toBe(AZURE_BLOB_EXISTS);
    const multi = await azureBlobUpload(target(), name, chunks('abcdefghijkl'), {
      blockBytes: 5,
      ifNoneMatch: true,
      signal: undefined,
    });
    expect(multi).toBe(AZURE_BLOB_EXISTS);
    expect(blob.get(name)?.toString('utf8')).toBe('first');
  });

  it('says whether a blob exists', async () => {
    const name = `u${++seq}/here.csv`;
    expect(await azureBlobExists(target(), name, undefined)).toBe(false);
    blob.put(name, 'x');
    expect(await azureBlobExists(target(), name, undefined)).toBe(true);
  });

  it('names an upload failure by its Azure code, never by the SAS', async () => {
    const name = `u${++seq}/refused.csv`;
    blob.failNext(403, 'AuthorizationPermissionMismatch');
    const sas = target();
    const attempt = azureBlobUpload(
      { ...sas, auth: 'sas', secret: FAKE_AZURE_BLOB_SAS },
      name,
      chunks('x'),
      { ifNoneMatch: false, signal: undefined },
    );
    await expect(attempt).rejects.toMatchObject({ kind: 'permanent' });
    const message = await attempt.catch((err: Error) => err.message);
    expect(message).toContain('403 AuthorizationPermissionMismatch');
    expect(message).not.toContain('sig=');
    expect(message).not.toContain('fake%2Bsas');
  });
});

// A real Azurite, named by the environment, as in `azure-blob.test.ts`.
// SKIPPED is not PASSED: CI runs this once its workflow starts Azurite.

const LIVE_ENDPOINT = process.env['STUDIO_TEST_AZURE_BLOB_ENDPOINT'];

describe.skipIf(LIVE_ENDPOINT === undefined)('azure_blob as a sink against a live Azurite', () => {
  const secret = process.env['STUDIO_TEST_AZURE_BLOB_KEY'] ?? '';
  const config = {
    account: process.env['STUDIO_TEST_AZURE_BLOB_ACCOUNT'] ?? 'devstoreaccount1',
    container: process.env['STUDIO_TEST_AZURE_BLOB_CONTAINER'] ?? 'studio-test',
    prefix: `studio-sink-${process.pid}-${Date.now()}`,
    endpoint: LIVE_ENDPOINT ?? '',
    writable: true,
  };
  const live = (): AzureBlobTarget => ({
    account: config.account,
    container: config.container,
    endpoint: config.endpoint,
    auth: 'shared_key',
    secret,
    timeoutMs: 10_000,
  });
  async function sizeOf(name: string): Promise<number> {
    let size = 0;
    for await (const chunk of azureBlobBytes(live(), name, undefined)) size += chunk.length;
    return size;
  }

  it('writes a copy into a blob, and refuses Append onto it', async () => {
    const connectionId = await h.createConnection({ kind: 'azure_blob', config, secret });
    const written = await copyInto(connectionId, { path: 'out/people.csv' });
    expect(onlyOutputs(written, 'n')).toMatchObject({ rowsWritten: 3 });
    expect(await sizeOf(`${config.prefix}/out/people.csv`)).toBeGreaterThan(0);
    const again = await copyInto(connectionId, { path: 'out/people.csv' }, 'append');
    expect(again.status).toBe('failure');
  });

  it('commits a block upload, and answers exists to a conditional write', async () => {
    const name = `${config.prefix}/blocks.bin`;
    const block = Buffer.alloc(1024 * 1024, 'a');
    async function* body(): AsyncGenerator<Buffer> {
      yield block;
      yield Buffer.from('tail');
    }
    const options = { blockBytes: block.length, signal: undefined };
    expect(await azureBlobUpload(live(), name, body(), { ...options, ifNoneMatch: false })).toBe(
      'written',
    );
    expect(await sizeOf(name)).toBe(block.length + 4);
    expect(await azureBlobUpload(live(), name, body(), { ...options, ifNoneMatch: true })).toBe(
      AZURE_BLOB_EXISTS,
    );
    async function* small(): AsyncGenerator<Buffer> {
      yield Buffer.from('x');
    }
    expect(
      await azureBlobUpload(live(), name, small(), { ifNoneMatch: true, signal: undefined }),
    ).toBe(AZURE_BLOB_EXISTS);
    expect(await sizeOf(name)).toBe(block.length + 4);
  });
});
