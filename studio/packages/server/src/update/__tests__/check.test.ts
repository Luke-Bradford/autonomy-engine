import { describe, expect, it, vi } from 'vitest';
import { checkForUpdate, fetchLatest, latestManifestUrl } from '../check.js';

const current = {
  version: '2026.07.29',
  commit: 'aaa',
  builtAt: '2026-07-29T00:00:00.000Z',
  arch: 'arm64',
};
const remote = (version: string) =>
  new Response(
    JSON.stringify({ version, commit: 'bbb', builtAt: '2026-07-30T00:00:00.000Z', arch: 'arm64' }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );

describe('checkForUpdate', () => {
  it('reports an update when the published version differs', async () => {
    const res = await checkForUpdate(current, vi.fn().mockResolvedValue(remote('2026.07.30')));
    expect(res.updateAvailable).toBe(true);
    expect(res.latest?.version).toBe('2026.07.30');
  });

  it('reports none when the published version matches', async () => {
    const res = await checkForUpdate(current, vi.fn().mockResolvedValue(remote('2026.07.29')));
    expect(res.updateAvailable).toBe(false);
  });

  // Offline is NOT "up to date". Reporting no-update on a failed fetch would be
  // fail-open on the one signal this endpoint exists to give.
  it('reports latest=null, not updateAvailable=false, when the check fails', async () => {
    const res = await checkForUpdate(current, vi.fn().mockRejectedValue(new Error('offline')));
    expect(res.latest).toBeNull();
    expect(res.updateAvailable).toBe(false);
  });

  // A dev build must never claim an update is available: its placeholder version
  // differs from every published one, which would show the banner permanently.
  it('never reports an update for a dev build', async () => {
    const dev = { ...current, version: '0.0.0-dev', commit: 'dev' };
    const res = await checkForUpdate(dev, vi.fn().mockResolvedValue(remote('2026.07.30')));
    expect(res.updateAvailable).toBe(false);
  });

  // A blackholed github.com must not hold this request open for undici's 300s
  // default — this endpoint is polled by the chrome of every page. `fetchImpl`
  // here never settles on its own; the only way this test completes (with a
  // short `timeoutMs`) is if `checkForUpdate` actually threads the abort signal
  // through and treats the resulting rejection as "could not check", same as
  // any other fetch failure.
  it('lands in "could not check" (never hangs) when the request never settles', async () => {
    const hangingFetch = vi.fn(
      (_url: string, init?: { signal: AbortSignal }) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    const res = await checkForUpdate(current, hangingFetch, 10);
    expect(res.latest).toBeNull();
    expect(res.updateAvailable).toBe(false);
    expect(hangingFetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });
});

describe('latestManifestUrl', () => {
  it('names one manifest per architecture, since artifacts are architecture-specific', () => {
    expect(latestManifestUrl('arm64', {})).toMatch(/\/manifest-arm64\.json$/);
    expect(latestManifestUrl('x64', {})).toMatch(/\/manifest-x64\.json$/);
  });

  it('can be overridden for tests and forks', () => {
    expect(
      latestManifestUrl('arm64', { STUDIO_LATEST_MANIFEST_URL: 'https://x.test/m.json' }),
    ).toBe('https://x.test/m.json');
  });
});

describe('release notes and download details', () => {
  const full = {
    version: '2026.07.30',
    commit: 'bbb',
    builtAt: '2026-07-30T00:00:00.000Z',
    arch: 'arm64',
    sha256: 'd'.repeat(64),
    url: 'https://example.test/studio.tar.gz',
    notes: '- fixed a thing',
  };
  const serving = (body: unknown) =>
    vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status: 200 }));

  it('carries the published notes through to the status the banner renders', async () => {
    const res = await checkForUpdate(current, serving(full));
    expect(res.notes).toBe('- fixed a thing');
  });

  it('fetchLatest keeps the checksum and url that an apply needs', async () => {
    const latest = await fetchLatest('arm64', serving(full));
    expect(latest?.release?.sha256).toBe('d'.repeat(64));
  });

  it('a phase-1 manifest still names a version but offers nothing to download', async () => {
    const { version, commit, builtAt, arch } = full;
    const latest = await fetchLatest('arm64', serving({ version, commit, builtAt, arch }));
    expect(latest?.info.version).toBe('2026.07.30');
    expect(latest?.release).toBeNull();
  });
});
