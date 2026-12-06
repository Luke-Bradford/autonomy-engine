import { describe, expect, it } from 'vitest';
import {
  SEED_REQUEST,
  SERVICE_LABEL,
  UPDATER_LABEL,
  renderServicePlist,
  renderUpdaterPlist,
} from '../../../../../scripts/updater/launchd.mjs';
import { layoutFor } from '../layout.js';

const HOME = '/Users/ada/Library/Application Support/autonomy-studio';
const layout = layoutFor(HOME);

describe('renderUpdaterPlist', () => {
  const plist = renderUpdaterPlist({ layout, port: 8788 });

  it('wakes on the request marker, which is the whole protocol', () => {
    expect(plist).toContain('<key>WatchPaths</key>');
    expect(plist).toContain(`<string>${layout.requestPath}</string>`);
  });

  it('also runs at load, so a request made while logged out is answered', () => {
    expect(plist).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/);
  });

  it('is not kept alive: it does one job and exits', () => {
    expect(plist).not.toContain('KeepAlive');
  });

  it('runs the updater from OUTSIDE app/, since it replaces app/', () => {
    expect(plist).toContain(`<string>${HOME}/updater/node</string>`);
    expect(plist).toContain(`<string>${HOME}/updater/updater.mjs</string>`);
    expect(plist).not.toContain(`${HOME}/app/`);
  });

  it('names the service it restarts and the port it probes', () => {
    expect(plist).toContain(
      `<key>STUDIO_SERVICE_LABEL</key>\n    <string>${SERVICE_LABEL}</string>`,
    );
    expect(plist).toContain('<key>STUDIO_PORT</key>\n    <string>8788</string>');
    expect(plist).toContain(`<string>${UPDATER_LABEL}</string>`);
  });
});

describe('renderServicePlist', () => {
  const plist = renderServicePlist({ layout, port: 8788 });

  it('runs the BUNDLED node against the bundled server', () => {
    expect(plist).toContain(`<string>${HOME}/app/node</string>`);
    expect(plist).toContain(`<string>${HOME}/app/dist/index.js</string>`);
  });

  it('keeps every piece of data under state/, so an update cannot reach it', () => {
    for (const key of ['DB_PATH', 'AUTONOMY_DATA_DIR', 'WORKSPACE_GIT_ROOT']) {
      const m = new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(plist);
      expect(m?.[1], key).toMatch(new RegExp(`^${HOME}/state`));
    }
  });

  it('marks the install as packaged, which is what enables the update routes', () => {
    expect(plist).toContain(`<key>STUDIO_HOME</key>\n    <string>${HOME}</string>`);
  });

  it('binds loopback only', () => {
    expect(plist).toContain('<key>HOST</key>\n    <string>127.0.0.1</string>');
  });

  it('restarts the service if it dies', () => {
    expect(plist).toMatch(/<key>KeepAlive<\/key>\s*<true\/>/);
  });
});

describe('escaping', () => {
  it('escapes XML metacharacters in a path rather than writing a plist launchd rejects', () => {
    const odd = layoutFor('/Users/a&b/<x>');
    const plist = renderServicePlist({ layout: odd, port: 8788 });
    expect(plist).toContain('/Users/a&amp;b/&lt;x&gt;/app/node');
    expect(plist).not.toContain('a&b');
  });
});

describe('SEED_REQUEST', () => {
  it('is JSON null, so launchd has a file to watch and the updater has nothing to do', () => {
    expect(JSON.parse(SEED_REQUEST)).toBeNull();
  });
});
