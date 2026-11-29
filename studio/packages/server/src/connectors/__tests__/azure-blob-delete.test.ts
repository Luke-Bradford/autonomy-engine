import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DELETE_ACTIVITY_TYPE, getActivity } from '@autonomy-studio/shared';
import { benchAzureBlob, benchAzureBlobConfig } from '../../conformance/backends.js';
import {
  FAKE_AZURE_BLOB_KEY,
  FAKE_AZURE_BLOB_SAS,
  type FakeAzureBlob,
} from '../../conformance/fake-azure-blob.js';
import { createHarness, onlyOutputs, type Harness } from '../../conformance/harness.js';
import { azureBlobAdapter } from '../azure-blob.js';
import {
  azureBlobDelete,
  azureBlobListObjects,
  azureBlobProperties,
  azureBlobUpload,
  type AzureBlobTarget,
} from '../azure-blob-client.js';
import type { ActivityContext, ActivityEvent } from '../types.js';

/**
 * #1404 OR13 S4c — Delete on an `azure_blob` connection: one blob, or the
 * blobs in a folder that match the wildcard and the modified window, with
 * Include subfolders. Against `fake-azure-blob.ts`, which checks every
 * request's Shared Key signature or SAS. The last block deletes against a REAL
 * Azurite when the `STUDIO_TEST_AZURE_BLOB_*` variables name one.
 */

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

/** A fresh prefix with `in/a.txt`, `in/b.csv`, `in/sub/c.txt` and `in/sub/deep/d.txt`. */
function seeded(): string {
  const prefix = `del${++seq}`;
  blob.put(`${prefix}/in/a.txt`, 'a');
  blob.put(`${prefix}/in/b.csv`, 'b');
  blob.put(`${prefix}/in/sub/c.txt`, 'c');
  blob.put(`${prefix}/in/sub/deep/d.txt`, 'd');
  // A sibling whose name starts with the folder's: never inside it.
  blob.put(`${prefix}/in-other/a.txt`, 'x');
  return prefix;
}

const left = (prefix: string) => blob.names(`${prefix}/`).map((n) => n.slice(prefix.length + 1));

/** Run Delete on the adapter directly, as the executor would. */
async function run(
  prefix: string,
  input: Record<string, unknown>,
  over: { writable?: boolean; signal?: AbortSignal; sas?: boolean } = {},
): Promise<ActivityEvent[]> {
  const ctx: ActivityContext = {
    runId: 'run_1',
    nodeId: 'n1',
    attemptId: 'n1#0',
    activityType: DELETE_ACTIVITY_TYPE,
    input,
    connectionConfig: {
      ...benchAzureBlobConfig(blob, prefix),
      writable: over.writable ?? true,
      ...(over.sas === true ? { auth: 'sas' } : {}),
    },
    signal: over.signal ?? new AbortController().signal,
  };
  const secret = over.sas === true ? FAKE_AZURE_BLOB_SAS : FAKE_AZURE_BLOB_KEY;
  const events: ActivityEvent[] = [];
  for await (const ev of azureBlobAdapter.runActivity(ctx, secret)) events.push(ev);
  return events;
}

async function outputsOf(prefix: string, input: Record<string, unknown>, over = {}) {
  const ev = (await run(prefix, input, over)).at(-1)!;
  if (ev.type !== 'succeeded') throw new Error(`expected success, got ${JSON.stringify(ev)}`);
  return ev.outputs as Record<string, unknown>;
}

async function failureOf(
  prefix: string,
  input: Record<string, unknown>,
  over: { writable?: boolean } = {},
) {
  const ev = (await run(prefix, input, over)).at(-1)!;
  if (ev.type !== 'failed') throw new Error(`expected failure, got ${JSON.stringify(ev)}`);
  return ev;
}

const label = (prefix: string, name: string) =>
  `azure://${blob.account}/${blob.container}/${prefix}/${name}`;

