import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CANONICAL_COLUMNS,
  CANONICAL_MAPPING,
  CANONICAL_ROWS,
  benchAzureBlob,
  benchAzureBlobConfig,
  sqliteStore,
} from '../../conformance/backends.js';
import {
  FAKE_AZURE_BLOB_KEY,
  FAKE_AZURE_BLOB_SAS,
  FAKE_AZURE_CLIENT_SECRET,
  type FakeAzureBlob,
} from '../../conformance/fake-azure-blob.js';
import { createHarness, onlyOutputs, type Harness } from '../../conformance/harness.js';
import { azureBlobAdapter } from '../azure-blob.js';
import { azureBlobBytes, azureBlobListFolder, type AzureBlobTarget } from '../azure-blob-client.js';
import { DatasetIoError } from '../dataset-io-error.js';

/**
 * #1404 OR13 S4a — the `azure_blob` connector end to end: a connection probe,
 * and a rows Copy from a CSV in a Blob container into SQLite, through the real
 * app and executor, authorised by an account key or by a SAS token.
 *
 * The first block runs against `fake-azure-blob.ts`, an in-process Blob
 * service that checks each request's authorisation, so it runs everywhere, CI
 * included. The second runs the same reads against a REAL Azurite when one is
 * named by the `STUDIO_TEST_AZURE_BLOB_*` variables, and is skipped otherwise.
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
let blob: FakeAzureBlob;
let seq = 0;

beforeAll(async () => {
  h = await createHarness();
  blob = await benchAzureBlob();
});
afterAll(async () => {
  await h?.close();
});

/** A fresh prefix and an `azure_blob` connection confined to it. */
async function connection(
  secret = FAKE_AZURE_BLOB_KEY,
  extra: Record<string, unknown> = {},
): Promise<{ prefix: string; config: Record<string, unknown>; connectionId: string }> {
  const prefix = `t${++seq}`;
  const config = { ...benchAzureBlobConfig(blob, prefix), ...extra };
  const connectionId = await h.createConnection({ kind: 'azure_blob', config, secret });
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

const target = (overrides: Partial<AzureBlobTarget> = {}): AzureBlobTarget => ({
  account: blob.account,
  container: blob.container,
  endpoint: blob.endpoint,
  auth: 'shared_key',
  secret: FAKE_AZURE_BLOB_KEY,
  timeoutMs: 5_000,
  ...overrides,
});

describe('azure_blob against the in-process fake', () => {
  it('passes its probe with the account key, and with a SAS token', async () => {
    const { config } = await connection();
    expect(await azureBlobAdapter.testConnection(config, FAKE_AZURE_BLOB_KEY)).toEqual({
      ok: true,
      probed: 'liveness',
    });
    expect(
      await azureBlobAdapter.testConnection({ ...config, auth: 'sas' }, `?${FAKE_AZURE_BLOB_SAS}`),
    ).toEqual({ ok: true, probed: 'liveness' });
  });

  it('fails its probe with a wrong key, and never says the key', async () => {
    const { config } = await connection();
    const wrong = Buffer.from('not-the-account-key-0123456789').toString('base64');
    const result = await azureBlobAdapter.testConnection(config, wrong);
    expect(result.ok).toBe(false);
    const error = (result as { error: string }).error;
    expect(error).toContain('403 AuthenticationFailed');
    expect(error).not.toContain(wrong);
    expect(error).not.toContain(FAKE_AZURE_BLOB_KEY);
  });

  it('fails its probe with a wrong SAS token, and never says the token or its sig', async () => {
    const { config } = await connection();
    const wrong = 'sv=2021-08-06&sp=rl&sig=wrong%2Bsignature';
    const result = await azureBlobAdapter.testConnection({ ...config, auth: 'sas' }, wrong);
    expect(result.ok).toBe(false);
    const error = (result as { error: string }).error;
    expect(error).toContain('403 AuthenticationFailed');
    expect(error).not.toContain('wrong');
    expect(error).not.toContain('sig=');
  });

  it('refuses its probe with no secret, before any request', async () => {
    const { config } = await connection();
    const before = blob.requests.length;
    const result = await azureBlobAdapter.testConnection(config, null);
    expect(result).toMatchObject({ ok: false });
    expect(blob.requests.length).toBe(before);
  });

  it('refuses a dispatch with no secret, as postgres is refused', async () => {
    const { connectionId } = await connection();
    const res = await h.app.inject({ method: 'GET', url: `/api/connections/${connectionId}` });
    expect(res.json()).toMatchObject({ secretStatus: 'ready' });
    const bare = await h.createConnection({
      kind: 'azure_blob',
      config: benchAzureBlobConfig(blob, 'bare'),
    });
    const stored = await h.app.inject({ method: 'GET', url: `/api/connections/${bare}` });
    expect(stored.json()).toMatchObject({ secretStatus: 'needs_secret' });
    const before = blob.requests.length;
    const { result } = await copyFrom(bare, { path: 'people.csv' });
    expect(result.status).toBe('failure');
    expect(blob.requests.length).toBe(before);
  });

  it('copies a CSV in a container into SQLite', async () => {
    const { prefix, connectionId } = await connection();
    blob.put(`${prefix}/in/people.csv`, CSV);
    const { result, readBack } = await copyFrom(connectionId, { path: 'in/people.csv' });
    expect(onlyOutputs(result, 'n')).toMatchObject({ rowsRead: 3, rowsWritten: 3, rowsFailed: 0 });
    expect((await readBack()).map((r) => r.name)).toEqual(CANONICAL_ROWS.map((r) => r.name));
  });

  it('copies a gzipped CSV, authorised by a SAS token', async () => {
    const { prefix, connectionId } = await connection(FAKE_AZURE_BLOB_SAS, { auth: 'sas' });
    blob.put(`${prefix}/people.csv.gz`, gzipSync(Buffer.from(CSV, 'utf8')));
    const { result } = await copyFrom(connectionId, {
      path: 'people.csv.gz',
      compression: 'gzip',
    });
    expect(onlyOutputs(result, 'n')).toMatchObject({ rowsRead: 3, rowsWritten: 3 });
  });

  it('reads a blob whose name has a space and a plus', async () => {
    const { prefix, connectionId } = await connection();
    blob.put(`${prefix}/in dir/a+b.csv`, CSV);
    const { result } = await copyFrom(connectionId, { path: 'in dir/a+b.csv' });
    expect(onlyOutputs(result, 'n')).toMatchObject({ rowsRead: 3 });
  });

  it('refuses a path that climbs out of the prefix, before any blob is read', async () => {
    const { prefix, connectionId } = await connection();
    blob.put(`${prefix}-secret/people.csv`, CSV);
    const before = blob.requests.length;
    const { result } = await copyFrom(connectionId, { path: `../${prefix}-secret/people.csv` });
    expect(result.status).toBe('failure');
    expect(result.failures.get('n')?.join(' ')).toContain('must not contain . or .. segments');
    expect(blob.requests.length).toBe(before);
  });

  it('fails a missing blob as permanent, naming the Azure code and not the URL', async () => {
    const { connectionId } = await connection(FAKE_AZURE_BLOB_SAS, { auth: 'sas' });
    const { result } = await copyFrom(connectionId, { path: 'nowhere.csv' });
    expect(result.status).toBe('failure');
    const failure = result.failures.get('n')?.join(' ') ?? '';
    expect(failure).toContain('404 BlobNotFound: The specified blob does not exist.');
    expect(failure).toContain(`azure://${blob.account}/${blob.container}/`);
    expect(failure).not.toContain('sig');
    expect(failure).not.toContain('RequestId');
  });

  it('classifies a 503 as transient and a 403 as permanent', async () => {
    const drain = async () => {
      for await (const _chunk of azureBlobBytes(target(), 'any.csv', undefined)) void _chunk;
    };
    blob.failNext(503, 'ServerBusy');
    await expect(drain()).rejects.toMatchObject({ kind: 'transient' });
    blob.failNext(403, 'AuthorizationPermissionMismatch');
    const denied = await drain().catch((err: unknown) => err);
    expect(denied).toBeInstanceOf(DatasetIoError);
    expect(denied).toMatchObject({ kind: 'permanent' });
  });

  it('refuses a SAS token with no sig, before any request', async () => {
    const before = blob.requests.length;
    const drain = async () => {
      const bytes = azureBlobBytes(target({ auth: 'sas', secret: 'sv=2021' }), 'a.csv', undefined);
      for await (const _chunk of bytes) void _chunk;
    };
    await expect(drain()).rejects.toMatchObject({ kind: 'permanent' });
    expect(blob.requests.length).toBe(before);
  });

  it('cancels a read whose signal is already aborted', async () => {
    const { prefix } = await connection();
    blob.put(`${prefix}/a.csv`, CSV);
    const controller = new AbortController();
    controller.abort();
    const read = async () => {
      for await (const _chunk of azureBlobBytes(target(), `${prefix}/a.csv`, controller.signal)) {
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

describe('#1404 OR13 S4a — wildcard paths on Azure Blob', () => {
  it('copies every blob the file name matches, in name order, and no other', async () => {
    const { prefix, connectionId } = await connection();
    blob.put(`${prefix}/in/2026/b.csv`, ROWS_B);
    blob.put(`${prefix}/in/2026/a.csv`, ROWS_A);
    blob.put(`${prefix}/in/2026/c.txt`, ROWS_A);
    blob.put(`${prefix}/in/2026/sub/d.csv`, ROWS_A);
    blob.put(`${prefix}/in/2026x.csv`, ROWS_A);
    const { result, readBack } = await copyFrom(connectionId, { path: 'in/2026/*.csv' });
    expect(onlyOutputs(result, 'n')).toMatchObject({ rowsRead: 3, rowsWritten: 3, rowsFailed: 0 });
    expect((await readBack()).map((r) => r.name)).toEqual(CANONICAL_ROWS.map((r) => r.name));
  });

  it('refuses when no blob matches, rather than copying zero rows', async () => {
    const { prefix, connectionId } = await connection();
    blob.put(`${prefix}/in/a.txt`, ROWS_A);
    const { result } = await copyFrom(connectionId, { path: 'in/*.csv' });
    expect(result.status).toBe('failure');
    expect(result.failures.get('n')?.join(' ')).toContain("no file matches '*.csv'");
  });

  it('lists a folder across pages, without its subfolders', async () => {
    const { prefix } = await connection();
    for (const name of ['a', 'b', 'c', 'd', 'e']) blob.put(`${prefix}/p/${name}.csv`, ROWS_A);
    blob.put(`${prefix}/p/sub/x.csv`, ROWS_A);
    blob.put(`${prefix}/p/sub/y.csv`, ROWS_A);
    const names = await azureBlobListFolder(target(), `${prefix}/p/`, {
      maxEntries: 100,
      signal: undefined,
      pageSize: 2,
    });
    expect(names).toEqual(['a', 'b', 'c', 'd', 'e'].map((n) => `${prefix}/p/${n}.csv`));
  });

  it('refuses a folder over the list limit', async () => {
    const { prefix } = await connection();
    for (const name of ['a', 'b', 'c']) blob.put(`${prefix}/q/${name}.csv`, ROWS_A);
    await expect(
      azureBlobListFolder(target(), `${prefix}/q/`, { maxEntries: 2, signal: undefined }),
    ).rejects.toMatchObject({ kind: 'permanent' });
  });
});

describe('#1404 OR13 S4f — service principal sign-in on Azure Blob', () => {
  /** A connection that signs in as the fake's service principal, with a client ID of its own. */
  async function principal(secret = FAKE_AZURE_CLIENT_SECRET) {
    const clientId = `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
    blob.registerClient(clientId);
    return connection(secret, {
      auth: 'service_principal',
      tenantId: blob.tenant,
      clientId,
      authorityHost: blob.authority,
    });
  }

  it('passes its probe and copies a CSV, signing in once for both', async () => {
    const { prefix, config, connectionId } = await principal();
    blob.put(`${prefix}/people.csv`, CSV);
    const before = blob.tokenRequests;
    expect(await azureBlobAdapter.testConnection(config, FAKE_AZURE_CLIENT_SECRET)).toEqual({
      ok: true,
      probed: 'liveness',
    });
    const { result, readBack } = await copyFrom(connectionId, { path: 'people.csv' });
    expect(onlyOutputs(result, 'n')).toMatchObject({ rowsRead: 3, rowsWritten: 3 });
    expect((await readBack()).map((r) => r.name)).toEqual(CANONICAL_ROWS.map((r) => r.name));
    expect(blob.tokenRequests - before).toBe(1);
  });

  it('signs in again once a token is within five minutes of expiry', async () => {
    const { config } = await principal();
    blob.tokenLifetime(240);
    try {
      const before = blob.tokenRequests;
      await azureBlobAdapter.testConnection(config, FAKE_AZURE_CLIENT_SECRET);
      await azureBlobAdapter.testConnection(config, FAKE_AZURE_CLIENT_SECRET);
      expect(blob.tokenRequests - before).toBe(2);
    } finally {
      blob.tokenLifetime(3600);
    }
  });

  it('fails a wrong client secret as permanent, naming the Entra code and not the secret', async () => {
    const { config } = await principal();
    const wrong = 'wrong~client~secret~value';
    const before = blob.requests.length;
    const result = await azureBlobAdapter.testConnection(config, wrong);
    expect(result.ok).toBe(false);
    const error = (result as { error: string }).error;
    expect(error).toContain('AADSTS7000215');
    expect(error).not.toContain(wrong);
    expect(error).not.toContain('Trace ID');
    // No Blob request is sent without a token.
    expect(blob.requests.length).toBe(before);

    const { config: cfg } = await principal();
    await expect(
      azureBlobBytes(
        target({
          auth: 'service_principal',
          secret: wrong,
          tenantId: blob.tenant,
          clientId: String(cfg['clientId']),
          authorityHost: blob.authority,
        }),
        'x.csv',
        undefined,
      ).next(),
    ).rejects.toMatchObject({ kind: 'permanent' });
  });

  it('classifies a sign-in service fault as transient', async () => {
    const { config: cfg } = await principal();
    blob.failNextToken(503);
    await expect(
      azureBlobBytes(
        target({
          auth: 'service_principal',
          secret: FAKE_AZURE_CLIENT_SECRET,
          tenantId: blob.tenant,
          clientId: String(cfg['clientId']),
          authorityHost: blob.authority,
        }),
        'x.csv',
        undefined,
      ).next(),
    ).rejects.toMatchObject({ kind: 'transient' });
  });

  it('refuses a service principal with no tenant, before any request', async () => {
    const { config } = await principal();
    const rest: Record<string, unknown> = { ...config };
    delete rest['tenantId'];
    const before = blob.tokenRequests;
    const result = await azureBlobAdapter.testConnection(rest, FAKE_AZURE_CLIENT_SECRET);
    expect(result).toMatchObject({ ok: false });
    expect((result as { error: string }).error).toContain('tenant');
    expect(blob.tokenRequests).toBe(before);
  });
});

// A real Azurite, named by the environment. SKIPPED is not PASSED: CI runs
// this once its workflow starts an Azurite service and sets these variables.
// Azurite's well-known development account and key are the usual values.

const LIVE_ENDPOINT = process.env['STUDIO_TEST_AZURE_BLOB_ENDPOINT'];

describe.skipIf(LIVE_ENDPOINT === undefined)('azure_blob against a live Azurite', () => {
  const secret = process.env['STUDIO_TEST_AZURE_BLOB_KEY'] ?? '';
  const config = {
    account: process.env['STUDIO_TEST_AZURE_BLOB_ACCOUNT'] ?? 'devstoreaccount1',
    container: process.env['STUDIO_TEST_AZURE_BLOB_CONTAINER'] ?? 'studio-test',
    prefix: `studio-${process.pid}-${Date.now()}`,
    endpoint: LIVE_ENDPOINT ?? '',
  };

  /** Put a block blob with Shared Key, the way a fixture lands; the connector itself only reads. */
  async function putBlob(name: string, body: Buffer): Promise<void> {
    const { azureBlobUrl, sharedKeyAuthorization, AZURE_BLOB_API_VERSION } =
      await import('../azure-blob-client.js');
    const url = azureBlobUrl(config, `${config.prefix}/${name}`);
    const headers: Record<string, string> = {
      'content-length': String(body.length),
      'x-ms-blob-type': 'BlockBlob',
      'x-ms-date': new Date().toUTCString(),
      'x-ms-version': AZURE_BLOB_API_VERSION,
    };
    headers['authorization'] = sharedKeyAuthorization(
      { method: 'PUT', url, headers, account: config.account },
      secret,
    );
    const res = await fetch(url, { method: 'PUT', headers, body });
    if (!res.ok) throw new Error(`fixture PUT ${name} failed: ${res.status}`);
  }

  beforeAll(async () => {
    await putBlob('people.csv', Buffer.from(CSV, 'utf8'));
    await putBlob('people.csv.gz', gzipSync(Buffer.from(CSV, 'utf8')));
    await putBlob('in/part-1.csv', Buffer.from(ROWS_A));
    await putBlob('in/part-2.csv', Buffer.from(ROWS_B));
  });

  it('passes its probe', async () => {
    expect(await azureBlobAdapter.testConnection(config, secret)).toEqual({
      ok: true,
      probed: 'liveness',
    });
  });

  it('fails its probe with a wrong key as a refusal that does not echo it', async () => {
    const wrong = Buffer.from('not-the-account-key-0123456789').toString('base64');
    const result = await azureBlobAdapter.testConnection(config, wrong);
    expect(result.ok).toBe(false);
    expect((result as { error: string }).error).toMatch(/403/);
    expect((result as { error: string }).error).not.toContain(wrong);
  });

  it('copies a CSV and a gzipped CSV into SQLite', async () => {
    const connectionId = await h.createConnection({ kind: 'azure_blob', config, secret });
    const plain = await copyFrom(connectionId, { path: 'people.csv' });
    expect(onlyOutputs(plain.result, 'n')).toMatchObject({ rowsRead: 3, rowsWritten: 3 });
    const gzip = await copyFrom(connectionId, { path: 'people.csv.gz', compression: 'gzip' });
    expect(onlyOutputs(gzip.result, 'n')).toMatchObject({ rowsRead: 3, rowsWritten: 3 });
  });

  it('copies every blob a wildcard matches', async () => {
    const connectionId = await h.createConnection({ kind: 'azure_blob', config, secret });
    const both = await copyFrom(connectionId, { path: 'in/part-*.csv' });
    expect(onlyOutputs(both.result, 'n')).toMatchObject({ rowsRead: 3, rowsWritten: 3 });
  });
});
