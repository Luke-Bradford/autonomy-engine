import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  GET_METADATA_ACTIVITY_TYPE,
  GET_METADATA_FS_FIELDS,
  getActivity,
} from '@autonomy-studio/shared';
import { benchAzureBlob, benchAzureBlobConfig } from '../../conformance/backends.js';
import {
  FAKE_AZURE_BLOB_KEY,
  FAKE_AZURE_BLOB_SAS,
  type FakeAzureBlob,
} from '../../conformance/fake-azure-blob.js';
import { azureBlobAdapter } from '../azure-blob.js';
import { azureBlobUpload, type AzureBlobTarget } from '../azure-blob-client.js';
import type { ActivityContext, ActivityEvent, ResolvedDataset } from '../types.js';

/**
 * #1404 OR13 S4d — Get metadata on an `azure_blob` connection: a blob's or a
 * folder's facts, a folder's child items, Wait until, and a delimited
 * dataset's columns, read as on S3 (`remote-metadata.ts`). Azure keeps a
 * creation time, so Created is filled; an ADLS Gen2 directory is a folder,
 * even an empty one. Against `fake-azure-blob.ts`, which checks every
 * request's Shared Key signature or SAS. The last block reads a REAL Azurite
 * when the `STUDIO_TEST_AZURE_BLOB_*` variables name one.
 */

let blob: FakeAzureBlob;
let seq = 0;
const OLD = new Date('2026-01-01T00:00:00Z');
const NEW = new Date('2026-06-01T00:00:00Z');
const B_CSV = 'id,name\n1,Zoë\n';

beforeAll(async () => {
  blob = await benchAzureBlob();
});

/**
 * A fresh prefix with `in/a.txt` (old), `in/b.csv` (new), `in/sub/c.txt`,
 * `in/sub/deep/d.txt`, an empty ADLS Gen2 directory `in/empty`, and a sibling
 * `in-other/x.txt` that is never inside `in`.
 */
function seeded(): string {
  const prefix = `md${++seq}`;
  blob.put(`${prefix}/in/a.txt`, 'hello', OLD);
  blob.put(`${prefix}/in/b.csv`, B_CSV, NEW);
  blob.put(`${prefix}/in/sub/c.txt`, 'c', NEW);
  blob.put(`${prefix}/in/sub/deep/d.txt`, 'd', NEW);
  blob.putDirectory(`${prefix}/in/empty`);
  blob.put(`${prefix}/in-other/x.txt`, 'x', NEW);
  return prefix;
}

async function run(
  prefix: string,
  input: Record<string, unknown>,
  over: { dataset?: ResolvedDataset; secret?: string; sas?: boolean } = {},
): Promise<ActivityEvent> {
  const ctx: ActivityContext = {
    runId: 'run_1',
    nodeId: 'n1',
    attemptId: 'n1#0',
    activityType: GET_METADATA_ACTIVITY_TYPE,
    input,
    connectionConfig: {
      ...benchAzureBlobConfig(blob, prefix),
      ...(over.sas === true ? { auth: 'sas' } : {}),
    },
    signal: new AbortController().signal,
    ...(over.dataset === undefined ? {} : { datasets: { source: over.dataset } }),
  };
  const secret = over.secret ?? (over.sas === true ? FAKE_AZURE_BLOB_SAS : FAKE_AZURE_BLOB_KEY);
  const events: ActivityEvent[] = [];
  for await (const ev of azureBlobAdapter.runActivity(ctx, secret)) events.push(ev);
  expect(events).toHaveLength(1);
  return events[0]!;
}

async function outputsOf(
  prefix: string,
  input: Record<string, unknown>,
  over: Parameters<typeof run>[2] = {},
): Promise<Record<string, unknown>> {
  const ev = await run(prefix, input, over);
  if (ev.type !== 'succeeded') throw new Error(`expected success, got ${JSON.stringify(ev)}`);
  return ev.outputs as Record<string, unknown>;
}

async function failureOf(
  prefix: string,
  input: Record<string, unknown>,
  over: Parameters<typeof run>[2] = {},
) {
  const ev = await run(prefix, input, over);
  if (ev.type !== 'failed') throw new Error(`expected failure, got ${JSON.stringify(ev)}`);
  return ev;
}

const fileFields = GET_METADATA_FS_FIELDS.filter((f) => f !== 'childItems');
const label = (prefix: string, name: string) =>
  `azure://${blob.account}/${blob.container}/${prefix}/${name}`;

