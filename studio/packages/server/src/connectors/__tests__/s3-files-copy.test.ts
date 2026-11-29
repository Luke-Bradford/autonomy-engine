import { mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { COPY_FILES_ACTIVITY_TYPE } from '@autonomy-studio/shared';
import { benchS3, benchS3Config } from '../../conformance/backends.js';
import { FAKE_S3_CREDENTIALS, type FakeS3 } from '../../conformance/fake-s3.js';
import { fsAdapter } from '../fs.js';
import { s3Adapter } from '../s3.js';
import { cleanupTempRoots, tempRoot } from './temp-roots.js';
import type { ActivityContext, ActivityEvent } from '../types.js';

/**
 * #1404 OR13 S3d — Copy · Files as-is across stores: fs → s3, s3 → fs and
 * s3 → s3, against `fake-s3.ts` (which checks every request's signature) and
 * real temp folders.
 */

const SECRET = FAKE_S3_CREDENTIALS.secretAccessKey;
let s3: FakeS3;
let seq = 0;

beforeAll(async () => {
  s3 = await benchS3();
});
afterAll(() => cleanupTempRoots());
afterEach(() => vi.restoreAllMocks());

type Side =
  | { kind: 'fs'; root: string; writable?: boolean }
  | { kind: 's3'; prefix: string; writable?: boolean };

const fsSide = (root: string, writable = true): Side => ({ kind: 'fs', root, writable });
const s3Side = (prefix: string, writable = true): Side => ({ kind: 's3', prefix, writable });

function configOf(side: Side): Record<string, unknown> {
  return side.kind === 'fs'
    ? { roots: [side.root], writable: side.writable ?? true }
    : { ...benchS3Config(s3, side.prefix), writable: side.writable ?? true };
}

/** A fresh prefix seeded with `in/a.csv`, `in/b.txt`, `in/sub/c.csv`. */
function s3Seeded(): string {
  const prefix = `fc${++seq}`;
  s3.put(`${prefix}/in/a.csv`, 'a,1\n');
  s3.put(`${prefix}/in/b.txt`, 'bee');
  s3.put(`${prefix}/in/sub/c.csv`, 'c,3\n');
  // A sibling whose name starts with the folder's: never inside it.
  s3.put(`${prefix}/in-other/x.csv`, 'x');
  return prefix;
}

/** A fresh fs root seeded as {@link s3Seeded} is. */
function fsSeeded(): string {
  const root = tempRoot('s3-files-copy-');
  mkdirSync(join(root, 'in', 'sub'), { recursive: true });
  writeFileSync(join(root, 'in', 'a.csv'), 'a,1\n');
  writeFileSync(join(root, 'in', 'b.txt'), 'bee');
  writeFileSync(join(root, 'in', 'sub', 'c.csv'), 'c,3\n');
  return root;
}

const under = (prefix: string) => s3.keys(`${prefix}/`).map((k) => k.slice(prefix.length + 1));

async function run(
  source: Side,
  sink: Side,
  input: Record<string, unknown>,
  over: { sinkSecret?: string | null } = {},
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
  const sinkSecret = over.sinkSecret === undefined ? SECRET : over.sinkSecret;
  const adapter = source.kind === 'fs' ? fsAdapter : s3Adapter;
  const events: ActivityEvent[] = [];
  for await (const ev of adapter.runActivity(
    ctx,
    source.kind === 's3' ? SECRET : null,
    undefined,
    sink.kind === 's3' ? sinkSecret : null,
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
  over: { sinkSecret?: string | null } = {},
) {
  const ev = (await run(source, sink, input, over)).at(-1)!;
  if (ev.type !== 'failed') throw new Error(`expected failure, got ${JSON.stringify(ev)}`);
  return ev;
}

describe('fs → s3', () => {
  it('copies a folder with its subfolders into the sink prefix, byte for byte', async () => {
    const root = fsSeeded();
    const prefix = `out${++seq}`;
    const out = await outputsOf(fsSide(root), s3Side(prefix), {
      pathType: 'folder',
      sourcePath: 'in',
      sinkFolder: 'landing',
    });
    expect(under(prefix)).toEqual(['landing/a.csv', 'landing/b.txt', 'landing/sub/c.csv']);
    expect(s3.get(`${prefix}/landing/sub/c.csv`)!.toString()).toBe('c,3\n');
    expect(out).toMatchObject({
      filesRead: 3,
      filesWritten: 3,
      filesSkipped: 0,
      filesDeleted: 0,
      bytesRead: 11,
      bytesWritten: 11,
      source: join(root, 'in'),
      dest: `s3://${s3.bucket}/${prefix}/landing`,
      usedParallelCopies: 1,
      logPath: null,
    });
  });

  it('copies one file under a new name, with no sink folder', async () => {
    const root = fsSeeded();
    const prefix = `out${++seq}`;
    const out = await outputsOf(fsSide(root), s3Side(prefix), {
      pathType: 'file',
      sourcePath: 'in/b.txt',
      sinkFileName: 'renamed/b2.txt',
    });
    expect(under(prefix)).toEqual(['renamed/b2.txt']);
    expect(out['dest']).toBe(`s3://${s3.bucket}/${prefix}/renamed/b2.txt`);
  });

  it('applies the wildcard, Include subfolders off and Delete source', async () => {
    const root = fsSeeded();
    const prefix = `out${++seq}`;
    const out = await outputsOf(fsSide(root), s3Side(prefix), {
      pathType: 'folder',
      sourcePath: 'in',
      wildcard: '*.csv',
      recursive: false,
      afterCopy: 'delete',
    });
    expect(under(prefix)).toEqual(['a.csv']);
    expect(out).toMatchObject({ filesWritten: 1, filesDeleted: 1 });
    expect(existsSync(join(root, 'in', 'a.csv'))).toBe(false);
    expect(existsSync(join(root, 'in', 'b.txt'))).toBe(true);
  });

  it('flattens, and refuses two files landing on one key before writing any', async () => {
    const root = fsSeeded();
    writeFileSync(join(root, 'in', 'sub', 'a.csv'), 'other');
    const prefix = `out${++seq}`;
    const ev = await failureOf(fsSide(root), s3Side(prefix), {
      pathType: 'folder',
      sourcePath: 'in',
      copyBehavior: 'flatten',
    });
    expect(ev.error).toContain("would both be written to 'a.csv'");
    expect(under(prefix)).toEqual([]);
  });

  it('refuses a sink without Allow writes, or without its secret, before anything is read', async () => {
    const root = fsSeeded();
    const prefix = `out${++seq}`;
    const input = { pathType: 'folder', sourcePath: 'in' };
    expect((await failureOf(fsSide(root), s3Side(prefix, false), input)).error).toContain(
      'the sink connection does not allow writes',
    );
    expect(
      (await failureOf(fsSide(root), s3Side(prefix), input, { sinkSecret: null })).error,
    ).toContain('no secret');
    expect(under(prefix)).toEqual([]);
  });

  it('refuses a sink folder that leaves the prefix', async () => {
    const root = fsSeeded();
    const prefix = `out${++seq}`;
    const ev = await failureOf(fsSide(root), s3Side(prefix), {
      pathType: 'folder',
      sourcePath: 'in',
      sinkFolder: '../escape',
    });
    expect(ev.kind).toBe('permanent');
    expect(ev.error).toContain('..');
    expect(s3.keys('escape/')).toEqual([]);
  });
});

describe('s3 → fs', () => {
  it('copies a folder with its subfolders into the sink folder', async () => {
    const prefix = s3Seeded();
    const root = tempRoot('s3-files-copy-sink-');
    const out = await outputsOf(s3Side(prefix), fsSide(root), {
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
      source: `s3://${s3.bucket}/${prefix}/in`,
      dest: join(root, 'got'),
    });
  });

  it('selects by the modified window', async () => {
    const prefix = `fc${++seq}`;
    s3.put(`${prefix}/in/old.csv`, 'o', new Date('2026-01-01T00:00:00Z'));
    s3.put(`${prefix}/in/new.csv`, 'n', new Date('2026-06-01T00:00:00Z'));
    const root = tempRoot('s3-files-copy-sink-');
    const out = await outputsOf(s3Side(prefix), fsSide(root), {
      pathType: 'folder',
      sourcePath: 'in',
      modifiedStart: '2026-03-01T00:00:00Z',
    });
    expect(readdirSync(root)).toEqual(['new.csv']);
    expect(out['filesRead']).toBe(1);
  });

  it('If file exists: Fail refuses before writing, Skip keeps the target and the source', async () => {
    const prefix = s3Seeded();
    const root = tempRoot('s3-files-copy-sink-');
    writeFileSync(join(root, 'b.txt'), 'mine');
    const input = { pathType: 'folder', sourcePath: 'in', recursive: false };

    const fail = await failureOf(s3Side(prefix), fsSide(root), { ...input, ifExists: 'fail' });
    expect(fail.error).toContain('already exists and If file exists is Fail');
    expect(readdirSync(root)).toEqual(['b.txt']);

    const out = await outputsOf(s3Side(prefix), fsSide(root), {
      ...input,
      ifExists: 'skip',
      afterCopy: 'delete',
    });
    expect(out).toMatchObject({ filesWritten: 1, filesSkipped: 1, filesDeleted: 1 });
    expect(readFileSync(join(root, 'b.txt'), 'utf8')).toBe('mine');
    // The copied source went; the skipped one stays.
    expect(under(prefix)).toEqual(['in-other/x.csv', 'in/b.txt', 'in/sub/c.csv']);
  });

  it('Overwrite replaces a file already there', async () => {
    const prefix = s3Seeded();
    const root = tempRoot('s3-files-copy-sink-');
    writeFileSync(join(root, 'b.txt'), 'mine');
    await outputsOf(s3Side(prefix), fsSide(root), { pathType: 'file', sourcePath: 'in/b.txt' });
    expect(readFileSync(join(root, 'b.txt'), 'utf8')).toBe('bee');
  });

  it('refuses a missing source file, and a source path that leaves the prefix', async () => {
    const prefix = s3Seeded();
    const root = tempRoot('s3-files-copy-sink-');
    expect(
      (await failureOf(s3Side(prefix), fsSide(root), { pathType: 'file', sourcePath: 'in/no.csv' }))
        .error,
    ).toContain('does not exist');
    expect(
      (await failureOf(s3Side(prefix), fsSide(root), { pathType: 'folder', sourcePath: '../x' }))
        .error,
    ).toContain('..');
  });

  it('Delete source needs writes allowed on the source', async () => {
    const prefix = s3Seeded();
    const root = tempRoot('s3-files-copy-sink-');
    const ev = await failureOf(s3Side(prefix, false), fsSide(root), {
      pathType: 'folder',
      sourcePath: 'in',
      afterCopy: 'delete',
    });
    expect(ev.error).toContain('the source connection does not allow writes');
    expect(readdirSync(root)).toEqual([]);
  });

  it('skips an object removed after the listing, and fails one file that is missing', async () => {
    const prefix = s3Seeded();
    const root = tempRoot('s3-files-copy-sink-');
    // The GET of `in/b.txt` answers 404, as if someone removed it after the listing.
    const real = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
      if (init?.method === 'GET' && String(url).endsWith(`/${prefix}/in/b.txt`)) {
        s3.failNext(404, 'NoSuchKey');
      }
      return real(url, init);
    });
    const events = await run(s3Side(prefix), fsSide(root), {
      pathType: 'folder',
      sourcePath: 'in',
      logLevel: 'warning',
    });
    const last = events.at(-1)!;
    expect(last.type).toBe('succeeded');
    expect((last as { outputs: Record<string, unknown> }).outputs).toMatchObject({
      filesWritten: 2,
      filesSkipped: 1,
    });
    expect(existsSync(join(root, 'b.txt'))).toBe(false);
    expect(JSON.stringify(events)).toContain('FileSkip');
  });

  it('keeps an S3 fault transient, so the node retries it', async () => {
    const prefix = s3Seeded();
    const root = tempRoot('s3-files-copy-sink-');
    const real = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
      if (init?.method === 'GET' && String(url).endsWith(`/${prefix}/in/b.txt`)) {
        s3.failNext(503, 'SlowDown');
      }
      return real(url, init);
    });
    const ev = await failureOf(s3Side(prefix), fsSide(root), {
      pathType: 'file',
      sourcePath: 'in/b.txt',
    });
    expect(ev.kind).toBe('transient');
    expect(readdirSync(root)).toEqual([]);
  });

  it('fails as permanent on a wrong secret, without the secret in the error', async () => {
    const prefix = s3Seeded();
    const root = tempRoot('s3-files-copy-sink-');
    const ctx: ActivityContext = {
      runId: 'run_bad',
      nodeId: 'n1',
      attemptId: 'n1#0',
      activityType: COPY_FILES_ACTIVITY_TYPE,
      input: { pathType: 'folder', sourcePath: 'in' },
      connectionConfig: configOf(s3Side(prefix)),
      sink: { kind: 'fs', connectionConfig: configOf(fsSide(root)) },
      signal: new AbortController().signal,
    };
    const events: ActivityEvent[] = [];
    for await (const ev of s3Adapter.runActivity(ctx, 'wrong-secret-value')) events.push(ev);
    const last = events.at(-1)!;
    expect(last).toMatchObject({ type: 'failed', kind: 'permanent' });
    expect(JSON.stringify(events)).not.toContain('wrong-secret-value');
  });
});

