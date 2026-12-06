/**
 * Build the first-install `.pkg` (macOS only; CI runs it on a macOS runner).
 *
 * User-domain: the distribution enables ONLY the current user's home directory,
 * so Installer never asks for an admin password and never writes outside `~`.
 * The functions return argv/XML rather than running anything so the shape that
 * matters (where it installs, who it may install for) is tested on any machine.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isMain } from '../updater/is-main.mjs';

export const PKG_IDENTIFIER = 'com.autonomy.studio.installer';
/** Relative to the user's home: the bundle lands where the update path expects `app/`. */
export const INSTALL_LOCATION = 'Library/Application Support/autonomy-studio/app';

export function pkgbuildArgs({ root, scripts, version, component }) {
  return [
    '--root',
    root,
    '--scripts',
    scripts,
    '--identifier',
    PKG_IDENTIFIER,
    '--version',
    version,
    '--install-location',
    INSTALL_LOCATION,
    component,
  ];
}

export function distributionXml({ version, component }) {
  return `<?xml version="1.0" encoding="utf-8"?>
<installer-gui-script minSpecVersion="1">
  <title>Autonomy Studio ${version}</title>
  <options customize="never" require-scripts="true" hostArchitectures="arm64,x86_64"/>
  <domains enable_anywhere="false" enable_currentUserHome="true" enable_localSystem="false"/>
  <choices-outline><line choice="default"/></choices-outline>
  <choice id="default" title="Autonomy Studio"><pkg-ref id="${PKG_IDENTIFIER}"/></choice>
  <pkg-ref id="${PKG_IDENTIFIER}" version="${version}">${component}</pkg-ref>
</installer-gui-script>
`;
}

export function productbuildArgs({ distribution, component, output }) {
  return ['--distribution', distribution, '--package-path', dirname(component), output];
}

function flag(argv, name) {
  const i = argv.indexOf(`--${name}`);
  const v = i === -1 ? undefined : argv[i + 1];
  if (v === undefined) throw new Error(`missing --${name}`);
  return v;
}

if (isMain(import.meta.url)) {
  const argv = process.argv.slice(2);
  const opts = {
    root: flag(argv, 'root'),
    scripts: flag(argv, 'scripts'),
    version: flag(argv, 'version'),
    component: flag(argv, 'component'),
    output: flag(argv, 'output'),
    distribution: flag(argv, 'distribution'),
  };
  mkdirSync(dirname(opts.component), { recursive: true });
  execFileSync('pkgbuild', pkgbuildArgs(opts), { stdio: 'inherit' });
  writeFileSync(
    opts.distribution,
    distributionXml({ version: opts.version, component: opts.component.split('/').pop() }),
  );
  execFileSync('productbuild', productbuildArgs(opts), { stdio: 'inherit' });
}