describe('#1404 OR13 S4c — Delete on Azure Blob', () => {
  it('deletes one blob through a pipeline, and the outputs meet the catalog contract', async () => {
    const prefix = seeded();
    const connectionId = await h.createConnection({
      kind: 'azure_blob',
      config: { ...benchAzureBlobConfig(blob, prefix), writable: true },
      secret: FAKE_AZURE_BLOB_KEY,
    });
    const result = await h.runDoc({
      nodes: [
        {
          id: 'n',
          type: DELETE_ACTIVITY_TYPE,
          position: { x: 0, y: 0 },
          connectionId,
          config: { pathType: 'file', path: 'in/a.txt' },
        },
      ],
    });
    const outputs = onlyOutputs(result, 'n');
    expect(outputs).toEqual({
      path: label(prefix, 'in/a.txt'),
      filesDeleted: 1,
      foldersDeleted: 0,
      logPath: null,
    });
    expect(Object.keys(outputs).sort()).toEqual(
      getActivity(DELETE_ACTIVITY_TYPE)!
        .outputs.map((o) => o.name)
        .sort(),
    );
    expect(left(prefix)).toEqual([
      'in-other/a.txt',
      'in/b.csv',
      'in/sub/c.txt',
      'in/sub/deep/d.txt',
    ]);
  });

  it('deletes the blobs directly in a folder that the wildcard matches, with a SAS too', async () => {
    const prefix = seeded();
    const outputs = await outputsOf(
      prefix,
      { pathType: 'folder', path: 'in/', wildcard: '*.txt' },
      { sas: true },
    );
    expect(outputs).toMatchObject({ path: label(prefix, 'in/'), filesDeleted: 1 });
    expect(left(prefix)).toEqual([
      'in-other/a.txt',
      'in/b.csv',
      'in/sub/c.txt',
      'in/sub/deep/d.txt',
    ]);
  });

  it('with Include subfolders, deletes the matches at every depth, and nothing beside the folder', async () => {
    const prefix = seeded();
    const outputs = await outputsOf(prefix, {
      pathType: 'folder',
      path: 'in',
      wildcard: '*.txt',
      recursive: true,
      maxConcurrentConnections: 2,
    });
    expect(outputs).toMatchObject({ filesDeleted: 3, foldersDeleted: 0 });
    expect(left(prefix)).toEqual(['in-other/a.txt', 'in/b.csv']);
  });

  it('keeps an ADLS Gen2 directory entry, which is not a file', async () => {
    const prefix = seeded();
    blob.putDirectory(`${prefix}/in/sub`);
    const outputs = await outputsOf(prefix, { pathType: 'folder', path: 'in', recursive: true });
    expect(outputs).toMatchObject({ filesDeleted: 4 });
    expect(left(prefix)).toEqual(['in-other/a.txt', 'in/sub']);
  });

  it('#1404 S4d: keeps an ADLS Gen2 directory named as a file, which is not one', async () => {
    const prefix = seeded();
    blob.putDirectory(`${prefix}/in/dir`);
    const outputs = await outputsOf(prefix, { pathType: 'file', path: 'in/dir' });
    expect(outputs).toMatchObject({ filesDeleted: 0 });
    expect(left(prefix)).toContain('in/dir');
  });

  it('deletes only the blobs last modified in the window, and keeps one outside it', async () => {
    const prefix = `del${++seq}`;
    blob.put(`${prefix}/in/old.txt`, 'o', new Date('2026-01-01T00:00:00Z'));
    blob.put(`${prefix}/in/new.txt`, 'n', new Date('2026-06-01T00:00:00Z'));
    const window = { modifiedStart: '2026-03-01T00:00:00Z' };
    expect(await outputsOf(prefix, { pathType: 'folder', path: 'in', ...window })).toMatchObject({
      filesDeleted: 1,
    });
    expect(left(prefix)).toEqual(['in/old.txt']);
    expect(
      await outputsOf(prefix, { pathType: 'file', path: 'in/old.txt', ...window }),
    ).toMatchObject({ filesDeleted: 0 });
    expect(left(prefix)).toEqual(['in/old.txt']);
  });

  it('matches nothing at a missing path, and fails then under Fail if nothing matched', async () => {
    const prefix = seeded();
    expect(await outputsOf(prefix, { pathType: 'file', path: 'gone.txt' })).toMatchObject({
      filesDeleted: 0,
    });
    const failure = await failureOf(prefix, {
      pathType: 'folder',
      path: 'nowhere',
      failIfNothingMatched: true,
    });
    expect(failure).toMatchObject({ kind: 'permanent' });
    expect(failure.error).toContain('nothing to delete: no blob in');
    expect(left(prefix)).toHaveLength(5);
  });

  it('writes Info lines for each blob deleted to the run log', async () => {
    const prefix = seeded();
    const events = await run(prefix, { pathType: 'file', path: 'in/a.txt', logLevel: 'info' });
    expect(JSON.stringify(events)).toContain('FileDelete');
    expect(events.at(-1)).toMatchObject({ type: 'succeeded' });
  });

  it('fails with the outputs so far when a delete is refused, naming the blob', async () => {
    const prefix = seeded();
    // The HEAD passes; the DELETE meets a lease.
    blob.failNext(412, 'LeaseIdMissing', 'DELETE');
    const events = await run(prefix, { pathType: 'file', path: 'in/a.txt' });
    const ev = events.at(-1)!;
    expect(ev).toMatchObject({ type: 'failed', kind: 'permanent' });
    expect(ev.type === 'failed' && ev.error).toContain('LeaseIdMissing');
    expect(events.filter((e) => e.type === 'output').map((e) => e.name)).toContain('filesDeleted');
    expect(left(prefix)).toHaveLength(5);
  });

  it('refuses a connection that does not allow writes, before any request', async () => {
    const prefix = seeded();
    const before = blob.requests.length;
    const failure = await failureOf(
      prefix,
      { pathType: 'file', path: 'in/a.txt' },
      { writable: false },
    );
    expect(failure.error).toContain('does not allow writes');
    expect(blob.requests.length).toBe(before);
  });

  it('refuses a path that climbs out of the prefix, before any request', async () => {
    const prefix = seeded();
    const before = blob.requests.length;
    const failure = await failureOf(prefix, { pathType: 'folder', path: '../other' });
    expect(failure.error).toContain('must not contain . or .. segments');
    expect(blob.requests.length).toBe(before);
  });

  it('refuses Delete empty folders and a log folder, before any request', async () => {
    const prefix = seeded();
    const before = blob.requests.length;
    const folders = await failureOf(prefix, {
      pathType: 'folder',
      path: 'in',
      recursive: true,
      deleteEmptyFolders: true,
    });
    expect(folders.error).toContain('turn off Delete empty folders');
    const log = await failureOf(prefix, {
      pathType: 'folder',
      path: 'in',
      logLevel: 'info',
      logTo: 'folder',
      logFolder: 'logs',
    });
    expect(log.error).toContain('the run log');
    expect(blob.requests.length).toBe(before);
    expect(left(prefix)).toHaveLength(5);
  });

  it('cancels before any delete when the signal is already aborted', async () => {
    const prefix = seeded();
    const abort = new AbortController();
    abort.abort();
    const ev = (
      await run(prefix, { pathType: 'file', path: 'in/a.txt' }, { signal: abort.signal })
    ).at(-1);
    expect(ev).toMatchObject({ type: 'failed', kind: 'cancelled' });
    expect(left(prefix)).toHaveLength(5);
  });
});

