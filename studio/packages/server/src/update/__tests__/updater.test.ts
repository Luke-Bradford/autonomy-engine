import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { UpdateRequestSchema, UpdateResultSchema } from '@autonomy-studio/shared';
import { layoutFor } from '../layout.js';
import { runUpdateRequest, type UpdaterDeps } from '../../../../../scripts/updater/updater.mjs';

const PAYLOAD = Buffer.from('pretend this is a tarball');
const SHA = createHash('sha256').update(PAYLOAD).digest('hex');

function setup() {
  const home = mkdtempSync(join(tmpdir(), 'studio-updater-'));
  const layout = layoutFor(home);
  mkdirSync(layout.app, { recursive: true });
  mkdirSync(layout.state, { recursive: true });
  writeFileSync(join(layout.app, 'marker'), 'old');
  writeFileSync(join(layout.app, 'manifest.json'), JSON.stringify({ version: '2026.12.01' }));
  writeFileSync(join(layout.state, 'app.sqlite'), 'precious data');
  return layout;
}

function applyRequest(over: Record<string, unknown> = {}) {
  return UpdateRequestSchema.parse({
    id: 'upd_1',
    action: 'apply',
    requestedBy: 'local',
    requestedAt: '2026-12-06T10:00:00.000Z',
    from: '2026.12.01',
    to: {
      version: '2026.12.06',
      commit: 'bbb2222',
      builtAt: '2026-12-06T00:00:00.000Z',
      arch: 'arm64',
      sha256: SHA,
      url: 'https://example.test/studio.tar.gz',
      notes: '',
      ...over,
    },
  });
}

function rollbackRequest() {
  return UpdateRequestSchema.parse({
    id: 'upd_2',
    action: 'rollback',
    requestedBy: 'local',
    requestedAt: '2026-12-06T11:00:00.000Z',
    from: '2026.12.06',
    to: null,
  });
}

interface Calls {
  downloads: string[];
  restarts: number;
}

/** Healthy answers in order; once exhausted the last answer repeats. */
function depsFor(
  layout: ReturnType<typeof layoutFor>,
  opts: {
    bytes?: Buffer;
    health?: boolean[];
    bundleVersion?: string;
  } = {},
): { deps: UpdaterDeps; calls: Calls } {
  const calls: Calls = { downloads: [], restarts: 0 };
  const health = opts.health ?? [true];
  let probe = 0;
  const deps: UpdaterDeps = {
    arch: 'arm64',
    healthAttempts: 3,
    healthIntervalMs: 0,
    now: () => new Date('2026-12-06T10:01:00.000Z'),
    log: () => undefined,
    sleep: () => Promise.resolve(),
    download: (url, dest) => {
      calls.downloads.push(url);
      writeFileSync(dest, opts.bytes ?? PAYLOAD);
      return Promise.resolve();
    },
    extract: (_archive, destDir) => {
      mkdirSync(destDir, { recursive: true });
      writeFileSync(join(destDir, 'marker'), 'new');
      writeFileSync(join(destDir, 'node'), 'bin');
      writeFileSync(
        join(destDir, 'manifest.json'),
        JSON.stringify({ version: opts.bundleVersion ?? '2026.12.06' }),
      );
      return Promise.resolve();
    },
    restart: () => {
      calls.restarts += 1;
      return Promise.resolve();
    },
    healthy: () => {
      const answer = health[Math.min(probe, health.length - 1)] ?? false;
      probe += 1;
      return Promise.resolve(answer);
    },
  };
  void layout;
  return { deps, calls };
}

const readResult = (layout: ReturnType<typeof layoutFor>) =>
  UpdateResultSchema.parse(JSON.parse(readFileSync(layout.resultPath, 'utf8')));

let layout: ReturnType<typeof layoutFor>;
beforeEach(() => {
  layout = setup();
});

