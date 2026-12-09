import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ReleaseManifestSchema } from '@autonomy-studio/shared';
import {
  assembleBundle,
  buildReleaseManifest,
  packBundle,
  releaseUrl,
  renderNotes,
  sha256File,
} from '../../../../scripts/release/release.mjs';

function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'studio-release-'));
}

describe('renderNotes', () => {
  it('lists the commit subjects since the previous release', () => {
    const notes = renderNotes([
      'fix: an edge naming a missing id is refused (#786)',
      'feat: banner',
    ]);
    expect(notes).toContain('- fix: an edge naming a missing id is refused (#786)');
    expect(notes).toContain('- feat: banner');
  });

  it('says so, rather than publishing an empty section, when nothing changed', () => {
    expect(renderNotes([])).toMatch(/no changes/i);
  });

  it('ignores blank lines and de-duplicates a subject listed twice', () => {
    const notes = renderNotes(['a', '', '  ', 'a']);
    expect(notes.match(/- a/g)).toHaveLength(1);
  });
});

describe('releaseUrl', () => {
  it('names the per-architecture asset on the tag’s own release', () => {
    expect(
      releaseUrl({ repo: 'o/r', tag: 'studio-v2026.12.06', version: '2026.12.06', arch: 'arm64' }),
    ).toBe(
      'https://github.com/o/r/releases/download/studio-v2026.12.06/studio-2026.12.06-arm64.tar.gz',
    );
  });
});

describe('buildReleaseManifest', () => {
  it('produces exactly what the server and updater read', () => {
    const manifest = buildReleaseManifest({
      version: '2026.12.06',
      commit: 'bbb2222',
      arch: 'arm64',
      builtAt: '2026-12-06T00:00:00.000Z',
      sha256: 'e'.repeat(64),
      url: 'https://example.test/studio.tar.gz',
      notes: '- a',
    });
    expect(ReleaseManifestSchema.safeParse(manifest).success).toBe(true);
  });
});

describe('sha256File', () => {
  it('matches the system checksum of the same bytes', () => {
    const dir = scratch();
    const file = join(dir, 'f.bin');
    writeFileSync(file, 'hello release');
    const expected = execFileSync('shasum', ['-a', '256', file], { encoding: 'utf8' }).split(
      ' ',
    )[0];
    expect(sha256File(file)).toBe(expected);
  });
});

describe('assembleBundle + packBundle', () => {
  function fixture() {
    const root = scratch();
    const dirs = {
      deployDir: join(root, 'deploy', 'node_modules'),
      distDir: join(root, 'dist'),
      drizzleDir: join(root, 'drizzle'),
      webDir: join(root, 'web'),
      updaterDir: join(root, 'updater'),
    };
    for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
    writeFileSync(join(dirs.deployDir, 'dep.js'), '1');
    writeFileSync(join(dirs.distDir, 'index.js'), '2');
    writeFileSync(join(dirs.drizzleDir, '0000.sql'), '3');
    writeFileSync(join(dirs.webDir, 'index.html'), '4');
    writeFileSync(join(dirs.updaterDir, 'updater.mjs'), '5');
    writeFileSync(join(root, 'node'), '#!node');
    writeFileSync(join(root, 'package.json'), '{}');
    writeFileSync(join(root, 'manifest.json'), '{"version":"2026.12.06"}');
    return { root, dirs };
  }

  it('lays the bundle out as the install expects app/ to look', () => {
    const { root, dirs } = fixture();
    const out = join(root, 'bundle');
    assembleBundle({
      outDir: out,
      nodeBinary: join(root, 'node'),
      packageJson: join(root, 'package.json'),
      manifestFile: join(root, 'manifest.json'),
      ...dirs,
    });
    for (const rel of [
      'node',
      'package.json',
      'manifest.json',
      'node_modules/dep.js',
      'dist/index.js',
      'drizzle/0000.sql',
      'web/index.html',
      'updater/updater.mjs',
    ]) {
      expect(readFileSync(join(out, rel), 'utf8'), rel).not.toBe('');
    }
  });

  it('keeps the bundled node executable', () => {
    const { root, dirs } = fixture();
    const out = join(root, 'bundle');
    assembleBundle({
      outDir: out,
      nodeBinary: join(root, 'node'),
      packageJson: join(root, 'package.json'),
      manifestFile: join(root, 'manifest.json'),
      ...dirs,
    });
    execFileSync('test', ['-x', join(out, 'node')]);
  });

  it('packs a tarball that unpacks to the same layout, with no leading directory', () => {
    const { root, dirs } = fixture();
    const out = join(root, 'bundle');
    assembleBundle({
      outDir: out,
      nodeBinary: join(root, 'node'),
      packageJson: join(root, 'package.json'),
      manifestFile: join(root, 'manifest.json'),
      ...dirs,
    });
    const archive = join(root, 'studio.tar.gz');
    packBundle(out, archive);
    const listing = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' });
    expect(listing).toMatch(/^\.?\/?manifest\.json$/m);
    expect(listing).not.toMatch(/bundle\//);
  });
});
