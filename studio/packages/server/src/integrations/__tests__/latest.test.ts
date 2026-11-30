import { describe, expect, it } from 'vitest';
import { LATEST_CACHE_MS, createLatestSource } from '../latest.js';

const body = {
  versions: {
    'host_tools/git': { version: '2.47.0', changelogUrl: 'https://example.test/git' },
  },
};

function stubFetch(responses: Array<unknown | Error>) {
  const calls: string[] = [];
  const fetchImpl = async (url: string) => {
    calls.push(url);
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return new Response(JSON.stringify(next), { status: 200 });
  };
  return { fetchImpl, calls };
}

describe('#1418 the latest-version source', () => {
  it('is off, and fetches nothing, with no URL configured (airgapped)', async () => {
    const { fetchImpl, calls } = stubFetch([body]);
    const source = createLatestSource({ url: null, fetchImpl, now: () => 0 });
    expect(source.configured).toBe(false);
    await expect(source.read()).resolves.toEqual({ versions: new Map(), checkedAt: null });
    expect(calls).toEqual([]);
  });

  it('reads the versions and caches them for a day', async () => {
    let now = 1_000;
    const { fetchImpl, calls } = stubFetch([body, body]);
    const source = createLatestSource({ url: 'https://v.test/l.json', fetchImpl, now: () => now });
    const first = await source.read();
    expect(first.checkedAt).toBe(1_000);
    expect(first.versions.get('host_tools/git')).toEqual({
      version: '2.47.0',
      changelogUrl: 'https://example.test/git',
    });
    now += LATEST_CACHE_MS - 1;
    await source.read();
    expect(calls).toHaveLength(1);
    now += 1;
    await source.read();
    expect(calls).toHaveLength(2);
  });

  it('keeps the last good versions when a later check fails or is malformed', async () => {
    let now = 0;
    const { fetchImpl } = stubFetch([body, new Error('offline'), { versions: 'nope' }]);
    const source = createLatestSource({ url: 'https://v.test/l.json', fetchImpl, now: () => now });
    await source.read();
    now += LATEST_CACHE_MS;
    const stale = await source.read();
    expect(stale.checkedAt).toBe(0);
    expect(stale.versions.get('host_tools/git')?.version).toBe('2.47.0');
  });

  it('reads nothing, never throws, when the first check fails', async () => {
    const { fetchImpl } = stubFetch([new Error('offline')]);
    const source = createLatestSource({ url: 'https://v.test/l.json', fetchImpl, now: () => 0 });
    await expect(source.read()).resolves.toEqual({ versions: new Map(), checkedAt: null });
  });
});