describe('Get metadata on azure_blob (#1404 OR13 S4d)', () => {
  it('is offered on an azure_blob connection, by path or on a dataset', () => {
    const entry = getActivity(GET_METADATA_ACTIVITY_TYPE);
    expect(entry?.connectionKinds).toContain('azure_blob');
    expect(entry?.datasetKinds?.optionalOn).toContain('azure_blob');
  });

  it("reads a blob's facts, with its creation time", async () => {
    const prefix = seeded();
    const out = await outputsOf(prefix, { path: 'in/a.txt', fieldList: fileFields });
    expect(out).toMatchObject({
      path: label(prefix, 'in/a.txt'),
      exists: true,
      itemName: 'a.txt',
      itemType: 'file',
      size: 5,
      created: OLD.toISOString(),
      lastModified: OLD.toISOString(),
      contentMD5: createHash('md5').update('hello').digest('base64'),
      childItems: null,
      structure: null,
    });
  });

  it('reads with a SAS token too', async () => {
    const prefix = seeded();
    const out = await outputsOf(prefix, { path: 'in/a.txt', fieldList: ['size'] }, { sas: true });
    expect(out['size']).toBe(5);
  });

  it("reads a folder's facts and lists its child items in name order", async () => {
    const prefix = seeded();
    const out = await outputsOf(prefix, {
      path: 'in',
      fieldList: ['exists', 'itemName', 'itemType', 'size', 'created', 'childItems'],
    });
    expect(out).toMatchObject({
      path: label(prefix, 'in/'),
      exists: true,
      itemName: 'in',
      itemType: 'directory',
      size: null,
      created: null,
    });
    expect(out['childItems']).toEqual([
      { name: 'a.txt', type: 'file', size: 5, lastModified: OLD.toISOString() },
      {
        name: 'b.csv',
        type: 'file',
        size: Buffer.byteLength(B_CSV),
        lastModified: NEW.toISOString(),
      },
      { name: 'empty', type: 'directory', size: null, lastModified: null },
      { name: 'sub', type: 'directory', size: null, lastModified: null },
    ]);
  });

  it('lists every depth in tree order with Include subfolders', async () => {
    const prefix = seeded();
    const out = await outputsOf(prefix, { path: 'in', fieldList: ['childItems'], recursive: true });
    expect((out['childItems'] as { name: string }[]).map((c) => c.name)).toEqual([
      'a.txt',
      'b.csv',
      'empty',
      'sub',
      'sub/c.txt',
      'sub/deep',
      'sub/deep/d.txt',
    ]);
  });

  it('filters child items by name, type and modified window', async () => {
    const prefix = seeded();
    const names = async (extra: Record<string, unknown>) =>
      (
        (await outputsOf(prefix, { path: 'in', fieldList: ['childItems'], ...extra }))[
          'childItems'
        ] as { name: string }[]
      ).map((c) => c.name);
    expect(await names({ childFilter: '*.txt' })).toEqual(['a.txt']);
    expect(await names({ childType: 'folders' })).toEqual(['empty', 'sub']);
    expect(await names({ childType: 'files', recursive: true })).toEqual([
      'a.txt',
      'b.csv',
      'sub/c.txt',
      'sub/deep/d.txt',
    ]);
    expect(await names({ modifiedStart: '2026-03-01T00:00:00Z' })).toEqual(['b.csv']);
  });

  it('an empty ADLS Gen2 directory is a folder that exists, with no child items', async () => {
    const prefix = seeded();
    for (const path of ['in/empty', 'in/empty/']) {
      const out = await outputsOf(prefix, {
        path,
        fieldList: ['exists', 'itemType', 'size', 'childItems'],
      });
      expect(out, path).toMatchObject({
        path: label(prefix, 'in/empty/'),
        exists: true,
        itemType: 'directory',
        size: null,
        childItems: [],
      });
    }
  });

  it('answers Exists false for a missing path, and fails without Exists', async () => {
    const prefix = seeded();
    const out = await outputsOf(prefix, { path: 'in/nope.txt', fieldList: ['exists', 'size'] });
    expect(out).toMatchObject({ exists: false, size: null });
    // `in` is a folder, but `i` is not one: a name prefix is not a folder.
    expect(await outputsOf(prefix, { path: 'i', fieldList: ['exists'] })).toMatchObject({
      exists: false,
    });
    // A file is not a folder: `in/a.txt/` names none.
    expect(await outputsOf(prefix, { path: 'in/a.txt/', fieldList: ['exists'] })).toMatchObject({
      exists: false,
    });
    const ev = await failureOf(prefix, { path: 'in/nope.txt', fieldList: ['size'] });
    expect(ev).toMatchObject({ kind: 'permanent', error: "'in/nope.txt' does not exist" });
  });

  it('refuses Child items on a blob, before reading it', async () => {
    const prefix = seeded();
    const ev = await failureOf(prefix, { path: 'in/a.txt', fieldList: ['childItems'] });
    expect(ev).toMatchObject({
      kind: 'permanent',
      error: "Child items needs a folder, and 'in/a.txt' is a file",
    });
  });

  it('refuses a path that leaves the prefix before any request', async () => {
    const prefix = seeded();
    const before = blob.requests.length;
    const ev = await failureOf(prefix, { path: '../other/a.txt', fieldList: ['exists'] });
    expect(ev.kind).toBe('permanent');
    expect(blob.requests.length).toBe(before);
  });

  it('requires a path or a dataset, in its own words', async () => {
    const prefix = seeded();
    const ev = await failureOf(prefix, { fieldList: ['exists'] });
    expect(ev.error).toBe(
      'File or folder path, or a delimited dataset chosen on Source, is required on an azure_blob connection',
    );
  });

  it('fails as permanent with a wrong secret, without the secret in the message', async () => {
    const prefix = seeded();
    const wrong = Buffer.from('wrong-account-key').toString('base64');
    const ev = await failureOf(
      prefix,
      { path: 'in/a.txt', fieldList: ['size'] },
      { secret: wrong },
    );
    expect(ev.kind).toBe('permanent');
    expect(ev.error).toContain('AuthenticationFailed');
    expect(ev.error).not.toContain(wrong);
  });

  describe('Wait until', () => {
    const timers = { checkEverySeconds: 5, giveUpAfterSeconds: 60 };

    it('is not ready while the blob is missing, too small or empty, or the directory empty', async () => {
      const prefix = seeded();
      blob.put(`${prefix}/in/zero.txt`, '');
      for (const input of [
        { path: 'in/later.txt', waitUntil: 'exists' },
        { path: 'in/a.txt', waitUntil: 'minimumSize', minimumSize: 6 },
        { path: 'in/zero.txt', waitUntil: 'nonEmpty' },
        { path: 'in/empty', waitUntil: 'nonEmpty' },
      ]) {
        const ev = await run(prefix, { ...input, fieldList: ['exists'], ...timers });
        expect(ev, JSON.stringify(input)).toMatchObject({
          type: 'notReady',
          recheckAfterSeconds: 5,
          giveUpAfterSeconds: 60,
        });
      }
    });

    it('reads the fields once the condition holds', async () => {
      const prefix = seeded();
      const out = await outputsOf(prefix, {
        path: 'in/a.txt',
        fieldList: ['size'],
        waitUntil: 'minimumSize',
        minimumSize: 5,
        ...timers,
      });
      expect(out['size']).toBe(5);
      blob.put(`${prefix}/in/empty/now.txt`, 'n');
      const dir = await outputsOf(prefix, {
        path: 'in/empty',
        fieldList: ['itemType'],
        waitUntil: 'nonEmpty',
        ...timers,
      });
      expect(dir['itemType']).toBe('directory');
    });

    it('fails a size wait on a folder', async () => {
      const prefix = seeded();
      const ev = await failureOf(prefix, {
        path: 'in',
        fieldList: ['exists'],
        waitUntil: 'minimumSize',
        minimumSize: 1,
        ...timers,
      });
      expect(ev.error).toBe("It is at least N bytes needs a file, and 'in' is a directory");
    });
  });

  describe('a delimited dataset chosen on Source', () => {
    const dataset = (path: string, extra: Record<string, unknown> = {}): ResolvedDataset => ({
      id: 'ds_1',
      name: 'orders',
      kind: 'delimited',
      config: { path, header: true, ...extra },
      columns: [],
    });

    it("reads the blob's facts and its columns", async () => {
      const prefix = seeded();
      const out = await outputsOf(
        prefix,
        { fieldList: ['exists', 'size', 'structure', 'columnCount'] },
        { dataset: dataset('in/b.csv') },
      );
      expect(out).toMatchObject({
        path: label(prefix, 'in/b.csv'),
        exists: true,
        size: Buffer.byteLength(B_CSV),
        structure: [
          { name: 'id', type: 'string' },
          { name: 'name', type: 'string' },
        ],
        columnCount: 2,
      });
    });

    it('reads a gzip blob through the dataset', async () => {
      const prefix = seeded();
      blob.put(`${prefix}/in/z.csv.gz`, gzipSync('x,y,z\n1,2,3\n'));
      const out = await outputsOf(
        prefix,
        { fieldList: ['columnCount'] },
        { dataset: dataset('in/z.csv.gz', { compression: 'gzip' }) },
      );
      expect(out['columnCount']).toBe(3);
    });

    it('answers Exists false for a missing blob', async () => {
      const prefix = seeded();
      const out = await outputsOf(
        prefix,
        { fieldList: ['exists', 'columnCount'] },
        { dataset: dataset('in/none.csv') },
      );
      expect(out).toMatchObject({ exists: false, columnCount: null });
    });

    it('refuses a wildcard dataset and a path beside the dataset', async () => {
      const prefix = seeded();
      const wild = await failureOf(
        prefix,
        { fieldList: ['exists'] },
        { dataset: dataset('in/*.csv') },
      );
      expect(wild.error).toContain('wildcard');
      const both = await failureOf(
        prefix,
        { path: 'in/b.csv', fieldList: ['exists'] },
        { dataset: dataset('in/b.csv') },
      );
      expect(both.error).toBe(
        'a dataset chosen on Source names what to read; clear File or folder path',
      );
    });
  });
});

