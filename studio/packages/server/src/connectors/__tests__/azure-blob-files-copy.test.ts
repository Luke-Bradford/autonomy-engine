import { mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { COPY_FILES_ACTIVITY_TYPE } from '@autonomy-studio/shared';
import {
  benchAzureBlob,
  benchAzureBlobConfig,
  benchS3,
  benchS3Config,
} from '../../conformance/backends.js';
import {
  FAKE_AZURE_BLOB_KEY,
  FAKE_AZURE_BLOB_SAS,
  type FakeAzureBlob,
} from '../../conformance/fake-azure-blob.js';
import { FAKE_S3_CREDENTIALS, type FakeS3 } from '../../conformance/fake-s3.js';
import { azureBlobAdapter } from '../azure-blob.js';
import {
  azureBlobBytes,
  azureBlobListObjects,
  azureBlobUpload,
  type AzureBlobTarget,
} from '../azure-blob-client.js';
import { fsAdapter } from '../fs.js';
import { s3Adapter } from '../s3.js';
import { cleanupTempRoots, tempRoot } from './temp-roots.js';
import type { ActivityContext, ActivityEvent } from '../types.js';

/**
 * #1404 OR13 S4e — Copy · Files as-is with an `azure_blob` connection at
 * either end: fs → azure_blob, azure_blob → fs, azure_blob → azure_blob, and
 * across to and from s3. Against `fake-azure-blob.ts` and `fake-s3.ts` (which
 * check every request's signature) and real temp folders. The last block
 * copies against a REAL Azurite when the `STUDIO_TEST_AZURE_BLOB_*` variables
 * name one.
 */

let blob: FakeAzureBlob;
let s3: FakeS3;
let seq = 0;

beforeAll(async () => {
  blob = await benchAzureBlob();
  s3 = await benchS3();
});
afterAll(() => cleanupTempRoots());
afterEach(() => vi.restoreAllMocks());

type Side =
  | { kind: 'fs'; root: string; writable?: boolean }
  | { kind: 'azure_blob'; prefix: string; writable?: boolean; sas?: boolean }
  | { kind: 's3'; prefix: string; writable?: boolean };

const fsSide = (root: string, writable = true): Side => ({ kind: 'fs', root, writable });
const azSide = (prefix: string, writable = true, sas = false): Side => ({
  kind: 'azure_blob',
  prefix,
  writable,
  sas,
});
const s3Side = (prefix: string): Side => ({ kind: 's3', prefix, writable: true });

function configOf(side: Side): Record<string, unknown> {
  if (side.kind === 'fs') return { roots: [side.root], writable: side.writable ?? true };
  if (side.kind === 's3') return { ...benchS3Config(s3, side.prefix), writable: true };
  return {
    ...benchAzureBlobConfig(blob, side.prefix),
    writable: side.writable ?? true,
    ...(side.sas === true ? { auth: 'sas' } : {}),
  };
}

const secretOf = (side: Side): string | null =>
  side.kind === 'fs'
    ? null
    : side.kind === 's3'
      ? FAKE_S3_CREDENTIALS.secretAccessKey
      : side.sas === true
        ? FAKE_AZURE_BLOB_SAS
        : FAKE_AZURE_BLOB_KEY;

/** A fresh prefix seeded with `in/a.csv`, `in/b.txt`, `in/sub/c.csv`. */
function seeded(): string {
  const prefix = `afc${++seq}`;
  blob.put(`${prefix}/in/a.csv`, 'a,1\n');
  blob.put(`${prefix}/in/b.txt`, 'bee');
  blob.put(`${prefix}/in/sub/c.csv`, 'c,3\n');
  // A sibling whose name starts with the folder's: never inside it.
  blob.put(`${prefix}/in-other/x.csv`, 'x');
  return prefix;
}

/** A fresh fs root seeded as {@link seeded} is. */
function fsSeeded(): string {
  const root = tempRoot('azure-files-copy-');
  mkdirSync(join(root, 'in', 'sub'), { recursive: true });
  writeFileSync(join(root, 'in', 'a.csv'), 'a,1\n');
  writeFileSync(join(root, 'in', 'b.txt'), 'bee');
  writeFileSync(join(root, 'in', 'sub', 'c.csv'), 'c,3\n');
  return root;
}

const under = (prefix: string) => blob.names(`${prefix}/`).map((n) => n.slice(prefix.length + 1));
const label = (prefix: string, name: string) =>
  `azure://${blob.account}/${blob.container}/${prefix}/${name}`;

const ADAPTERS = { fs: fsAdapter, s3: s3Adapter, azure_blob: azureBlobAdapter } as const;

async function run(
  source: Side,
  sink: Side,
  input: Record<string, unknown>,
  over: { sinkSecret?: string | null; sourceSecret?: string } = {},
): Promise<ActivityEvent[]> {
  const ctx: ActivityContext = {
    runId: `run_${++seq}`,
    nodeId: 'n1',
    attemptId: 'n1#0',
    activityType: COPY_FILES_ACTIVITY_TYPE,
    input,
    connectionConfig: configOf(source),
    sink: { kind: sink.kind, connectionConfig: configOf(sink) },
    signal: new AbortController().signal,
  };
  const sinkSecret = over.sinkSecret === undefined ? secretOf(sink) : over.sinkSecret;
  const events: ActivityEvent[] = [];
  for await (const ev of ADAPTERS[source.kind].runActivity(
    ctx,
    over.sourceSecret ?? secretOf(source),
    undefined,
    sinkSecret,
  )) {
    events.push(ev);
  }
  return events;
}

async function outputsOf(source: Side, sink: Side, input: Record<string, unknown>) {
  const ev = (await run(source, sink, input)).at(-1)!;
  if (ev.type !== 'succeeded') throw new Error(`expected success, got ${JSON.stringify(ev)}`);
  return ev.outputs as Record<string, unknown>;
}

async function failureOf(
  source: Side,
  sink: Side,
  input: Record<string, unknown>,
  over: { sinkSecret?: string | null; sourceSecret?: string } = {},
) {
  const events = await run(source, sink, input, over);
  const ev = events.at(-1)!;
  if (ev.type !== 'failed') throw new Error(`expected failure, got ${JSON.stringify(ev)}`);
  return Object.assign(ev, { all: JSON.stringify(events) });
}

/** Make the GET of `name` answer `status` once, as if the blob changed after the listing. */
function failGetOf(name: string, status: number, code: string): void {
  const real = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
    if (init?.method === 'GET' && new URL(String(url)).pathname.endsWith(`/${name}`)) {
      blob.failNext(status, code);
    }
    return real(url, init);
  });
}

