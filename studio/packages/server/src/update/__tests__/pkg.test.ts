import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  symlinkSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { layoutFor } from '../layout.js';
import { installAgents } from '../../../../../scripts/updater/install-agents.mjs';
import { SEED_REQUEST } from '../../../../../scripts/updater/launchd.mjs';
import {
  distributionXml,
  pkgbuildArgs,
  productbuildArgs,
} from '../../../../../scripts/pkg/build-pkg.mjs';

const SCRIPTS = resolve(import.meta.dirname, '../../../../../scripts');
const NODE = process.execPath;

/** A fake $HOME with the install root where the .pkg's payload would have put it. */
function fakeHome(withApp: boolean) {
  const home = mkdtempSync(join(tmpdir(), 'studio-pkg-'));
  const root = join(home, 'Library', 'Application Support', 'autonomy-studio');
  if (withApp) {
    const app = join(root, 'app');
    mkdirSync(join(app, 'updater'), { recursive: true });
    // The real bundle ships the whole directory (`assembleBundle` copies it).
    cpSync(join(SCRIPTS, 'updater'), join(app, 'updater'), { recursive: true });
    // The bundled "node" is the test runner's own, behind a wrapper so it is a plain executable.
    writeFileSync(join(app, 'node'), `#!/bin/sh\nexec "${NODE}" "$@"\n`);
    chmodSync(join(app, 'node'), 0o755);
  }
  return { home, root };
}

/** Shims for the macOS tools the scripts call, recording every invocation. */
function shims(opts: { healthy?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'studio-shims-'));
  const log = join(dir, 'calls.log');
  for (const tool of ['launchctl', 'open']) {
    writeFileSync(join(dir, tool), `#!/bin/sh\necho "${tool} $*" >> "${log}"\nexit 0\n`);
    chmodSync(join(dir, tool), 0o755);
  }
  writeFileSync(
    join(dir, 'curl'),
    `#!/bin/sh\necho "curl $*" >> "${log}"\nexit ${opts.healthy === false ? 22 : 0}\n`,
  );
  chmodSync(join(dir, 'curl'), 0o755);
  writeFileSync(join(dir, 'sleep'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(dir, 'sleep'), 0o755);
  return { dir, log };
}

function runScript(name: string, home: string, shimDir: string) {
  return spawnSync('bash', [join(SCRIPTS, 'pkg', name)], {
    env: { HOME: home, PATH: `${shimDir}:/usr/bin:/bin`, STUDIO_PORT: '8788' },
    encoding: 'utf8',
  });
}

describe('installAgents', () => {
  it('writes both agents, the updater beside app/, and a seeded request marker', () => {
    const { home, root } = fakeHome(true);
    const layout = layoutFor(root);
    const launchAgentsDir = join(home, 'Library', 'LaunchAgents');
    const out = installAgents({ layout, launchAgentsDir, port: 8788 });

    expect(readFileSync(out.servicePlist, 'utf8')).toContain('com.autonomy.studio');
    expect(readFileSync(out.updaterPlist, 'utf8')).toContain('WatchPaths');
    expect(existsSync(join(root, 'updater', 'updater.mjs'))).toBe(true);
    expect(existsSync(join(root, 'updater', 'node'))).toBe(true);
    expect(readFileSync(layout.requestPath, 'utf8')).toBe(SEED_REQUEST);
    expect(existsSync(join(root, 'logs'))).toBe(true);
  });

  it('does not overwrite a request that is already on file', () => {
    const { home, root } = fakeHome(true);
    const layout = layoutFor(root);
    mkdirSync(layout.state, { recursive: true });
    writeFileSync(layout.requestPath, '{"id":"keep"}');
    installAgents({ layout, launchAgentsDir: join(home, 'LA'), port: 8788 });
    expect(readFileSync(layout.requestPath, 'utf8')).toBe('{"id":"keep"}');
  });
});