describe('s3 → s3', () => {
  it('copies between prefixes and deletes each source once copied', async () => {
    const from = s3Seeded();
    const to = `out${++seq}`;
    const out = await outputsOf(s3Side(from), s3Side(to), {
      pathType: 'folder',
      sourcePath: 'in',
      afterCopy: 'delete',
    });
    expect(under(to)).toEqual(['a.csv', 'b.txt', 'sub/c.csv']);
    expect(under(from)).toEqual(['in-other/x.csv']);
    expect(out).toMatchObject({ filesWritten: 3, filesDeleted: 3 });
  });

  it('refuses a copy whose target is its own source', async () => {
    const prefix = s3Seeded();
    const ev = await failureOf(s3Side(prefix), s3Side(prefix), {
      pathType: 'folder',
      sourcePath: 'in',
      sinkFolder: 'in',
    });
    expect(ev.error).toContain('cannot write over its own source');
    expect(s3.get(`${prefix}/in/a.csv`)!.toString()).toBe('a,1\n');
  });

  it('copies in parallel', async () => {
    const from = s3Seeded();
    const to = `out${++seq}`;
    const out = await outputsOf(s3Side(from), s3Side(to), {
      pathType: 'folder',
      sourcePath: 'in',
      parallelCopies: 3,
    });
    expect(under(to)).toEqual(['a.csv', 'b.txt', 'sub/c.csv']);
    expect(out['usedParallelCopies']).toBe(3);
  });
});