describe('fs → azure_blob', () => {
  it('copies a folder with its subfolders into the sink folder, byte for byte', async () => {
    const root = fsSeeded();
    const prefix = `out${++seq}`;
    const out = await outputsOf(fsSide(root), azSide(prefix), {
      pathType: 'folder',
      sourcePath: 'in',
      sinkFolder: 'landing',
    });
    expect(under(prefix)).toEqual(['landing/a.csv', 'landing/b.txt', 'landing/sub/c.csv']);
    expect(blob.get(`${prefix}/landing/sub/c.csv`)!.toString()).toBe('c,3\n');
    expect(out).toMatchObject({
      filesRead: 3,
      filesWritten: 3,
      filesSkipped: 0,
      filesDeleted: 0,
      bytesRead: 11,
      bytesWritten: 11,
      source: join(root, 'in'),
      dest: label(prefix, 'landing'),
      usedParallelCopies: 1,
      logPath: null,
    });
  });

  it('copies one file under a new name, and deletes the source once copied', async () => {
    const root = fsSeeded();
    const prefix = `out${++seq}`;
    const out = await outputsOf(fsSide(root), azSide(prefix), {
      pathType: 'file',
      sourcePath: 'in/b.txt',
      sinkFileName: 'renamed.txt',
      afterCopy: 'delete',
    });
    expect(under(prefix)).toEqual(['renamed.txt']);
    expect(existsSync(join(root, 'in', 'b.txt'))).toBe(false);
    expect(out).toMatchObject({
      filesWritten: 1,
      filesDeleted: 1,
      dest: label(prefix, 'renamed.txt'),
    });
  });

  it('If file exists: Fail refuses before writing, Skip keeps the blob there', async () => {
    const root = fsSeeded();
    const prefix = `out${++seq}`;
    blob.put(`${prefix}/b.txt`, 'mine');
    const input = { pathType: 'folder', sourcePath: 'in', recursive: false };
    expect(
      (await failureOf(fsSide(root), azSide(prefix), { ...input, ifExists: 'fail' })).error,
    ).toContain('already exists and If file exists is Fail');
    expect(under(prefix)).toEqual(['b.txt']);
    const out = await outputsOf(fsSide(root), azSide(prefix), { ...input, ifExists: 'skip' });
    expect(out).toMatchObject({ filesWritten: 1, filesSkipped: 1 });
    expect(blob.get(`${prefix}/b.txt`)!.toString()).toBe('mine');
  });

  it('refuses a sink without Allow writes, or without its secret, before anything is read', async () => {
    const root = fsSeeded();
    const prefix = `out${++seq}`;
    const input = { pathType: 'folder', sourcePath: 'in' };
    expect((await failureOf(fsSide(root), azSide(prefix, false), input)).error).toContain(
      'the sink connection does not allow writes',
    );
    expect(
      (await failureOf(fsSide(root), azSide(prefix), input, { sinkSecret: null })).error,
    ).toContain('no secret');
    expect(under(prefix)).toEqual([]);
  });

  it('refuses a sink folder that leaves the prefix', async () => {
    const root = fsSeeded();
    const prefix = `out${++seq}`;
    const ev = await failureOf(fsSide(root), azSide(prefix), {
      pathType: 'folder',
      sourcePath: 'in',
      sinkFolder: '../escape',
    });
    expect(ev.kind).toBe('permanent');
    expect(ev.error).toContain('..');
    expect(blob.names('escape/')).toEqual([]);
  });
});