describe('#1404 OR13 S4c — the Azure Blob client for Delete', () => {
  const target = (): AzureBlobTarget => ({
    account: blob.account,
    container: blob.container,
    endpoint: blob.endpoint,
    auth: 'shared_key',
    secret: FAKE_AZURE_BLOB_KEY,
    timeoutMs: 5_000,
  });

  it('lists every blob below a folder across pages, with its size and modified time', async () => {
    const prefix = seeded();
    const listed = await azureBlobListObjects(target(), `${prefix}/in/`, {
      recursive: true,
      maxEntries: 100,
      signal: undefined,
      pageSize: 1,
    });
    expect(listed.map((o) => [o.key.slice(prefix.length + 1), o.size])).toEqual([
      ['in/a.txt', 1],
      ['in/b.csv', 1],
      ['in/sub/c.txt', 1],
      ['in/sub/deep/d.txt', 1],
    ]);
    expect(listed.every((o) => Number.isFinite(o.lastModified))).toBe(true);
  });

  it('refuses a listing over the entry limit', async () => {
    const prefix = seeded();
    await expect(
      azureBlobListObjects(target(), `${prefix}/in/`, {
        recursive: true,
        maxEntries: 3,
        signal: undefined,
      }),
    ).rejects.toThrow('more than the 3-entry list limit');
  });

  it("reads a blob's properties, null when it is missing, and deletes it", async () => {
    const prefix = seeded();
    const at = new Date('2026-02-03T04:05:06Z');
    blob.put(`${prefix}/when.txt`, 'four', at);
    expect(await azureBlobProperties(target(), `${prefix}/when.txt`, undefined)).toEqual({
      key: `${prefix}/when.txt`,
      size: 4,
      lastModified: at.getTime(),
      // #1404 S4d — and its creation time, and that it is not a directory.
      created: at.getTime(),
      directory: false,
    });
    await azureBlobDelete(target(), `${prefix}/when.txt`, undefined);
    expect(await azureBlobProperties(target(), `${prefix}/when.txt`, undefined)).toBeNull();
    // A blob already gone is not an error: someone else deleted it.
    await expect(
      azureBlobDelete(target(), `${prefix}/when.txt`, undefined),
    ).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// A real Azurite, named by the environment, as in `azure-blob.test.ts`.
// SKIPPED is not PASSED: CI runs this once its workflow starts Azurite.

const LIVE_ENDPOINT = process.env['STUDIO_TEST_AZURE_BLOB_ENDPOINT'];

describe.skipIf(LIVE_ENDPOINT === undefined)('Delete against a live Azurite', () => {
  const secret = process.env['STUDIO_TEST_AZURE_BLOB_KEY'] ?? '';
  const config = {
    account: process.env['STUDIO_TEST_AZURE_BLOB_ACCOUNT'] ?? 'devstoreaccount1',
    container: process.env['STUDIO_TEST_AZURE_BLOB_CONTAINER'] ?? 'studio-test',
    prefix: `studio-delete-${process.pid}-${Date.now()}`,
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
  async function put(name: string): Promise<void> {
    async function* body(): AsyncGenerator<Buffer> {
      yield Buffer.from('x');
    }
    await azureBlobUpload(live(), `${config.prefix}/${name}`, body(), {
      ifNoneMatch: false,
      signal: undefined,
    });
  }

  it("deletes a folder's matches at every depth, and leaves the rest", async () => {
    await put('in/a.txt');
    await put('in/b.csv');
    await put('in/sub/c.txt');
    const connectionId = await h.createConnection({ kind: 'azure_blob', config, secret });
    const result = await h.runDoc({
      nodes: [
        {
          id: 'n',
          type: DELETE_ACTIVITY_TYPE,
          position: { x: 0, y: 0 },
          connectionId,
          config: { pathType: 'folder', path: 'in', wildcard: '*.txt', recursive: true },
        },
      ],
    });
    expect(onlyOutputs(result, 'n')).toMatchObject({ filesDeleted: 2 });
    const rest = await azureBlobListObjects(live(), `${config.prefix}/`, {
      recursive: true,
      maxEntries: 100,
      signal: undefined,
    });
    expect(rest.map((o) => o.key.slice(config.prefix.length + 1))).toEqual(['in/b.csv']);
  });
});
