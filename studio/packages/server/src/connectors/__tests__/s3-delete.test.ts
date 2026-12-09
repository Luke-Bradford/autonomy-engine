import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DELETE_ACTIVITY_TYPE, getActivity } from '@autonomy-studio/shared';
import { benchS3, benchS3Config } from '../../conformance/backends.js';
import { FAKE_S3_CREDENTIALS, type FakeS3 } from '../../conformance/fake-s3.js';
import { createHarness, onlyOutputs, type Harness } from '../../conformance/harness.js';
import { s3Adapter } from '../s3.js';
import { s3ListObjects, s3TargetFrom } from '../s3-client.js';
import type { ActivityContext, ActivityEvent } from '../types.js';

/**
 * #1404 OR13 S3b — Delete on an `s3` connection: one object, or the objects in
 * a folder that match the wildcard and the modified window, with Include
 * subfolders. Against `fake-s3.ts`, which checks every request's signature.
 */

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

/** A fresh prefix with `in/a.txt`, `in/b.csv`, `in/sub/c.txt` and `in/sub/deep/d.txt`. */
function seeded(): string {
  const prefix = `d${++seq}`;
  s3.put(`${prefix}/in/a.txt`, 'a');
  s3.put(`${prefix}/in/b.csv`, 'b');
  s3.put(`${prefix}/in/sub/c.txt`, 'c');
  s3.put(`${prefix}/in/sub/deep/d.txt`, 'd');
  // A sibling whose name starts with the folder's: never inside it.
  s3.put(`${prefix}/in-other/a.txt`, 'x');
  return prefix;
}

const left = (prefix: string) => s3.keys(`${prefix}/`).map((k) => k.slice(prefix.length + 1));

/** Run Delete on the adapter directly, as the executor would. */
async function run(
  prefix: string,
  input: Record<string, unknown>,
  over: { writable?: boolean; signal?: AbortSignal } = {},
): Promise<ActivityEvent[]> {
  const ctx: ActivityContext = {
    runId: 'run_1',
    nodeId: 'n1',
    attemptId: 'n1#0',
    activityType: DELETE_ACTIVITY_TYPE,
    input,
    connectionConfig: { ...benchS3Config(s3, prefix), writable: over.writable ?? true },
    signal: over.signal ?? new AbortController().signal,
  };
  const events: ActivityEvent[] = [];
  for await (const ev of s3Adapter.runActivity(ctx, FAKE_S3_CREDENTIALS.secretAccessKey)) {
    events.push(ev);
  }
  return events;
}

async function outputsOf(prefix: string, input: Record<string, unknown>) {
  const events = await run(prefix, input);
  const ev = events.at(-1)!;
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

describe('#1404 OR13 S3b — Delete on S3', () => {
  it('deletes one object through a pipeline, and the outputs meet the catalog contract', async () => {
    const prefix = seeded();
    const connectionId = await h.createConnection({
      kind: 's3',
      config: { ...benchS3Config(s3, prefix), writable: true },
      secret: FAKE_S3_CREDENTIALS.secretAccessKey,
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
      path: `s3://${s3.bucket}/${prefix}/in/a.txt`,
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

  it('deletes the objects directly in a folder that the wildcard matches', async () => {
    const prefix = seeded();
    const outputs = await outputsOf(prefix, { pathType: 'folder', path: 'in', wildcard: '*.txt' });
    expect(outputs).toMatchObject({ path: `s3://${s3.bucket}/${prefix}/in/`, filesDeleted: 1 });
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

  it('deletes only the objects last modified in the window', async () => {
    const prefix = `d${++seq}`;
    s3.put(`${prefix}/in/old.txt`, 'o', new Date('2026-01-01T00:00:00Z'));
    s3.put(`${prefix}/in/new.txt`, 'n', new Date('2026-06-01T00:00:00Z'));
    const outputs = await outputsOf(prefix, {
      pathType: 'folder',
      path: 'in',
      modifiedStart: '2026-03-01T00:00:00Z',
    });
    expect(outputs).toMatchObject({ filesDeleted: 1 });
    expect(left(prefix)).toEqual(['in/old.txt']);
  });

  it('keeps one object modified outside the window', async () => {
    const prefix = `d${++seq}`;
    s3.put(`${prefix}/old.txt`, 'o', new Date('2026-01-01T00:00:00Z'));
    const outputs = await outputsOf(prefix, {
      pathType: 'file',
      path: 'old.txt',
      modifiedStart: '2026-03-01T00:00:00Z',
    });
    expect(outputs).toMatchObject({ filesDeleted: 0 });
    expect(left(prefix)).toEqual(['old.txt']);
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
    expect(failure.error).toContain('nothing to delete');
    expect(left(prefix)).toHaveLength(5);
  });

  it('writes Info lines for each object deleted to the run log', async () => {
    const prefix = seeded();
    const events = await run(prefix, { pathType: 'file', path: 'in/a.txt', logLevel: 'info' });
    expect(JSON.stringify(events)).toContain('FileDelete');
    expect(events.at(-1)).toMatchObject({ type: 'succeeded' });
  });

  it('refuses a connection that does not allow writes, before any request', async () => {
    const prefix = seeded();
    const before = s3.requests.length;
    const failure = await failureOf(
      prefix,
      { pathType: 'file', path: 'in/a.txt' },
      { writable: false },
    );
    expect(failure.error).toContain('does not allow writes');
    expect(s3.requests.length).toBe(before);
  });

  it('refuses a path that climbs out of the prefix, before any request', async () => {
    const prefix = seeded();
    const before = s3.requests.length;
    const failure = await failureOf(prefix, { pathType: 'folder', path: '../other' });
    expect(failure.error).toContain('must not contain . or .. segments');
    expect(s3.requests.length).toBe(before);
  });

  it('refuses Delete empty folders and a log folder, which S3 has no use for, before any request', async () => {
    const prefix = seeded();
    const before = s3.requests.length;
    const folders = await failureOf(prefix, {
      pathType: 'folder',
      path: 'in',
      recursive: true,
      deleteEmptyFolders: true,
    });
    expect(folders.error).toContain('S3 has no folders to remove');
    const log = await failureOf(prefix, {
      pathType: 'folder',
      path: 'in',
      logLevel: 'info',
      logTo: 'folder',
      logFolder: 'logs',
    });
    expect(log.error).toContain('the run log');
    expect(s3.requests.length).toBe(before);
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

describe('#1404 OR13 S3b — s3ListObjects', () => {
  it('lists every object below a folder across pages, with its size and modified time', async () => {
    const prefix = seeded();
    const target = s3TargetFrom(
      { ...(benchS3Config(s3, prefix) as Parameters<typeof s3TargetFrom>[0]) },
      FAKE_S3_CREDENTIALS.secretAccessKey,
    );
    const listed = await s3ListObjects(target, `${prefix}/in/`, {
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
    const target = s3TargetFrom(
      { ...(benchS3Config(s3, prefix) as Parameters<typeof s3TargetFrom>[0]) },
      FAKE_S3_CREDENTIALS.secretAccessKey,
    );
    await expect(
      s3ListObjects(target, `${prefix}/in/`, { recursive: true, maxEntries: 3, signal: undefined }),
    ).rejects.toThrow('more than the 3-entry list limit');
  });
});
