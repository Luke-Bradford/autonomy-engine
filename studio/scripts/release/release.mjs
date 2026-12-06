/**
 * Release tooling (docs/2026-07-30-packaging-and-updates.md, "CI"): everything
 * the studio-release workflow does that is more than one shell line, kept here
 * so it is tested rather than living as untestable YAML.
 *
 *   node scripts/release/release.mjs notes <previous-tag|-> <out-file>
 *   node scripts/release/release.mjs bundle <out-tarball> --version … --commit … (see `main`)
 *
 * Plain Node, no dependencies, like `write-manifest.mjs`: the release runner has
 * the repo's install but this must not depend on a build having succeeded.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isMain } from '../updater/is-main.mjs';

/**
 * Markdown notes from commit subjects. Squashed subjects are enough to start
 * (open question 3 in the design); curated notes can replace this without
 * changing the manifest's shape, because the manifest only carries the string.
 */
export function renderNotes(subjects) {
  const seen = new Set();
  const lines = [];
  for (const raw of subjects) {
    const subject = raw.trim();
    if (subject === '' || seen.has(subject)) continue;
    seen.add(subject);
    lines.push(`- ${subject}`);
  }
  if (lines.length === 0) return 'No changes recorded since the previous release.\n';
  return `### Changes\n${lines.join('\n')}\n`;
}

/** Commit subjects since `previousTag` (or all history for the first release). */
export function subjectsSince(
  previousTag,
  git = (args) => execFileSync('git', args, { encoding: 'utf8' }),
) {
  const range = previousTag === null ? ['HEAD'] : [`${previousTag}..HEAD`];
  return git(['log', '--no-merges', '--pretty=%s', ...range, '--', 'studio']).split('\n');
}

export function releaseUrl({ repo, tag, version, arch }) {
  return `https://github.com/${repo}/releases/download/${tag}/studio-${version}-${arch}.tar.gz`;
}

export function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** What is published as `manifest-<arch>.json`: identity plus how to fetch and trust it. */
export function buildReleaseManifest({ version, commit, arch, builtAt, sha256, url, notes }) {
  return { version, commit, builtAt, arch, sha256, url, notes };
}

/**
 * Lay out `app/` as an install expects it (see the design's "Installation
 * layout"). The updater ships INSIDE the bundle at `updater/` so a first install
 * can copy it out, and its launchd rendering stays single-sourced.
 */
export function assembleBundle({
  outDir,
  nodeBinary,
  packageJson,
  manifestFile,
  deployDir,
  distDir,
  drizzleDir,
  webDir,
  updaterDir,
}) {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  cpSync(nodeBinary, join(outDir, 'node'));
  chmodSync(join(outDir, 'node'), 0o755);
  cpSync(packageJson, join(outDir, 'package.json'));
  cpSync(manifestFile, join(outDir, 'manifest.json'));
  cpSync(deployDir, join(outDir, 'node_modules'), { recursive: true, verbatimSymlinks: true });
  cpSync(distDir, join(outDir, 'dist'), { recursive: true });
  cpSync(drizzleDir, join(outDir, 'drizzle'), { recursive: true });
  cpSync(webDir, join(outDir, 'web'), { recursive: true });
  cpSync(updaterDir, join(outDir, 'updater'), { recursive: true });
}

/** Tar the bundle's CONTENTS (no leading directory): the updater extracts it into `app-next/`. */
export function packBundle(dir, outFile) {
  execFileSync('tar', ['-czf', outFile, '-C', dir, '.']);
}

function flag(argv, name) {
  const i = argv.indexOf(`--${name}`);
  const v = i === -1 ? undefined : argv[i + 1];
  if (v === undefined) throw new Error(`missing --${name}`);
  return v;
}

function main(argv) {
  const [command, ...rest] = argv;
  if (command === 'notes') {
    const [previous, outFile] = rest;
    if (previous === undefined || outFile === undefined)
      throw new Error('usage: notes <previous-tag|-> <out-file>');
    writeFileSync(outFile, renderNotes(subjectsSince(previous === '-' ? null : previous)));
    return;
  }
  if (command === 'manifest') {
    const archive = flag(rest, 'archive');
    const manifest = buildReleaseManifest({
      version: flag(rest, 'version'),
      commit: flag(rest, 'commit'),
      arch: flag(rest, 'arch'),
      builtAt: new Date().toISOString(),
      sha256: sha256File(archive),
      url: releaseUrl({
        repo: flag(rest, 'repo'),
        tag: flag(rest, 'tag'),
        version: flag(rest, 'version'),
        arch: flag(rest, 'arch'),
      }),
      notes: readFileSync(flag(rest, 'notes'), 'utf8'),
    });
    writeFileSync(flag(rest, 'out'), `${JSON.stringify(manifest, null, 2)}\n`);
    return;
  }
  if (command === 'bundle') {
    const out = flag(rest, 'out');
    const stage = flag(rest, 'stage');
    assembleBundle({
      outDir: stage,
      nodeBinary: flag(rest, 'node'),
      packageJson: flag(rest, 'package-json'),
      manifestFile: flag(rest, 'manifest'),
      deployDir: flag(rest, 'deploy'),
      distDir: flag(rest, 'dist'),
      drizzleDir: flag(rest, 'drizzle'),
      webDir: flag(rest, 'web'),
      updaterDir: flag(rest, 'updater'),
    });
    packBundle(stage, out);
    return;
  }
  throw new Error('usage: release.mjs notes|manifest|bundle …');
}

if (isMain(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
}