describe('what is not built yet on s3 is refused, with nothing written', () => {
  const cases: [string, Record<string, unknown>, string][] = [
    ['a file list', { pathType: 'list', sourcePath: 'in', fileListPath: 'l.txt' }, 'File list'],
    [
      'inline content',
      { pathType: 'inline', content: 'x', sinkFileName: 'x.txt' },
      'Inline content',
    ],
    [
      'Move source to',
      { pathType: 'folder', sourcePath: 'in', afterCopy: 'move', moveTo: 'm' },
      'Move source to',
    ],
    [
      'a merge',
      { pathType: 'folder', sourcePath: 'in', copyBehavior: 'merge', sinkFileName: 'm.txt' },
      'Merge',
    ],
    [
      'Load Incremental',
      { pathType: 'folder', sourcePath: 'in', load: 'incremental' },
      'Load Incremental',
    ],
    [
      'Verify copied files',
      { pathType: 'folder', sourcePath: 'in', validateDataConsistency: true },
      'Verify copied files',
    ],
    [
      'a log folder',
      {
        pathType: 'folder',
        sourcePath: 'in',
        logLevel: 'info',
        logTo: 'folder',
        logFolder: 'logs',
      },
      'log',
    ],
  ];
  it.each(cases)('%s', async (_name, input, word) => {
    const root = fsSeeded();
    const prefix = `out${++seq}`;
    const ev = await failureOf(fsSide(root), s3Side(prefix), input);
    expect(ev.kind).toBe('permanent');
    expect(ev.error).toContain(word);
    expect(ev.error).toContain('s3');
    expect(under(prefix)).toEqual([]);
  });
});
