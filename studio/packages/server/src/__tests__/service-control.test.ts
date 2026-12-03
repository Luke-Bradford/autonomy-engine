import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  LAUNCHD_LABEL,
  SERVICE_URL,
  launchctlArgs,
  parseLaunchctlPrint,
  readInfo,
} from '../../../../scripts/service-control.mjs';

const STUDIO = join(import.meta.dirname, '..', '..', '..', '..');
const applet = (): string => readFileSync(join(STUDIO, 'applet', 'studio-applet.js'), 'utf8');

const LOADED = `gui/501/com.autonomy.studio-server = {\n\tstate = running\n\tpid = 4242\n}`;

describe('parseLaunchctlPrint', () => {
  it('reads a loaded, running agent', () => {
    expect(parseLaunchctlPrint(LOADED)).toEqual({ loaded: true, pid: 4242 });
  });
  it('treats empty output (agent not loaded) as unloaded', () => {
    expect(parseLaunchctlPrint('')).toEqual({ loaded: false, pid: null });
  });
  it('treats a loaded agent with no pid as loaded but not running', () => {
    expect(parseLaunchctlPrint(`${LAUNCHD_LABEL} = {\n\tstate = waiting\n}`)).toEqual({
      loaded: true,
      pid: null,
    });
  });
});

describe('readInfo', () => {
  const git = (args: string[]): string => (args[0] === 'rev-parse' ? 'main' : '');
  it('reports running with the served commit and the branch', async () => {
    const info = await readInfo({
      fetchImpl: () => Promise.resolve(Response.json({ commit: 'abc1234' })),
      git,
    });
    expect(info).toMatchObject({
      state: 'running',
      commit: 'abc1234',
      branch: 'main',
      url: SERVICE_URL,
    });
    expect(info.logsDir).toMatch(/\.autonomy-studio\/service\/logs$/);
  });
  it('reports stopped, not an error, when nothing answers', async () => {
    const info = await readInfo({ fetchImpl: () => Promise.reject(new Error('refused')), git });
    expect(info).toMatchObject({ state: 'stopped', commit: null, url: SERVICE_URL });
  });
});

describe('launchctlArgs', () => {
  const target = `gui/501/${LAUNCHD_LABEL}`;
  it('restart is kickstart -k, so launchd stays the owner', () => {
    expect(launchctlArgs('restart', 501, true)).toEqual(['kickstart', '-k', target]);
  });
  it('start kickstarts a loaded agent and bootstraps an unloaded one', () => {
    expect(launchctlArgs('start', 501, true)).toEqual(['kickstart', target]);
    const boot = launchctlArgs('start', 501, false);
    expect(boot.slice(0, 2)).toEqual(['bootstrap', 'gui/501']);
    expect(boot[2]).toMatch(new RegExp(`LaunchAgents/${LAUNCHD_LABEL}\\.plist$`));
  });
  it('stop boots the one agent out', () => {
    expect(launchctlArgs('stop', 501, true)).toEqual(['bootout', target]);
  });
  it('refuses any other action', () => {
    expect(() => launchctlArgs('spawn', 501, true)).toThrow(/unknown action/);
  });
});

describe('the applet cannot create a second service', () => {
  it('has the six menu entries', () => {
    const src = applet();
    for (const t of ['Open studio', 'Start', 'Stop', 'Restart', 'Reveal logs', 'Quit']) {
      expect(src).toContain(`'${t}'`);
    }
  });
  it('repeats no port and starts no server of its own', () => {
    const src = applet();
    expect(src).not.toMatch(/8788|index\.js|PORT/);
    expect(src).not.toContain('launchctl');
  });
});