describe('azure_blob → fs', () => {
  it('copies a folder with its subfolders, and leaves an ADLS Gen2 directory entry out', async () => {
    const prefix = seeded();
    blob.putDirectory(`${prefix}/in/empty`);
    const root = tempRoot('azure-files-copy-sink-');
    const out = await outputsOf(azSide(prefix), fsSide(root), {
      pathType: 'folder',
      sourcePath: 'in',
      sinkFolder: 'got',
    });
    expect(readdirSync(join(root, 'got'), { recursive: true }).map(String).sort()).toEqual([
      'a.csv',
      'b.txt',
      'sub',
      join('sub', 'c.csv'),
    ]);
    expect(readFileSync(join(root, 'got', 'b.txt'), 'utf8')).toBe('bee');
    expect(out).toMatchObject({
      filesRead: 3,
      filesWritten: 3,
      bytesRead: 11,
      source: label(prefix, 'in'),
      dest: join(root, 'got'),
    });
  });

  it('reads with a SAS token', async () => {
    const prefix = seeded();
    const root = tempRoot('azure-files-copy-sink-');
    await outputsOf(azSide(prefix, true, true), fsSide(root), {
      pathType: 'file',
      sourcePath: 'in/a.csv',
    });
    expect(readFileSync(join(root, 'a.csv'), 'utf8')).toBe('a,1\n');
  });

  it('selects by the wildcard and the modified window', async () => {
    const prefix = `afc${++seq}`;
    blob.put(`${prefix}/in/old.csv`, 'o', new Date('2026-01-01T00:00:00Z'));
    blob.put(`${prefix}/in/new.csv`, 'n', new Date('2026-06-01T00:00:00Z'));
    blob.put(`${prefix}/in/new.txt`, 't', new Date('2026-06-01T00:00:00Z'));
    const root = tempRoot('azure-files-copy-sink-');
    const out = await outputsOf(azSide(prefix), fsSide(root), {
      pathType: 'folder',
      sourcePath: 'in',
      wildcard: '*.csv',
      modifiedStart: '2026-03-01T00:00:00Z',
    });
    expect(readdirSync(root)).toEqual(['new.csv']);
    expect(out['filesRead']).toBe(1);
  });

  it('refuses a missing source blob, an ADLS directory named as a file, and a path that leaves the prefix', async () => {
    const prefix = seeded();
    blob.putDirectory(`${prefix}/in/dir`);
    const root = tempRoot('azure-files-copy-sink-');
    for (const sourcePath of ['in/no.csv', 'in/dir']) {
      expect(
        (await failureOf(azSide(prefix), fsSide(root), { pathType: 'file', sourcePath })).error,
      ).toContain('does not exist');
    }
    expect(
      (await failureOf(azSide(prefix), fsSide(root), { pathType: 'folder', sourcePath: '../x' }))
        .error,
    ).toContain('..');
    expect(readdirSync(root)).toEqual([]);
  });

  it('skips a blob removed after the listing, and one it may not read, when told to', async () => {
    const prefix = seeded();
    const root = tempRoot('azure-files-copy-sink-');
    failGetOf(`${prefix}/in/b.txt`, 404, 'BlobNotFound');
    const events = await run(azSide(prefix), fsSide(root), {
      pathType: 'folder',
      sourcePath: 'in',
      logLevel: 'warning',
    });
    expect(events.at(-1)).toMatchObject({
      type: 'succeeded',
      outputs: { filesWritten: 2, filesSkipped: 1 },
    });
    expect(existsSync(join(root, 'b.txt'))).toBe(false);
    expect(JSON.stringify(events)).toContain('FileSkip');

    vi.restoreAllMocks();
    const root2 = tempRoot('azure-files-copy-sink-');
    failGetOf(`${prefix}/in/a.csv`, 403, 'AuthorizationPermissionMismatch');
    const out = await outputsOf(azSide(prefix), fsSide(root2), {
      pathType: 'folder',
      sourcePath: 'in',
      skipForbiddenFiles: true,
    });
    expect(out).toMatchObject({ filesWritten: 2, filesSkipped: 1 });
    expect(existsSync(join(root2, 'a.csv'))).toBe(false);
  });

  it('keeps an Azure fault transient, so the node retries it', async () => {
    const prefix = seeded();
    const root = tempRoot('azure-files-copy-sink-');
    failGetOf(`${prefix}/in/b.txt`, 503, 'ServerBusy');
    const ev = await failureOf(azSide(prefix), fsSide(root), {
      pathType: 'file',
      sourcePath: 'in/b.txt',
    });
    expect(ev.kind).toBe('transient');
    expect(readdirSync(root)).toEqual([]);
  });

  it('Delete source needs writes allowed on the source', async () => {
    const prefix = seeded();
    const root = tempRoot('azure-files-copy-sink-');
    const ev = await failureOf(azSide(prefix, false), fsSide(root), {
      pathType: 'folder',
      sourcePath: 'in',
      afterCopy: 'delete',
    });
    expect(ev.error).toContain('the source connection does not allow writes');
    expect(readdirSync(root)).toEqual([]);
  });

  it('keeps a source blob written again while it was copied', async () => {
    const prefix = seeded();
    const root = tempRoot('azure-files-copy-sink-');
    const real = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const response = await real(url, init);
      if (init?.method === 'GET' && String(url).includes(`/${prefix}/in/b.txt`)) {
        blob.put(`${prefix}/in/b.txt`, 'written again');
      }
      return response;
    });
    const ev = await failureOf(azSide(prefix), fsSide(root), {
      pathType: 'file',
      sourcePath: 'in/b.txt',
      afterCopy: 'delete',
    });
    expect(ev.error).toContain('changed while it was copied');
    expect(blob.get(`${prefix}/in/b.txt`)!.toString()).toBe('written again');
  });

  it('fails as permanent on a wrong key, without the key in the error', async () => {
    const prefix = seeded();
    const root = tempRoot('azure-files-copy-sink-');
    const wrong = Buffer.from('wrong-secret-value').toString('base64');
    const ev = await failureOf(
      azSide(prefix),
      fsSide(root),
      { pathType: 'folder', sourcePath: 'in' },
      { sourceSecret: wrong },
    );
    expect(ev.kind).toBe('permanent');
    expect(ev.all).not.toContain(wrong);
  });
});