describe('runUpdateRequest — apply', () => {
  it('swaps app/, keeps the old one as app-previous/, restarts, and records success', async () => {
    writeFileSync(layout.requestPath, JSON.stringify(applyRequest()));
    const { deps, calls } = depsFor(layout);
    await runUpdateRequest(layout, deps);

    expect(readFileSync(join(layout.app, 'marker'), 'utf8')).toBe('new');
    expect(readFileSync(join(layout.appPrevious, 'marker'), 'utf8')).toBe('old');
    expect(calls.restarts).toBe(1);
    const result = readResult(layout);
    expect(result).toMatchObject({
      id: 'upd_1',
      outcome: 'succeeded',
      from: '2026.12.01',
      to: '2026.12.06',
      rolledBack: false,
    });
  });

  it('never touches state/', async () => {
    writeFileSync(layout.requestPath, JSON.stringify(applyRequest()));
    await runUpdateRequest(layout, depsFor(layout).deps);
    expect(readFileSync(join(layout.state, 'app.sqlite'), 'utf8')).toBe('precious data');
  });

  it('refuses a checksum mismatch before touching app/ or restarting', async () => {
    writeFileSync(layout.requestPath, JSON.stringify(applyRequest()));
    const { deps, calls } = depsFor(layout, { bytes: Buffer.from('tampered') });
    await runUpdateRequest(layout, deps);

    expect(readFileSync(join(layout.app, 'marker'), 'utf8')).toBe('old');
    expect(existsSync(layout.appPrevious)).toBe(false);
    expect(calls.restarts).toBe(0);
    const result = readResult(layout);
    expect(result.outcome).toBe('failed');
    expect(result.message).toMatch(/checksum/i);
    expect(result.rolledBack).toBe(false);
  });

  it('refuses an artifact for another architecture before downloading anything', async () => {
    writeFileSync(layout.requestPath, JSON.stringify(applyRequest({ arch: 'x64' })));
    const { deps, calls } = depsFor(layout);
    await runUpdateRequest(layout, deps);
    expect(calls.downloads).toEqual([]);
    expect(readResult(layout).message).toMatch(/x64/);
  });

  it('refuses a bundle whose own manifest names a different version than was requested', async () => {
    writeFileSync(layout.requestPath, JSON.stringify(applyRequest()));
    const { deps, calls } = depsFor(layout, { bundleVersion: '2026.11.11' });
    await runUpdateRequest(layout, deps);
    expect(readFileSync(join(layout.app, 'marker'), 'utf8')).toBe('old');
    expect(calls.restarts).toBe(0);
    expect(readResult(layout).outcome).toBe('failed');
  });

  it('restores the previous build when the new one never answers /health, and says how to roll back', async () => {
    writeFileSync(layout.requestPath, JSON.stringify(applyRequest()));
    // new build: never healthy (3 probes); after the restore: healthy.
    const { deps, calls } = depsFor(layout, { health: [false, false, false, true] });
    await runUpdateRequest(layout, deps);

    expect(readFileSync(join(layout.app, 'marker'), 'utf8')).toBe('old');
    expect(calls.restarts).toBe(2);
    const result = readResult(layout);
    expect(result).toMatchObject({ outcome: 'failed', rolledBack: true });
    expect(result.message).toMatch(/\/health/);
    expect(result.message).toMatch(/restored/i);
  });

  it('says plainly when even the restored build will not start', async () => {
    writeFileSync(layout.requestPath, JSON.stringify(applyRequest()));
    const { deps } = depsFor(layout, { health: [false] });
    await runUpdateRequest(layout, deps);
    const result = readResult(layout);
    expect(result.outcome).toBe('failed');
    expect(result.rolledBack).toBe(true);
    expect(result.message).toMatch(/did not start either/i);
  });

  it('does nothing for a request it has already answered', async () => {
    writeFileSync(layout.requestPath, JSON.stringify(applyRequest()));
    const first = depsFor(layout);
    await runUpdateRequest(layout, first.deps);
    const second = depsFor(layout);
    await runUpdateRequest(layout, second.deps);
    expect(second.calls.downloads).toEqual([]);
    expect(second.calls.restarts).toBe(0);
  });

  it('does nothing when there is no request', async () => {
    const { deps, calls } = depsFor(layout);
    await runUpdateRequest(layout, deps);
    expect(calls.restarts).toBe(0);
    expect(existsSync(layout.resultPath)).toBe(false);
  });

  it('records a failure, rather than throwing, for a request it cannot read', async () => {
    writeFileSync(layout.requestPath, '{"id":"upd_9","action":"apply"}');
    const { deps, calls } = depsFor(layout);
    await runUpdateRequest(layout, deps);
    expect(calls.restarts).toBe(0);
    expect(readResult(layout)).toMatchObject({ id: 'upd_9', outcome: 'failed' });
  });
});

describe('runUpdateRequest — rollback', () => {
  async function updatedInstall() {
    writeFileSync(layout.requestPath, JSON.stringify(applyRequest()));
    await runUpdateRequest(layout, depsFor(layout).deps);
    writeFileSync(layout.requestPath, JSON.stringify(rollbackRequest()));
  }

  it('returns to the previous build without downloading anything', async () => {
    await updatedInstall();
    const { deps, calls } = depsFor(layout);
    await runUpdateRequest(layout, deps);

    expect(readFileSync(join(layout.app, 'marker'), 'utf8')).toBe('old');
    expect(readFileSync(join(layout.appPrevious, 'marker'), 'utf8')).toBe('new');
    expect(calls.downloads).toEqual([]);
    expect(calls.restarts).toBe(1);
    expect(readResult(layout)).toMatchObject({
      id: 'upd_2',
      action: 'rollback',
      outcome: 'succeeded',
    });
  });

  it('fails cleanly when there is no previous generation', async () => {
    writeFileSync(layout.requestPath, JSON.stringify(rollbackRequest()));
    const { deps, calls } = depsFor(layout);
    await runUpdateRequest(layout, deps);
    expect(calls.restarts).toBe(0);
    expect(readResult(layout).outcome).toBe('failed');
  });

  it('puts things back when the rolled-back build will not answer', async () => {
    await updatedInstall();
    const { deps } = depsFor(layout, { health: [false, false, false, true] });
    await runUpdateRequest(layout, deps);
    expect(readFileSync(join(layout.app, 'marker'), 'utf8')).toBe('new');
    expect(readResult(layout)).toMatchObject({ outcome: 'failed', rolledBack: true });
  });
});
