import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GET_METADATA_ACTIVITY_TYPE, GET_METADATA_FS_FIELDS } from '@autonomy-studio/shared';
import { benchS3, benchS3Config } from '../../conformance/backends.js';
import { FAKE_S3_CREDENTIALS, type FakeS3 } from '../../conformance/fake-s3.js';
import { s3Adapter } from '../s3.js';
import type { ActivityContext, ActivityEvent, ResolvedDataset } from '../types.js';

/**
 * #1404 OR13 S3c — Get metadata on an `s3` connection: an object's or a
 * folder's facts, a folder's child items, Wait until, and a delimited
 * dataset's columns. Against `fake-s3.ts`, which checks every signature.
 */

let s3: FakeS3;
let seq = 0;
const OLD = new Date('2026-01-01T00:00:00Z');
const NEW = new Date('2026-06-01T00:00:00Z');
const B_CSV = 'id,name\n1,Zoë\n';

beforeAll(async () => {
  s3 = await benchS3();
});
afterAll(async () => {
  await s3?.close();
});

/**
 * A fresh prefix with `in/a.txt` (old), `in/b.csv` (new), `in/sub/c.txt`,
 * `in/sub/deep/d.txt`, an empty folder marker `in/empty/`, and a sibling
 * `in-other/x.txt` that is never inside `in`.
 */
function seeded(): string {
  const prefix = `m${++seq}`;
  s3.put(`${prefix}/in/a.txt`, 'hello', OLD);
  s3.put(`${prefix}/in/b.csv`, B_CSV, NEW);
  s3.put(`${prefix}/in/sub/c.txt`, 'c', NEW);
  s3.put(`${prefix}/in/sub/deep/d.txt`, 'd', NEW);
  s3.put(`${prefix}/in/empty/`, '', NEW);
  s3.put(`${prefix}/in-other/x.txt`, 'x', NEW);
  return prefix;
}

