import { describe, expect, it } from 'vitest';
import { createBlobCache, readWorkspaceFilesAtRef } from '../workspace-read.js';
import { GitOperationError, GitUnavailableError } from '../provider.js';

/**
 * #3 G4 — the git reader glue. The provider's real ls-tree/show behaviour is
 * covered in `provider.test.ts` against real git; here a stub isolates the
 * reader's own logic: it filters to `.json`, reads each surviving path at the
 * given ref, and (#664) tolerates a per-blob read failure by routing that path
 * to `unreadable` instead of rejecting the whole read.
 */

/** #3 G6b — a deterministic stand-in for a path's git blob sha. */
const stubBlobSha = (path: string) => `blob-${path}`;

/** `ls-tree` now yields `{ path, blobSha }` per entry (#3 G6b). */
const stubTreeEntries = (tree: Record<string, string>) =>
  Object.keys(tree).map((path) => ({ path, blobSha: stubBlobSha(path) }));

function stubProvider(tree: Record<string, string>) {
  return {
    lsTreeManaged: async () => stubTreeEntries(tree),
    showBlob: async (_dir: string, _ref: string, path: string) => tree[path]!,
  };
}

/** A provider whose `showBlob` throws `err` for `failPath` and returns the tree
 * contents otherwise — models one over-cap / failing blob among readable ones. */
function stubProviderFailing(tree: Record<string, string>, failPath: string, err: Error) {
  return {
    lsTreeManaged: async () => stubTreeEntries(tree),
    showBlob: async (_dir: string, _ref: string, path: string) => {
      if (path === failPath) throw err;
      return tree[path]!;
    },
  };
}

describe('readWorkspaceFilesAtRef', () => {
  it('reads every .json blob and IGNORES non-json files in a managed dir', async () => {
    const provider = stubProvider({
      'pipelines/a.json': '{"a":1}',
      'connections/b.json': '{"b":2}',
      'pipelines/keep.gitkeep': '',
      'pipelines/README': 'notes',
    });

    const result = await readWorkspaceFilesAtRef(provider, '/checkout', 'deadbeef', [
      'pipelines',
      'connections',
    ]);

    expect(result).toEqual({
      files: [
        { path: 'pipelines/a.json', contents: '{"a":1}', blobSha: stubBlobSha('pipelines/a.json') },
        {
          path: 'connections/b.json',
          contents: '{"b":2}',
          blobSha: stubBlobSha('connections/b.json'),
        },
      ],
      unreadable: [],
    });
  });

  it('returns no files when the tree has no managed files', async () => {
    const result = await readWorkspaceFilesAtRef(stubProvider({}), '/checkout', 'deadbeef', [
      'pipelines',
    ]);
    expect(result).toEqual({ files: [], unreadable: [] });
  });

  it('#664 — routes a per-blob GitOperationError (e.g. over the output cap) to `unreadable`, keeps the rest', async () => {
    const provider = stubProviderFailing(
      { 'pipelines/ok.json': '{"a":1}', 'pipelines/huge.json': '(never returned)' },
      'pipelines/huge.json',
      new GitOperationError('show', 'output exceeded the cap'),
    );

    const result = await readWorkspaceFilesAtRef(provider, '/checkout', 'deadbeef', ['pipelines']);

    expect(result).toEqual({
      files: [
        {
          path: 'pipelines/ok.json',
          contents: '{"a":1}',
          blobSha: stubBlobSha('pipelines/ok.json'),
        },
      ],
      unreadable: ['pipelines/huge.json'],
    });
  });

  it('#664 — RETHROWS a systemic GitUnavailableError (never folds it into `unreadable`)', async () => {
    const provider = stubProviderFailing(
      { 'pipelines/ok.json': '{"a":1}' },
      'pipelines/ok.json',
      new GitUnavailableError('git'),
    );

    await expect(
      readWorkspaceFilesAtRef(provider, '/checkout', 'deadbeef', ['pipelines']),
    ).rejects.toThrow(GitUnavailableError);
  });
  describe('blob cache (#1689)', () => {
    /** A stub that counts its `showBlob` calls per path. */
    function countingProvider(tree: Record<string, string>) {
      const shown: string[] = [];
      return {
        shown,
        lsTreeManaged: async () => stubTreeEntries(tree),
        showBlob: async (_dir: string, _ref: string, path: string) => {
          shown.push(path);
          return tree[path]!;
        },
      };
    }
    const read = (
      p: ReturnType<typeof countingProvider>,
      cache: ReturnType<typeof createBlobCache>,
    ) => readWorkspaceFilesAtRef(p, '/checkout', 'deadbeef', ['pipelines'], cache);

    it('a second read of the same blobs spawns no show, and returns identical files', async () => {
      const provider = countingProvider({
        'pipelines/a.json': '{"a":1}',
        'pipelines/b.json': '{}',
      });
      const cache = createBlobCache(10);
      const first = await read(provider, cache);
      const second = await read(provider, cache);
      expect(provider.shown).toEqual(['pipelines/a.json', 'pipelines/b.json']);
      expect(second).toEqual(first);
    });

    it('reads a blob whose sha changed, and only that one', async () => {
      const tree: Record<string, string> = { 'pipelines/a.json': '1', 'pipelines/b.json': '2' };
      const shas: Record<string, string> = {};
      const shown: string[] = [];
      const provider = {
        lsTreeManaged: async () =>
          Object.keys(tree).map((path) => ({ path, blobSha: shas[path] ?? stubBlobSha(path) })),
        showBlob: async (_d: string, _r: string, path: string) => {
          shown.push(path);
          return tree[path]!;
        },
      };
      const cache = createBlobCache(10);
      await readWorkspaceFilesAtRef(provider, '/c', 'x', ['pipelines'], cache);
      tree['pipelines/a.json'] = '1b';
      shas['pipelines/a.json'] = 'new-sha';
      const again = await readWorkspaceFilesAtRef(provider, '/c', 'x', ['pipelines'], cache);
      expect(shown).toEqual(['pipelines/a.json', 'pipelines/b.json', 'pipelines/a.json']);
      expect(again.files.find((f) => f.path === 'pipelines/a.json')?.contents).toBe('1b');
    });

    it('does not cache an unreadable blob: it is retried on the next read', async () => {
      let fail = true;
      const provider = {
        lsTreeManaged: async () => stubTreeEntries({ 'pipelines/a.json': '' }),
        showBlob: async () => {
          if (fail) throw new GitOperationError('show', 'boom');
          return 'ok';
        },
      };
      const cache = createBlobCache(10);
      const first = await readWorkspaceFilesAtRef(provider, '/c', 'x', ['pipelines'], cache);
      expect(first.unreadable).toEqual(['pipelines/a.json']);
      fail = false;
      const second = await readWorkspaceFilesAtRef(provider, '/c', 'x', ['pipelines'], cache);
      expect(second.files.map((f) => f.contents)).toEqual(['ok']);
    });

    it('is bounded: the oldest entry is evicted past the cap', async () => {
      const provider = countingProvider({
        'pipelines/a.json': '1',
        'pipelines/b.json': '2',
        'pipelines/c.json': '3',
      });
      const cache = createBlobCache(2);
      await read(provider, cache);
      expect(cache.size()).toBe(2);
      provider.shown.length = 0;
      await read(provider, cache);
      // a was evicted by c; reading it again evicts b, so b is shown too.
      expect(provider.shown.length).toBeGreaterThan(0);
      expect(cache.size()).toBe(2);
    });
  });
});
