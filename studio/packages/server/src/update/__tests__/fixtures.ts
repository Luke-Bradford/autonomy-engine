import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BuildInfo, ReleaseManifest } from '@autonomy-studio/shared';
import { resolveInstallLayout, type InstallLayout } from '../layout.js';

export const RUNNING: BuildInfo = {
  version: '2026.12.01',
  commit: 'aaa1111',
  builtAt: '2026-12-01T00:00:00.000Z',
  arch: 'arm64',
};

export const LATEST: ReleaseManifest = {
  version: '2026.12.06',
  commit: 'bbb2222',
  builtAt: '2026-12-06T00:00:00.000Z',
  arch: 'arm64',
  sha256: 'c'.repeat(64),
  url: 'https://example.test/studio-2026.12.06-arm64.tar.gz',
  notes: '- fixed a thing',
};

/** A fresh install home with `app/` and `state/` laid out. */
export function makeInstall(): InstallLayout {
  const home = mkdtempSync(join(tmpdir(), 'studio-install-'));
  const layout = resolveInstallLayout({ STUDIO_HOME: home });
  if (layout === null) throw new Error('layout');
  mkdirSync(layout.app, { recursive: true });
  mkdirSync(layout.state, { recursive: true });
  writeFileSync(join(layout.app, 'manifest.json'), JSON.stringify(RUNNING));
  return layout;
}

/** A fetch that serves `manifest` for any URL, as the release feed would. */
export function feedServing(manifest: unknown): typeof fetch {
  return (() =>
    Promise.resolve(
      new Response(JSON.stringify(manifest), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )) as typeof fetch;
}