async function run(
  prefix: string,
  input: Record<string, unknown>,
  over: { dataset?: ResolvedDataset; secret?: string; signal?: AbortSignal } = {},
): Promise<ActivityEvent> {
  const ctx: ActivityContext = {
    runId: 'run_1',
    nodeId: 'n1',
    attemptId: 'n1#0',
    activityType: GET_METADATA_ACTIVITY_TYPE,
    input,
    connectionConfig: benchS3Config(s3, prefix),
    signal: over.signal ?? new AbortController().signal,
    ...(over.dataset === undefined ? {} : { datasets: { source: over.dataset } }),
  };
  const events: ActivityEvent[] = [];
  for await (const ev of s3Adapter.runActivity(
    ctx,
    over.secret ?? FAKE_S3_CREDENTIALS.secretAccessKey,
  )) {
    events.push(ev);
  }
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

describe('Get metadata on s3 (#1404 OR13 S3c)', () => {
  it("reads an object's facts", async () => {
    const prefix = seeded();
    const out = await outputsOf(prefix, { path: 'in/a.txt', fieldList: fileFields });
    expect(out).toMatchObject({
      path: `s3://${s3.bucket}/${prefix}/in/a.txt`,
      exists: true,
      itemName: 'a.txt',
      itemType: 'file',
      size: 5,
      // S3 keeps no creation time.
      created: null,
      lastModified: OLD.toISOString(),
      contentMD5: createHash('md5').update('hello').digest('base64'),
      childItems: null,
      structure: null,
    });
  });

  it("reads a folder's facts and lists its child items in name order", async () => {
    const prefix = seeded();
    const out = await outputsOf(prefix, {
      path: 'in',
      fieldList: ['exists', 'itemName', 'itemType', 'size', 'lastModified', 'childItems'],
    });
    expect(out).toMatchObject({
      path: `s3://${s3.bucket}/${prefix}/in/`,
      exists: true,
      itemName: 'in',
      itemType: 'directory',
      size: null,
      lastModified: null,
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

  it('names a folder with a trailing slash too', async () => {
    const prefix = seeded();
    const out = await outputsOf(prefix, { path: 'in/sub/', fieldList: ['itemType'] });
    expect(out['itemType']).toBe('directory');
  });

  it('lists every depth in tree order with Include subfolders', async () => {
    const prefix = seeded();
    const out = await outputsOf(prefix, {
      path: 'in',
      fieldList: ['childItems'],
      recursive: true,
    });
    expect((out['childItems'] as { name: string; type: string }[]).map((c) => c.name)).toEqual([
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
    // With a window set, files only.
    expect(await names({ modifiedStart: '2026-03-01T00:00:00Z' })).toEqual(['b.csv']);
  });

  it('a folder holding only its marker exists and has no child items', async () => {
    const prefix = seeded();
    const out = await outputsOf(prefix, { path: 'in/empty', fieldList: ['exists', 'childItems'] });
    expect(out).toMatchObject({ exists: true, childItems: [] });
  });

  it('answers Exists false for a missing path, and fails without Exists', async () => {
    const prefix = seeded();
    const out = await outputsOf(prefix, { path: 'in/nope.txt', fieldList: ['exists', 'size'] });
    expect(out).toMatchObject({ exists: false, size: null });
    // `in` is a folder, but `i` is not one: a key prefix is not a folder.
    expect(await outputsOf(prefix, { path: 'i', fieldList: ['exists'] })).toMatchObject({
      exists: false,
    });
    const ev = await failureOf(prefix, { path: 'in/nope.txt', fieldList: ['size'] });
    expect(ev.kind).toBe('permanent');
    expect(ev.error).toContain("'in/nope.txt' does not exist");
  });

  it('refuses Child items on an object, before reading it', async () => {
    const prefix = seeded();
    const ev = await failureOf(prefix, { path: 'in/a.txt', fieldList: ['childItems'] });
    expect(ev).toMatchObject({
      kind: 'permanent',
      error: "Child items needs a folder, and 'in/a.txt' is a file",
    });
  });

  it('refuses a path that leaves the prefix before any request', async () => {
    const prefix = seeded();
    const before = s3.requests.length;
    const ev = await failureOf(prefix, { path: '../other/a.txt', fieldList: ['exists'] });
    expect(ev.kind).toBe('permanent');
    expect(s3.requests.length).toBe(before);
  });

  it("refuses a table's field on a path", async () => {
    const prefix = seeded();
    const ev = await failureOf(prefix, { path: 'in/a.txt', fieldList: ['rowCount'] });
    expect(ev.error).toBe('Row count read a database table, not a file system path');
  });

  it('fails as permanent with a wrong secret, without the secret in the message', async () => {
    const prefix = seeded();
    const ev = await failureOf(
      prefix,
      { path: 'in/a.txt', fieldList: ['size'] },
      { secret: 'wrong-secret' },
    );
    expect(ev.kind).toBe('permanent');
    expect(ev.error).not.toContain('wrong-secret');
  });

  describe('Wait until', () => {
    const timers = { checkEverySeconds: 5, giveUpAfterSeconds: 60 };

    it('is not ready while the object is missing, too small or empty', async () => {
      const prefix = seeded();
      s3.put(`${prefix}/in/zero.txt`, '');
      for (const input of [
        { path: 'in/later.txt', waitUntil: 'exists' },
        { path: 'in/a.txt', waitUntil: 'minimumSize', minimumSize: 6 },
        { path: 'in/zero.txt', waitUntil: 'nonEmpty' },
      ]) {
        const ev = await run(prefix, { ...input, fieldList: ['size'], ...timers });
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
      expect(
        (
          await outputsOf(prefix, {
            path: 'in/sub',
            fieldList: ['itemType'],
            waitUntil: 'nonEmpty',
            ...timers,
          })
        )['itemType'],
      ).toBe('directory');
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

    it("reads the object's facts and its columns", async () => {
      const prefix = seeded();
      const out = await outputsOf(
        prefix,
        { fieldList: ['exists', 'size', 'structure', 'columnCount'] },
        { dataset: dataset('in/b.csv') },
      );
      expect(out).toMatchObject({
        path: `s3://${s3.bucket}/${prefix}/in/b.csv`,
        exists: true,
        size: Buffer.byteLength(B_CSV),
        structure: [
          { name: 'id', type: 'string' },
          { name: 'name', type: 'string' },
        ],
        columnCount: 2,
      });
    });

    it('reads a gzip object through the dataset', async () => {
      const prefix = seeded();
      s3.put(`${prefix}/in/z.csv.gz`, gzipSync('x,y,z\n1,2,3\n'));
      const out = await outputsOf(
        prefix,
        { fieldList: ['columnCount'] },
        { dataset: dataset('in/z.csv.gz', { compression: 'gzip' }) },
      );
      expect(out['columnCount']).toBe(3);
    });

    it('answers Exists false for a missing object', async () => {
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