describe('azure_blob → azure_blob', () => {
  it('copies between prefixes and deletes each source once copied', async () => {
    const from = seeded();
    const to = `out${++seq}`;
    const out = await outputsOf(azSide(from), azSide(to), {
      pathType: 'folder',
      sourcePath: 'in',
      afterCopy: 'delete',
      parallelCopies: 3,
    });
    expect(under(to)).toEqual(['a.csv', 'b.txt', 'sub/c.csv']);
    expect(under(from)).toEqual(['in-other/x.csv']);
    expect(out).toMatchObject({ filesWritten: 3, filesDeleted: 3, usedParallelCopies: 3 });
  });

  it('refuses a copy whose target is its own source', async () => {
    const prefix = seeded();
    const ev = await failureOf(azSide(prefix), azSide(prefix), {
      pathType: 'folder',
      sourcePath: 'in',
      sinkFolder: 'in',
    });
    expect(ev.error).toContain('cannot write over its own source');
    expect(blob.get(`${prefix}/in/a.csv`)!.toString()).toBe('a,1\n');
  });
});

describe('across azure_blob and s3', () => {
  it('copies azure_blob → s3 and s3 → azure_blob', async () => {
    const from = seeded();
    const mid = `out${++seq}`;
    await outputsOf(azSide(from), s3Side(mid), { pathType: 'folder', sourcePath: 'in' });
    expect(s3.keys(`${mid}/`)).toEqual([`${mid}/a.csv`, `${mid}/b.txt`, `${mid}/sub/c.csv`]);

    const to = `out${++seq}`;
    const out = await outputsOf(s3Side(mid), azSide(to), { pathType: 'folder', sourcePath: 'sub' });
    expect(under(to)).toEqual(['c.csv']);
    expect(blob.get(`${to}/c.csv`)!.toString()).toBe('c,3\n');
    expect(out).toMatchObject({
      source: `s3://${s3.bucket}/${mid}/sub`,
      dest: label(to, '').replace(/\/$/, ''),
    });
  });
});

