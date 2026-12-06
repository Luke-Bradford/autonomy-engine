/**
 * Install the two launchd agents' files for a packaged install. Run by the
 * `.pkg`'s postinstall with the BUNDLED node; it writes files and nothing else —
 * `launchctl` is the postinstall's job, so this stays testable without a launchd.
 *
 * The updater is copied OUT of `app/` into `<home>/updater/`, because it is the
 * thing that replaces `app/` and so cannot live inside it. A later update does
 * not refresh this copy (documented in the design's tradeoffs): the agent's
 * protocol is the stable surface, and replacing the replacer is a reinstall.
 */
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isMain } from './is-main.mjs';
import { layoutFor } from './layout.mjs';
import {
  SEED_REQUEST,
  SERVICE_LABEL,
  UPDATER_LABEL,
  renderServicePlist,
  renderUpdaterPlist,
} from './launchd.mjs';

export function installAgents({ layout, launchAgentsDir, port }) {
  const updaterDir = join(layout.home, 'updater');
  for (const dir of [layout.state, join(layout.home, 'logs'), updaterDir, launchAgentsDir]) {
    mkdirSync(dir, { recursive: true });
  }

  // Everything the updater imports travels with it; its own node is a copy of the bundled one.
  const shipped = join(layout.app, 'updater');
  for (const name of readdirSync(shipped)) cpSync(join(shipped, name), join(updaterDir, name));
  cpSync(join(layout.app, 'node'), join(updaterDir, 'node'));
  chmodSync(join(updaterDir, 'node'), 0o755);

  // launchd's WatchPaths needs the file to exist. Never clobber a real request.
  if (!existsSync(layout.requestPath)) writeFileSync(layout.requestPath, SEED_REQUEST);

  const servicePlist = join(launchAgentsDir, `${SERVICE_LABEL}.plist`);
  const updaterPlist = join(launchAgentsDir, `${UPDATER_LABEL}.plist`);
  writeFileSync(servicePlist, renderServicePlist({ layout, port }));
  writeFileSync(updaterPlist, renderUpdaterPlist({ layout, port }));
  return { servicePlist, updaterPlist };
}

if (isMain(import.meta.url)) {
  const home = process.env.STUDIO_HOME;
  if (home === undefined || home === '') {
    console.error('STUDIO_HOME is not set');
    process.exit(1);
  }
  const out = installAgents({
    layout: layoutFor(home),
    launchAgentsDir: process.env.LAUNCH_AGENTS_DIR ?? join(homedir(), 'Library', 'LaunchAgents'),
    port: Number(process.env.STUDIO_PORT ?? 8788),
  });
  console.log(`${out.servicePlist}\n${out.updaterPlist}`);
}
