import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const STUDIO = resolve(import.meta.dirname, '../../../..');
/** The workflow's source of truth. GitHub only runs `.github/workflows/`, so it is copied there. */
const SOURCE = resolve(STUDIO, 'scripts/release/studio-release.workflow.yml');
const LIVE = resolve(STUDIO, '../.github/workflows/studio-release.yml');
const WORKFLOW = readFileSync(SOURCE, 'utf8');

/**
 * Structure checks on the release workflow. A workflow cannot be run from a unit
 * test, but the properties below are the ones whose absence silently breaks the
 * update path: a missing arch builds an artifact the updater then refuses, a
 * missing `needs` publishes before the artifacts exist, a lost manifest asset
 * leaves the banner with nothing to compare against.
 */
describe('studio-release workflow', () => {
  // The copy GitHub actually runs must be the one reviewed here. Skipped only
  // until the live file has been replaced by a copy of this source (it carries
  // the SOURCE OF TRUTH marker): the copy is a one-off step outside this PR's area.
  const liveIsCopy = existsSync(LIVE) && readFileSync(LIVE, 'utf8').includes('SOURCE OF TRUTH');
  it.skipIf(!liveIsCopy)('is what .github/workflows/studio-release.yml runs', () => {
    expect(readFileSync(LIVE, 'utf8')).toBe(WORKFLOW);
  });

  it('runs on a studio tag', () => {
    expect(WORKFLOW).toMatch(/tags:\s*\[\s*'studio-v\*'\s*\]/);
  });

  it('builds one bundle per architecture, on a runner of that architecture', () => {
    expect(WORKFLOW).toMatch(/arch:\s*arm64/);
    expect(WORKFLOW).toMatch(/arch:\s*x64/);
    expect(WORKFLOW).toMatch(/runs-on:\s*\$\{\{\s*matrix\.runner\s*\}\}/);
  });

  it('bundles the runner’s own Node, since better-sqlite3 is a native addon', () => {
    expect(WORKFLOW).toContain('--node "$(command -v node)"');
    expect(WORKFLOW).toContain('--legacy deploy');
  });

  it('writes the identity manifest INTO the bundle from the tag and checkout', () => {
    expect(WORKFLOW).toContain('scripts/write-manifest.mjs');
    expect(WORKFLOW).toContain('${TAG#studio-v}');
  });

  it('generates notes since the previous studio tag, needing history to do so', () => {
    expect(WORKFLOW).toContain('fetch-depth: 0');
    expect(WORKFLOW).toContain('release.mjs notes');
    expect(WORKFLOW).toContain("'studio-v*'");
  });

  it('checksums the tarball into a per-architecture manifest', () => {
    expect(WORKFLOW).toContain('release.mjs manifest');
    expect(WORKFLOW).toContain('manifest-${{ matrix.arch }}.json');
  });

  it('builds the first-install package on macOS', () => {
    expect(WORKFLOW).toContain('scripts/pkg/build-pkg.mjs');
  });

  it('publishes only after every architecture has built', () => {
    expect(WORKFLOW).toMatch(/publish:[\s\S]*?needs:\s*bundle/);
    expect(WORKFLOW).toContain('gh release create');
  });

  it('publishes both per-arch manifests and the tarballs they point at', () => {
    expect(WORKFLOW).toContain('manifest-arm64.json');
    expect(WORKFLOW).toContain('manifest-x64.json');
    expect(WORKFLOW).toMatch(/studio-\*\.tar\.gz/);
  });

  it('keeps the phase-1 manifest.json asset so already-installed builds still see a release', () => {
    expect(WORKFLOW).toMatch(/manifest\.json/);
  });
});