describe('what is not built yet on an object store is refused, with nothing written', () => {
  const cases: [string, Record<string, unknown>, string][] = [
    ['a file list', { pathType: 'list', sourcePath: 'in', fileListPath: 'l.txt' }, 'File list'],
    [
      'a merge',
      { pathType: 'folder', sourcePath: 'in', copyBehavior: 'merge', sinkFileName: 'm' },
      'Merge',
    ],
    [
      'Load Incremental',
      { pathType: 'folder', sourcePath: 'in', load: 'incremental' },
      'Load Incremental',
    ],
  ];
  it.each(cases)('%s', async (_name, input, word) => {
    const root = fsSeeded();
    const prefix = `out${++seq}`;
    const ev = await failureOf(fsSide(root), azSide(prefix), input);
    expect(ev.kind).toBe('permanent');
    expect(ev.error).toContain(word);
    expect(ev.error).toContain('azure_blob');
    expect(under(prefix)).toEqual([]);
  });
});

const LIVE_ENDPOINT = process.env['STUDIO_TEST_AZURE_BLOB_ENDPOINT'];

describe.skipIf(LIVE_ENDPOINT === undefined)('Files as-is against a live Azurite', () => {
  const secret = process.env['STUDIO_TEST_AZURE_BLOB_KEY'] ?? '';
  const config = {
    account: process.env['STUDIO_TEST_AZURE_BLOB_ACCOUNT'] ?? 'devstoreaccount1',
    container: process.env['STUDIO_TEST_AZURE_BLOB_CONTAINER'] ?? 'studio-test',
    prefix: `studio-files-copy-${process.pid}-${Date.now()}`,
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

  it('copies fs → Azurite → fs, and deletes the blobs it copied', async () => {
    const root = fsSeeded();
    const ctx = (sourceKind: 'fs' | 'azure_blob', input: Record<string, unknown>, out: string) =>
      ({
        runId: `run_live_${++seq}`,
        nodeId: 'n1',
        attemptId: 'n1#0',
        activityType: COPY_FILES_ACTIVITY_TYPE,
        input,
        connectionConfig: sourceKind === 'fs' ? { roots: [root], writable: true } : config,
        sink: {
          kind: sourceKind === 'fs' ? 'azure_blob' : 'fs',
          connectionConfig: sourceKind === 'fs' ? config : { roots: [out], writable: true },
        },
        signal: new AbortController().signal,
      }) satisfies ActivityContext;
    const drain = async (events: AsyncIterable<ActivityEvent>) => {
      const all: ActivityEvent[] = [];
      for await (const ev of events) all.push(ev);
      return all.at(-1)!;
    };

    expect(
      await drain(
        fsAdapter.runActivity(
          ctx('fs', { pathType: 'folder', sourcePath: 'in', sinkFolder: 'up' }, root),
          null,
          undefined,
          secret,
        ),
      ),
    ).toMatchObject({ type: 'succeeded', outputs: { filesWritten: 3 } });
    const names = (
      await azureBlobListObjects(live(), `${config.prefix}/up/`, {
        recursive: true,
        maxEntries: 100,
        signal: undefined,
      })
    ).map((o) => o.key.slice(config.prefix.length + 1));
    expect(names).toEqual(['up/a.csv', 'up/b.txt', 'up/sub/c.csv']);

    const down = tempRoot('azure-files-copy-live-');
    expect(
      await drain(
        azureBlobAdapter.runActivity(
          ctx('azure_blob', { pathType: 'folder', sourcePath: 'up', afterCopy: 'delete' }, down),
          secret,
        ),
      ),
    ).toMatchObject({ type: 'succeeded', outputs: { filesWritten: 3, filesDeleted: 3 } });
    expect(readFileSync(join(down, 'sub', 'c.csv'), 'utf8')).toBe('c,3\n');
    expect(
      await azureBlobListObjects(live(), `${config.prefix}/up/`, {
        recursive: true,
        maxEntries: 100,
        signal: undefined,
      }),
    ).toEqual([]);
  });

  it('fails as permanent with a wrong key, and the key is not in the error', async () => {
    const wrong = Buffer.from('not-the-azurite-key').toString('base64');
    async function* body(): AsyncGenerator<Buffer> {
      yield Buffer.from('x');
    }
    await azureBlobUpload(live(), `${config.prefix}/k.txt`, body(), {
      ifNoneMatch: false,
      signal: undefined,
    });
    const chunks: Buffer[] = [];
    for await (const c of azureBlobBytes(live(), `${config.prefix}/k.txt`, undefined))
      chunks.push(c);
    expect(Buffer.concat(chunks).toString()).toBe('x');
    const events: ActivityEvent[] = [];
    for await (const ev of azureBlobAdapter.runActivity(
      {
        runId: 'run_live_bad',
        nodeId: 'n1',
        attemptId: 'n1#0',
        activityType: COPY_FILES_ACTIVITY_TYPE,
        input: { pathType: 'file', sourcePath: 'k.txt' },
        connectionConfig: config,
        sink: {
          kind: 'fs',
          connectionConfig: { roots: [tempRoot('azure-live-')], writable: true },
        },
        signal: new AbortController().signal,
      },
      wrong,
    )) {
      events.push(ev);
    }
    expect(events.at(-1)).toMatchObject({ type: 'failed', kind: 'permanent' });
    expect(JSON.stringify(events)).not.toContain(wrong);
  });
});