// ---------------------------------------------------------------------------
// A real Azurite, named by the environment, as in `azure-blob.test.ts`.
// SKIPPED is not PASSED: CI runs this once its workflow starts Azurite.

const LIVE_ENDPOINT = process.env['STUDIO_TEST_AZURE_BLOB_ENDPOINT'];

describe.skipIf(LIVE_ENDPOINT === undefined)('Get metadata against a live Azurite', () => {
  const secret = process.env['STUDIO_TEST_AZURE_BLOB_KEY'] ?? '';
  const config = {
    account: process.env['STUDIO_TEST_AZURE_BLOB_ACCOUNT'] ?? 'devstoreaccount1',
    container: process.env['STUDIO_TEST_AZURE_BLOB_CONTAINER'] ?? 'studio-test',
    prefix: `studio-metadata-${process.pid}-${Date.now()}`,
    endpoint: LIVE_ENDPOINT ?? '',
  };
  const live = (): AzureBlobTarget => ({
    account: config.account,
    container: config.container,
    endpoint: config.endpoint,
    auth: 'shared_key',
    secret,
    timeoutMs: 10_000,
  });
  async function put(name: string, text: string): Promise<void> {
    async function* body(): AsyncGenerator<Buffer> {
      yield Buffer.from(text);
    }
    await azureBlobUpload(live(), `${config.prefix}/${name}`, body(), {
      ifNoneMatch: false,
      signal: undefined,
    });
  }

  it("reads a blob's facts and a folder's child items", async () => {
    await put('in/a.txt', 'hello');
    await put('in/sub/c.txt', 'c');
    const ctx = (input: Record<string, unknown>): ActivityContext => ({
      runId: 'run_1',
      nodeId: 'n1',
      attemptId: 'n1#0',
      activityType: GET_METADATA_ACTIVITY_TYPE,
      input,
      connectionConfig: config,
      signal: new AbortController().signal,
    });
    const once = async (input: Record<string, unknown>) => {
      const events: ActivityEvent[] = [];
      for await (const ev of azureBlobAdapter.runActivity(ctx(input), secret)) events.push(ev);
      const ev = events.at(-1)!;
      if (ev.type !== 'succeeded') throw new Error(JSON.stringify(ev));
      return ev.outputs as Record<string, unknown>;
    };
    const file = await once({ path: 'in/a.txt', fieldList: ['size', 'created', 'contentMD5'] });
    expect(file['size']).toBe(5);
    expect(typeof file['created']).toBe('string');
    expect(file['contentMD5']).toBe(createHash('md5').update('hello').digest('base64'));
    const folder = await once({ path: 'in', fieldList: ['itemType', 'childItems'] });
    expect(folder['itemType']).toBe('directory');
    expect((folder['childItems'] as { name: string }[]).map((c) => c.name)).toEqual([
      'a.txt',
      'sub',
    ]);
  });
});