describe('entry points', () => {
  // Node reports a symlink-resolved import.meta.url but an as-typed argv[1]; a
  // naive comparison made the whole entry point silently do nothing under a
  // symlinked directory (macOS /tmp, a symlinked ~/Library).
  it('still run when started through a symlinked path', () => {
    const { home, root } = fakeHome(true);
    const link = join(home, 'link');
    symlinkSync(root, link);
    const res = spawnSync(NODE, [join(link, 'app', 'updater', 'install-agents.mjs')], {
      env: { STUDIO_HOME: link, LAUNCH_AGENTS_DIR: join(home, 'LA'), PATH: process.env.PATH ?? '' },
      encoding: 'utf8',
    });
    expect(res.status, res.stderr).toBe(0);
    expect(existsSync(join(root, 'state', 'update-request.json'))).toBe(true);
  });
});

describe('preinstall — first install only', () => {
  it('lets a first install proceed', () => {
    const { home } = fakeHome(false);
    const { dir } = shims();
    expect(runScript('preinstall', home, dir).status).toBe(0);
  });

  it('refuses when app/ already exists, and points at the in-app update path', () => {
    const { home } = fakeHome(true);
    const { dir } = shims();
    const res = runScript('preinstall', home, dir);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(/update/i);
  });
});

describe('postinstall', () => {
  it('installs both agents, starts the service, waits for /health, then opens the browser', () => {
    const { home, root } = fakeHome(true);
    const { dir, log } = shims();
    const res = runScript('postinstall', home, dir);
    expect(res.status, res.stderr).toBe(0);

    const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean);
    const bootstraps = calls.filter((c) => c.startsWith('launchctl bootstrap'));
    expect(bootstraps).toHaveLength(2);
    expect(bootstraps[0]).toContain('com.autonomy.studio.plist');
    expect(bootstraps[1]).toContain('com.autonomy.studio-updater.plist');
    const health = calls.findIndex((c) => c.includes('127.0.0.1:8788/health'));
    const open = calls.findIndex((c) => c.startsWith('open http://127.0.0.1:8788'));
    expect(health).toBeGreaterThan(calls.lastIndexOf(bootstraps[1] ?? ''));
    expect(open).toBeGreaterThan(health);
    expect(existsSync(join(root, 'state'))).toBe(true);
  });

  it('does not open the browser on a service that never answered, and says so', () => {
    const { home } = fakeHome(true);
    const { dir, log } = shims({ healthy: false });
    const res = runScript('postinstall', home, dir);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(/did not answer/i);
    expect(readFileSync(log, 'utf8')).not.toMatch(/^open /m);
  });
});

describe('pkg builder', () => {
  const opts = {
    root: '/tmp/payload',
    scripts: '/tmp/scripts',
    version: '2026.12.06',
    component: '/tmp/out/component.pkg',
    output: '/tmp/out/studio.pkg',
    distribution: '/tmp/out/distribution.xml',
  };

  it('installs into the user’s own Application Support, never a system path', () => {
    const args = pkgbuildArgs(opts);
    expect(args).toContain('--install-location');
    expect(args[args.indexOf('--install-location') + 1]).toBe(
      'Library/Application Support/autonomy-studio/app',
    );
    expect(args).toContain('--scripts');
    expect(args.join(' ')).not.toMatch(/\/Applications|\/usr\/local/);
  });

  it('is a user-domain distribution: home directory only, no admin prompt', () => {
    const xml = distributionXml({ version: '2026.12.06', component: 'component.pkg' });
    expect(xml).toContain('enable_currentUserHome="true"');
    expect(xml).toContain('enable_localSystem="false"');
    expect(xml).toContain('enable_anywhere="false"');
    expect(xml).toContain('component.pkg');
  });

  it('wraps the component with the distribution', () => {
    const args = productbuildArgs(opts);
    expect(args).toEqual(
      expect.arrayContaining(['--distribution', opts.distribution, '--package-path', '/tmp/out']),
    );
    expect(args[args.length - 1]).toBe(opts.output);
  });
});
